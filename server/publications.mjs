import {
  digest,
  isNichdAffiliation,
  annotateAuthorsFor,
  dbRevision,
} from "./db.mjs";
import { fundingSummaries } from "./funding.mjs";
import { storedAuthorIdentitiesFor } from "./metadata-facts.mjs";
import { DIR_ALUM_SQL } from "./alumni.mjs";
import { isPreprintManifestation, loadPublicationContext } from "./publication-stage.mjs";

export const REPORT_ZONE = "America/New_York";
export function localDay(value = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: REPORT_ZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    })
      .formatToParts(new Date(value))
      .map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}
export function previousMonth(day) {
  const d = new Date(`${day.slice(0, 7)}-01T12:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - 1);
  return d.toISOString().slice(0, 7);
}
const monthValid = (m) =>
  typeof m === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(m);
const yearValid = (y) => typeof y === "string" && /^[1-9]\d{3}$/.test(y) && y !== "9999";
const dateYear = (s) => /^(?:[1-9]\d{3})(?:$|-(?:0[1-9]|1[0-2])(?:-|$))/.test(s || "") ? s.slice(0, 4) : null;
const dateMonth = (s) =>
  /^\d{4}-(0[1-9]|1[0-2])(?:-|$)/.test(s || "") ? s.slice(0, 7) : null;
// Legacy stored HTML editions retain their original preprint history.
const preprint = (w) => /preprint/i.test(w.type || "");
const validDay = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) &&
  !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
export function publicationWindow({ period = "month", month = localDay().slice(0, 7), week = localDay(), year = localDay().slice(0, 4) } = {}) {
  if (!["month", "week", "year"].includes(period) || (period === "year" ? !yearValid(year) : period === "month" ? !monthValid(month) : !validDay(week)))
    throw Object.assign(Error("Select a valid year, month or week date"), { status: 400 });
  const start = new Date(`${period === "year" ? year + "-01-01" : period === "month" ? month + "-01" : week}T12:00:00Z`);
  if (period === "week") start.setUTCDate(start.getUTCDate() - (start.getUTCDay() + 6) % 7);
  const end = new Date(start);
  if (period === "year") end.setUTCFullYear(end.getUTCFullYear() + 1);
  else if (period === "month") end.setUTCMonth(end.getUTCMonth() + 1);
  else end.setUTCDate(end.getUTCDate() + 7);
  const last = new Date(end.getTime() - 86400000);
  const format = (d) => d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
  return { period, ...(period === "year" ? { year } : {}), month: start.toISOString().slice(0, 7), week: start.toISOString().slice(0, 10),
    start: start.toISOString().slice(0, 10), end: end.toISOString().slice(0, 10),
    label: period === "year" ? year : period === "month" ? start.toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" }) : `${format(start)} – ${format(last)}` };
}
function utcTimestamp(s) {
  return /Z$|[+]\d\d:\d\d$/.test(s) ? s : s.replace(" ", "T") + "Z";
}

// Any value the JavaScript month test accepts starts with YYYY-MM; the exact
// test still runs in JavaScript on the rows this superset returns.
const DATED_SQL = "published GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]*'";
const FAMILY_SQL =
  "coalesce(f.family_id,'paper:'||w.id) paper_id FROM works w LEFT JOIN paper_families f ON f.work_id=w.id WHERE w.review_status!='excluded'";
// Load candidate families for the period. Discovery uses a one-day UTC margin;
// the exact Eastern-time boundary and first non-preprint are checked below.
function candidateFamilies(db, window, basis) {
  const start = new Date(`${window.start}T00:00:00Z`),
    end = new Date(`${window.end}T00:00:00Z`);
  const day = 86400000,
    stamp = (d) => d.toISOString().slice(0, 19).replace("T", " ");
  const basisClause =
    basis === "publication"
      ? window.period !== "week" ? "sum(published LIKE ?)>0" : "sum(substr(published,1,10) >= ? AND substr(published,1,10) < ?)>0"
      : "sum(created >= ? AND created < ?)>0";
  const params =
    basis === "publication"
      ? window.period !== "week" ? [`${window.period === "year" ? window.year : window.month}%`] : [window.start, window.end]
      : [stamp(new Date(start - day)), stamp(new Date(end.getTime() + day))];
  return db
    .prepare(
      `SELECT paper_id FROM (SELECT w.published,replace(substr(w.created_at,1,19),'T',' ') created,${FAMILY_SQL})
       GROUP BY paper_id HAVING sum(${DATED_SQL})=0 OR ${basisClause}`,
    )
    .all(...params)
    .map((r) => r.paper_id);
}
// Reports per database connection, keyed by revision; callers receive copies
// so a mutated report never leaks into a later response.
const reportCaches = new WeakMap();

export function monthlyPublications(
  db,
  {
    month = localDay().slice(0, 7),
    period = "month",
    week = localDay(),
    year = localDay().slice(0, 4),
    basis = "publication",
    cohort = "supported",
  } = {},
) {
  const window = publicationWindow({ period, month, week, year });
  if (
    !monthValid(month) ||
    !["publication", "discovery"].includes(basis) ||
    !["supported", "review", "included", "all"].includes(cohort)
  )
    throw Object.assign(
      Error("Select a valid YYYY-MM month, date basis, and cohort"),
      { status: 400 },
    );
  // One computation per database revision, period, basis and cohort.
  const cacheKey = `${dbRevision(db)}:${period}:${window.start}:${basis}:${cohort}`;
  if (!reportCaches.has(db)) reportCaches.set(db, new Map());
  const reportCache = reportCaches.get(db);
  if (reportCache.has(cacheKey))
    return {
      ...structuredClone(reportCache.get(cacheKey)),
      generatedAt: new Date().toISOString(),
    };
  const families = new Map();
  const dirPeople = new Set(
    db
      .prepare(
        `SELECT p.id FROM people p WHERE
       (p.status='current' AND p.is_dir=1) OR
       ${DIR_ALUM_SQL}`,
      )
      .all()
      .map((p) => p.id),
  );
  const members = db
    .prepare(
      `SELECT w.id,w.title,w.journal,w.published,w.created_at,w.review_status,w.type,w.authors,w.doi,w.pmid,${FAMILY_SQL}
       AND coalesce(f.family_id,'paper:'||w.id) IN (SELECT value FROM json_each(?)) ORDER BY w.rowid`,
    )
    .all(JSON.stringify(candidateFamilies(db, window, basis)));
  const context = loadPublicationContext(db, members.map((w) => w.id));
  const preprint = (w) => isPreprintManifestation(w) || /preprint/i.test(w.type || "") ||
    context.get(w.id)?.types.some((t) => /preprint/i.test(t));
  const inPeriod = (date) => period === "year" ? dateYear(date) === window.year : period === "month" ? dateMonth(date) === window.month :
    validDay(date?.slice(0, 10)) && date.slice(0, 10) >= window.start && date.slice(0, 10) < window.end;
  for (const w of members) {
    if (!families.has(w.paper_id)) families.set(w.paper_id, []);
    families.get(w.paper_id).push(w);
  }
  const annotatedAuthors = new Map(
    annotateAuthorsFor(
      db,
      members.map((w) => ({ workId: w.id, authors: JSON.parse(w.authors) })),
      storedAuthorIdentitiesFor(db, members),
    ).map((authors, index) => [members[index].id, authors]),
  );
  const rows = [],
    counts = {
      supported: 0,
      review: 0,
      included: 0,
      all: 0,
      withoutPublicationMonth: 0,
    };
  for (const [paperId, members] of families) {
    const authorsFor = (w) => annotatedAuthors.get(w.id);
    const dirAuthorsFor = (w) =>
      authorsFor(w).filter(
        (a) =>
          a.identity?.status === "verified" &&
          dirPeople.has(a.identity.personId),
      );
    const publications = members.filter((w) => !preprint(w));
    if (!publications.length) continue;
    const discovered = publications.map((w) => utcTimestamp(w.created_at)).sort()[0];
    const dated =
      basis === "publication"
        ? publications.filter((w) => inPeriod(w.published))
        : inPeriod(localDay(discovered))
          ? publications
          : [];
    if (
      !publications.some((w) => period === "year" ? dateYear(w.published) : period === "month" ? dateMonth(w.published) : validDay(w.published?.slice(0, 10))) &&
      publications.some((w) => dirAuthorsFor(w).length)
    )
      counts.withoutPublicationMonth++;
    const matching = dated.filter((w) => dirAuthorsFor(w).length);
    if (!matching.length) continue;
    matching.sort(
      (a, b) =>
        a.published.localeCompare(b.published) ||
        a.id.localeCompare(b.id),
    );
    const selected = matching[0];
    // Qualify the displayed manifestation itself, not a different author list
    // on an earlier/later version. Legacy cohort parameters cannot bypass this.
    const dirAuthors = dirAuthorsFor(selected).map((a) => a.name);
    const included = members.some((w) => w.review_status === "included");
    const reported = new Set();
    for (const w of members)
      for (const a of authorsFor(w))
        if (
          a.affiliations?.some(isNichdAffiliation) ||
          a.identity?.status === "verified"
        )
          reported.add(a.name);
    const supported = included || reported.size > 0;
    counts.all++;
    counts[supported ? "supported" : "review"]++;
    if (included) counts.included++;
    if (
      (cohort === "supported" && !supported) ||
      (cohort === "review" && supported) ||
      (cohort === "included" && !included)
    )
      continue;
    const earlierVersions = members.filter(
      (w) => dateMonth(w.published) && w.published < (period === "month" ? window.month : window.start),
    );
    rows.push({
      id: selected.id,
      paperId,
      title: selected.title,
      journal: selected.journal,
      published: selected.published,
      discovered,
      type: selected.type,
      doi: selected.doi,
      pmid: selected.pmid,
      funding: null,
      authors: authorsFor(selected).map((a) => ({
        ...a,
        affiliationReported:
          a.affiliations?.some(isNichdAffiliation) ||
          a.identity?.status === "verified",
      })),
      nichdAuthors: [...reported],
      dirAuthors,
      supported,
      included,
      evidence:
        "Verified author identity linked to a current DIR person or a recorded DIR alum; directory status is not a publication-time appointment claim",
      stage:
        basis === "publication" && earlierVersions.length
          ? "later_version"
          : "publication",
      versions: members.map((w) => ({
        id: w.id,
        title: w.title,
        published: w.published,
        type: w.type,
        doi: w.doi,
        pmid: w.pmid,
      })),
    });
  }
  rows.sort(
    (a, b) =>
      b.published.localeCompare(a.published) || a.title.localeCompare(b.title),
  );
  const funding = fundingSummaries(
    db,
    rows.map((r) => r.id),
  );
  for (const row of rows) row.funding = funding.get(row.id);
  const report = {
    ...window,
    basis,
    cohort,
    scope: "dir",
    timezone: REPORT_ZONE,
    generatedAt: new Date().toISOString(),
    counts,
    total: rows.length,
    rows,
    note: `Publications only; preprints are excluded. At least one author on the displayed version has a verified identity linked to a current DIR person or recorded DIR alum. Directory status does not establish a publication-time appointment. Unresolved identities are withheld; coverage is incomplete. One entry per linked paper family in this report. Publication dates use the earliest stored date for each manifestation. Discovery dates mark the first collected non-preprint in the family and can include historical imports. ${period === "week" ? "Weeks run Monday–Sunday in America/New_York; publication dates without a known day are omitted." : period === "year" ? "Years run January–December; year-only and month-only publication dates are included without inventing a day." : "Year-only publication dates are omitted."} This is not an approved institutional bibliography.`,
  };
  if (reportCache.size >= 12)
    reportCache.delete(reportCache.keys().next().value);
  reportCache.set(cacheKey, structuredClone(report));
  return report;
}
export function snapshotMonthlyDraft(db, month, basis = "publication") {
  const report = monthlyPublications(db, { month, basis, cohort: "supported" });
  const content = { ...report, generatedAt: undefined };
  const hash = digest(content),
    id = `${month}-${basis}-${hash.slice(0, 16)}`;
  db.prepare(
    "INSERT OR IGNORE INTO publication_drafts VALUES (?,?,?,?,?,?)",
  ).run(id, month, basis, report.generatedAt, JSON.stringify(report), hash);
  return {
    id,
    month,
    basis,
    generatedAt: db
      .prepare("SELECT generated_at FROM publication_drafts WHERE id=?")
      .get(id).generated_at,
    total: report.total,
  };
}
const html = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const link = (r) =>
  r.doi
    ? `https://doi.org/${r.doi}`
    : r.pmid
      ? `https://pubmed.ncbi.nlm.nih.gov/${r.pmid}/`
      : "";
export function reportHTML(report) {
  const title =
    report.scope === "dir" ? "NICHD DIR publications" : "NICHD publications";
  const groups = [
    ["publication", "Publications"],
    ["preprint", "Preprints"],
    ["later_version", "Later publication of an earlier version"],
  ];
  const colors = {
    pi: "#1d4ed8",
    staff_scientist: "#0f766e",
    trainee: "#9a3412",
    special_volunteer: "#be185d",
    research_support_staff: "#276338",
    administrative_staff: "#805c00",
    contractor: "#03698a",
    dir_other: "#475569",
    der: "#b42318",
    dea: "#8a287e",
    ncmrr: "#515c14",
    nichd_other: "#72523f",
    dir_alumni: "#6d28d9",
    alumni: "#5d6574",
  };
  const author = (a) => {
    const role =
      a.identity?.status === "verified" && colors[a.identity.role]
        ? a.identity.role
        : null;
    const affiliated =
      ["affiliation", "verified_identity"].includes(a.nichdEvidence?.kind) ||
      a.affiliationReported;
    return role
      ? `<span class="nichd-role-${role}"${a.identity?.dirAlum ? ' title="Permanent DIR alum flag"' : ""} style="color:${colors[role]};font-weight:650">${html(a.name)}</span>`
      : affiliated
        ? `<span class="nichd-affiliation-unresolved" style="color:#475569;font-weight:600;text-decoration:underline dotted;text-underline-offset:3px">${html(a.name)}</span>`
        : html(a.name);
  };
  const earlier = (r) => {
    if (r.stage !== "later_version") return "";
    const versions = (r.versions || []).filter(
      (v) =>
        v.id !== r.id && dateMonth(v.published) && v.published < r.published,
    );
    if (!versions.length) return "";
    return `<p class="earlier-versions">Earlier: ${versions.map((v) => (link(v) ? `<a href="${html(link(v))}">${html(v.published)}${preprint(v) ? " preprint" : " publication"}</a>` : html(v.title))).join(" · ")}</p>`;
  };
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} ${html(report.month)}</title><style>body{font:15px/1.7 system-ui,sans-serif;max-width:820px;margin:40px auto;padding:0 24px;color:#20263a;background:#fff;overflow-wrap:anywhere}h1{font:400 36px/1.2 Georgia,serif;margin-bottom:8px}h2{font-size:19px;margin-top:40px}header p,.citation,.earlier-versions{font-size:13px;color:#475569}ol{padding-left:24px}li{padding-left:4px;margin-bottom:28px}p{margin:6px 0}a{color:#1d4ed8;text-underline-offset:3px}article>strong{font-size:17px}header{border-bottom:1px solid #e2e8f0;padding-bottom:24px}@media(max-width:480px){body{margin:24px auto;padding:0 18px}h1{font-size:29px}}</style></head><body><header><h1>${title} — ${html(report.month)}</h1><p>Generated ${html(report.generatedAt)}</p></header>${groups
    .map(([key, label]) => {
      const rows = report.rows.filter((r) => r.stage === key);
      return `<section><h2>${label}</h2>${rows.length ? `<ol>${rows.map((r) => `<li><article><strong>${link(r) ? `<a href="${html(link(r))}">${html(r.title)}</a>` : html(r.title)}</strong><p class="authors">${r.authors.map(author).join(", ")}</p><p class="citation"><i>${html(r.journal)}</i> · ${html(r.published)}</p>${earlier(r)}</article></li>`).join("")}</ol>` : "<p>None this month.</p>"}</section>`;
    })
    .join("")}</body></html>`;
}
export function reportCSV(report) {
  const cell = (value) => {
    let s = String(value ?? "");
    if (/^\s*[=+@-]|^[\t\r\n]/.test(s)) s = "'" + s;
    return '"' + s.replaceAll('"', '""') + '"';
  };
  return [
    [
      "paper_id",
      "title",
      "authors",
      "journal",
      "published",
      "first_discovered",
      "type",
      "stage",
      "doi",
      "pmid",
      "NICHD_reported_authors",
      "evidence",
      "DIR_verified_authors",
      "DIR_alumni_authors",
    ],
    ...report.rows.map((r) => [
      r.paperId,
      r.title,
      r.authors.map((a) => a.name).join("; "),
      r.journal,
      r.published,
      r.discovered,
      r.type,
      r.stage,
      r.doi,
      r.pmid,
      r.nichdAuthors.join("; "),
      r.evidence,
      (r.dirAuthors || []).join("; "),
      r.authors
        .filter((a) => a.identity?.status === "verified" && a.identity.dirAlum)
        .map((a) => a.name)
        .join("; "),
    ]),
  ]
    .map((row) => row.map(cell).join(","))
    .join("\r\n");
}

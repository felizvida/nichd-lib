import { XMLParser } from "fast-xml-parser";
import { fundingFromXml, indexFunding } from "./funding.mjs";
import {
  refreshWorkScope,
  reconcileVisibleCanonicals,
} from "./library-policy.mjs";
import { indexPassages } from "./db.mjs";
import { indexAuthors } from "./knowledge.mjs";
import { invalidateSemanticDocument } from "./semantic-index.mjs";
import { readFileSync } from "node:fs";
import path from "node:path";
import { decode } from "html-entities";
import {
  digest,
  normalizeDoi,
  normalizeName,
  normalizeOrcid,
} from "./metadata-utils.mjs";
const array = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);
const raw = (x) =>
  String(typeof x === "object" ? (x?.["#text"] ?? "") : (x ?? ""));
const text = (x) =>
  decode(
    raw(x)
      .replace(/<label\b[^>]*>[\s\S]*?<\/label>/gi, "")
      .replace(/<\/(?:p|sec|title|list-item)>/gi, " ")
      .replace(/<[^>]*>/g, ""),
  )
    .replace(/\s+/g, " ")
    .trim();
export function jatsMetadata(xml) {
  const front = xml.match(/<front\b[^>]*>[\s\S]*?<\/front>/i)?.[0];
  if (!front) throw Error("Missing article front matter");
  const doc = new XMLParser({
    ignoreAttributes: false,
    stopNodes: [
      "*.article-title",
      "*.abstract",
      "*.aff",
      "*.given-names",
      "*.surname",
      "*.collab",
    ],
  }).parse(`<article>${front}</article>`);
  const article = doc.article || doc["pmc-articleset"]?.article;
  if (!article || Array.isArray(article)) throw Error("Expected one article");
  const meta = article.front?.["article-meta"];
  if (!meta) throw Error("Missing article metadata");
  const ids = array(meta["article-id"]);
  const id = (kind) => text(ids.find((x) => x["@_pub-id-type"] === kind));
  const affs = new Map();
  const groups = array(meta["contrib-group"]);
  for (const a of [...array(meta.aff), ...groups.flatMap((g) => array(g.aff))])
    if (a["@_id"]) affs.set(a["@_id"], text(a));
  const authors = groups
    .flatMap((g) => array(g.contrib))
    .filter((a) => !a["@_contrib-type"] || a["@_contrib-type"] === "author")
    .map((a) => ({
      name: a.name
        ? [text(a.name["given-names"]), text(a.name.surname)]
            .filter(Boolean)
            .join(" ")
        : text(a.collab),
      affiliations: [
        ...new Set(
          [
            ...array(a.aff).map(text),
            ...array(a.xref)
              .filter((x) => x["@_ref-type"] === "aff")
              .flatMap((x) =>
                String(x["@_rid"] || "")
                  .split(/\s+/)
                  .map((id) => affs.get(id)),
              ),
          ].filter(Boolean),
        ),
      ],
      orcid:
        text(
          array(a["contrib-id"]).find(
            (x) => x["@_contrib-id-type"]?.toLowerCase() === "orcid",
          ),
        ) || null,
    }))
    .filter((a) => a.name);
  const abstracts = array(meta.abstract).filter(
    (a) =>
      !/highlights|graphical|toc|translated/i.test(
        a?.["@_abstract-type"] || "",
      ),
  );
  return {
    title: text(meta["title-group"]?.["article-title"]),
    pmcid: id("pmcid"),
    pmid: id("pmid"),
    doi: normalizeDoi(id("doi")) || null,
    abstract: text(abstracts[0]).replace(/^Abstract\s+/i, ""),
    authors,
    funding: fundingFromXml(xml),
  };
}
function signature(name) {
  const p = normalizeName(name).split(" ");
  if (p.length < 2) return null;
  const comma = String(name).match(/^([^,]+),\s*((?:[A-Z]\.?(?:\s+|$))+)/);
  if (comma)
    return {
      surname: normalizeName(comma[1]),
      initials: normalizeName(comma[2]).replaceAll(" ", ""),
      given: null,
      surnameFirst: true,
    };
  const suffix = String(name).trim().split(/\s+/).at(-1).replaceAll(".", "");
  return /^[A-Z]{1,4}$/.test(suffix)
    ? {
        surname: p.slice(0, -1).join(" "),
        initials: p.at(-1),
        given: null,
        surnameFirst: true,
      }
    : {
        surname: p.at(-1),
        initials: p
          .slice(0, -1)
          .map((x) => x[0])
          .join(""),
        given: p[0].length > 1 ? p[0] : null,
        surnameFirst: false,
      };
}
export function samePrintedAuthor(a, b) {
  const ao = normalizeOrcid(a.orcid),
    bo = normalizeOrcid(b.orcid);
  if (ao && bo) return ao === bo;
  if (normalizeName(a.name) === normalizeName(b.name)) return true;
  const x = signature(a.name),
    y = signature(b.name);
  if (x && y && x.surnameFirst !== y.surnameFirst) {
    const initial = x.surnameFirst ? x : y,
      full = normalizeName(x.surnameFirst ? b.name : a.name).split(" ");
    const family = initial.surname.split(" ");
    if (full.slice(-family.length).join(" ") !== initial.surname) return false;
    const givenInitials = full
      .slice(0, -family.length)
      .map((p) => p[0])
      .join("");
    return Boolean(
      givenInitials &&
      (givenInitials.startsWith(initial.initials) ||
        initial.initials.startsWith(givenInitials)),
    );
  }
  return Boolean(
    x &&
    y &&
    !(x.given && y.given && x.given !== y.given) &&
    x.surname === y.surname &&
    (x.initials.startsWith(y.initials) || y.initials.startsWith(x.initials)),
  );
}
export function mergeMetadataAuthors(
  previous,
  incoming,
  protectedPositions = new Set(),
) {
  const used = new Set(),
    positions = new Map();
  const authors = incoming.map((b, incomingPosition) => {
    const exact = previous
      .map((a, i) =>
        !used.has(i) &&
        normalizeName(a.name) === normalizeName(b.name) &&
        normalizeOrcid(a.orcid) === normalizeOrcid(b.orcid)
          ? i
          : -1,
      )
      .filter((i) => i >= 0);
    const candidates = previous
      .map((a, i) =>
        !used.has(i) && a.name?.trim() && samePrintedAuthor(a, b) ? i : -1,
      )
      .filter((i) => i >= 0);
    if (
      !exact.length &&
      candidates.length &&
      (candidates.length !== 1 ||
        incoming.filter((c) => samePrintedAuthor(previous[candidates[0]], c))
          .length !== 1)
    )
      throw Error("Ambiguous same-paper author alignment");
    if (!exact.length && !candidates.length) return b;
    const i = exact[0] ?? candidates[0],
      a = previous[i];
    used.add(i);
    positions.set(i, incomingPosition);
    return {
      ...a,
      ...b,
      name: protectedPositions.has(i)
        ? a.name
        : b.name.length > a.name.length
          ? b.name
          : a.name,
      orcid: protectedPositions.has(i)
        ? a.orcid || null
        : a.orcid || b.orcid || null,
      affiliations: [
        ...new Set([...(a.affiliations || []), ...(b.affiliations || [])]),
      ],
    };
  });
  for (const [i, a] of previous.entries())
    if (a.name?.trim() && !used.has(i)) {
      positions.set(i, authors.length);
      authors.push(a);
    }
  return { authors, positions };
}
export function buildStoredMetadataPlan(db, root, { workIds = null } = {}) {
  const plans = [],
    failures = [],
    counts = {
      scannedRecords: 0,
      storedXmlFiles: 0,
      changedRecords: 0,
      authorsRecovered: 0,
      abstractsRecovered: 0,
      identifiersRecovered: 0,
      collectiveNamesRecovered: 0,
    };
  const getFiles = db.prepare(
    "SELECT * FROM files WHERE work_id=? AND media_type='application/xml'",
  );
  const getObservations = db.prepare(
    "SELECT raw_json FROM observations WHERE work_id=? AND source='europepmc'",
  );
  for (const work of db.prepare("SELECT * FROM works ORDER BY id").iterate()) {
    if (workIds && !workIds.has(work.id)) continue;
    counts.scannedRecords++;
    const semanticBound = Boolean(
      db
        .prepare(
          "SELECT 1 FROM semantic_version_decisions WHERE (preprint_id=? OR journal_id=?) AND status='complete' LIMIT 1",
        )
        .get(work.id, work.id),
    );
    const beforeAuthors = JSON.parse(work.authors),
      reviews = db
        .prepare("SELECT * FROM identity_reviews WHERE work_id=?")
        .all(work.id);
    const protectedPositions = new Set(reviews.map((r) => r.position));
    let authors = beforeAuthors.map((a) => ({ ...a })),
      changedGroups = 0;
    const sources = [];
    if (!semanticBound && authors.some((a) => !a.name?.trim()))
      for (const observation of getObservations.all(work.id)) {
        const r = JSON.parse(observation.raw_json),
          list = r.authorList?.author || [];
        if (list.length !== authors.length) continue;
        authors = authors.map((a, i) =>
          !a.name?.trim() && list[i]?.collectiveName
            ? (changedGroups++, { ...a, name: list[i].collectiveName })
            : a,
        );
      }
    let values = {
        abstract: work.abstract,
        doi: work.doi,
        pmid: work.pmid,
        type: work.type,
      },
      positions = new Map(authors.map((_, i) => [i, i]));
    for (const file of getFiles.all(work.id)) {
      counts.storedXmlFiles++;
      try {
        const target = path.resolve(root, file.relative_path);
        if (!target.startsWith(path.resolve(root) + path.sep))
          throw Error("File outside data root");
        const xml = readFileSync(target);
        if (digest(xml) !== file.sha256)
          throw Error("Stored checksum mismatch");
        const m = jatsMetadata(xml.toString("utf8"));
        if (m.pmcid && work.pmcid && m.pmcid !== work.pmcid)
          throw Error("Conflicting PMC identity");
        if (m.doi && work.doi && m.doi !== normalizeDoi(work.doi))
          throw Error("Conflicting DOI identity");
        if (
          !(m.pmcid && m.pmcid === work.pmcid) &&
          !(m.doi && m.doi === normalizeDoi(work.doi))
        )
          throw Error("Article identity not corroborated");
        if (m.authors.length && !semanticBound) {
          if (
            authors.some((a) =>
              m.authors.some(
                (b) =>
                  normalizeName(a.name) === normalizeName(b.name) &&
                  normalizeOrcid(a.orcid) &&
                  normalizeOrcid(b.orcid) &&
                  normalizeOrcid(a.orcid) !== normalizeOrcid(b.orcid),
              ),
            )
          )
            throw Error("Conflicting author ORCID");
          const mappedProtected = new Set(
            [...protectedPositions]
              .map((i) => positions.get(i))
              .filter((i) => i !== undefined),
          );
          const merged = mergeMetadataAuthors(
            authors,
            m.authors,
            mappedProtected,
          );
          positions = new Map(
            [...positions]
              .filter(([, i]) => merged.positions.has(i))
              .map(([old, i]) => [old, merged.positions.get(i)]),
          );
          authors = merged.authors;
        }
        if (!values.abstract?.trim() && m.abstract)
          values.abstract = m.abstract;
        for (const key of ["doi", "pmid"])
          if (
            !values[key] &&
            m[key] &&
            !db
              .prepare(
                "SELECT 1 FROM identifiers WHERE kind=? AND value=? AND work_id!=?",
              )
              .get(key, m[key], work.id)
          )
            values[key] = m[key];
        if (
          !semanticBound &&
          /research\s*square|biorxiv|medrxiv|arxiv/i.test(work.journal)
        )
          values.type = "preprint";
        sources.push({ fileId: file.id, sha256: file.sha256, metadata: m });
      } catch (e) {
        failures.push({ id: work.id, fileId: file.id, reason: e.message });
      }
    }
    if (!semanticBound) {
      const compactPositions = new Map();
      let nextPosition = 0;
      authors.forEach((a, i) => {
        if (a.name?.trim()) compactPositions.set(i, nextPosition++);
      });
      positions = new Map(
        [...positions]
          .filter(([, i]) => compactPositions.has(i))
          .map(([old, i]) => [old, compactPositions.get(i)]),
      );
      authors = authors.filter((a) => a.name?.trim());
    }
    const changed =
      JSON.stringify(authors) !== work.authors ||
      Object.entries(values).some(([k, v]) => v !== work[k]);
    if (!changed) continue;
    counts.changedRecords++;
    counts.collectiveNamesRecovered += changedGroups;
    counts.authorsRecovered += Math.max(
      0,
      authors.length - beforeAuthors.filter((a) => a.name?.trim()).length,
    );
    counts.abstractsRecovered += Number(
      !work.abstract?.trim() && Boolean(values.abstract?.trim()),
    );
    counts.identifiersRecovered +=
      Number(!work.doi && Boolean(values.doi)) +
      Number(!work.pmid && Boolean(values.pmid));
    plans.push({
      id: work.id,
      beforeHash: digest(work),
      values: { ...values, authors: JSON.stringify(authors) },
      positions: [...positions],
      sources,
      collectiveNamesRecovered: changedGroups,
    });
  }
  return { rule: "stored-source-metadata-v1", counts, failures, plans };
}
export function applyStoredMetadataPlan(db, plan) {
  const get = db.prepare("SELECT * FROM works WHERE id=?");
  for (const p of plan.plans)
    if (digest(get.get(p.id)) !== p.beforeHash)
      throw Error(`Stale metadata plan: ${p.id}`);
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const p of plan.plans) {
      const old = get.get(p.id),
        reviews = db
          .prepare("SELECT * FROM identity_reviews WHERE work_id=?")
          .all(p.id),
        bindings = db
          .prepare("SELECT * FROM identity_review_bindings WHERE work_id=?")
          .all(p.id);
      const positions = new Map(p.positions);
      for (const r of reviews)
        if (!positions.has(r.position))
          throw Error(`Unmapped existing author review: ${p.id}`);
      db.prepare("DELETE FROM identity_reviews WHERE work_id=?").run(p.id);
      db.prepare("DELETE FROM identity_review_bindings WHERE work_id=?").run(
        p.id,
      );
      for (const r of reviews)
        db.prepare("INSERT INTO identity_reviews VALUES (?,?,?,?,?,?)").run(
          p.id,
          positions.get(r.position),
          r.person_id,
          r.decision,
          r.basis,
          r.reviewed_at,
        );
      for (const b of bindings)
        if (positions.has(b.position))
          db.prepare("INSERT INTO identity_review_bindings VALUES (?,?,?)").run(
            p.id,
            positions.get(b.position),
            b.author_fingerprint,
          );
      db.prepare(
        "UPDATE works SET authors=?,abstract=?,doi=?,pmid=?,type=?,updated_at=CURRENT_TIMESTAMP WHERE id=?",
      ).run(
        p.values.authors,
        p.values.abstract,
        p.values.doi,
        p.values.pmid,
        p.values.type,
        p.id,
      );
      for (const kind of ["doi", "pmid"])
        if (p.values[kind])
          db.prepare("INSERT OR IGNORE INTO identifiers VALUES (?,?,?)").run(
            kind,
            p.values[kind],
            p.id,
          );
      const raw = JSON.stringify({
        rule: plan.rule,
        sources: p.sources,
        collectiveNamesRecovered: p.collectiveNamesRecovered,
      });
      db.prepare(
        "INSERT OR IGNORE INTO observations VALUES (?,?,?,?,?,?,?)",
      ).run(
        digest(`${p.id}:${raw}`),
        p.id,
        "stored-metadata-repair",
        p.id,
        "Metadata from checksum-verified existing XML and captured source observations",
        new Date().toISOString(),
        raw,
      );
      if (old.abstract !== p.values.abstract) {
        invalidateSemanticDocument(db, p.id);
        indexPassages(
          db,
          p.id,
          `${old.title}\n\n${p.values.abstract}`,
          "abstract",
        );
      }
      const authors = JSON.parse(p.values.authors);
      indexAuthors(db, p.id, authors);
      for (const source of p.sources)
        indexFunding(
          db,
          p.id,
          "stored_xml",
          source.fileId,
          source.metadata.funding || [],
        );
      refreshWorkScope(db, p.id);
      reconcileVisibleCanonicals(db, [p.id]);
      for (const a of authors) {
        const matches = db
          .prepare("SELECT person_id FROM aliases WHERE normalized=?")
          .all(normalizeName(a.name));
        if (new Set(matches.map((m) => m.person_id)).size !== 1) continue;
        db.prepare(
          "INSERT OR IGNORE INTO matches(work_id,person_id,author_name,basis) VALUES (?,?,?,?)",
        ).run(
          p.id,
          matches[0].person_id,
          a.name,
          "Exact full-name candidate from recovered source metadata; not verified identity",
        );
      }
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  return { applied: plan.plans.length, counts: plan.counts };
}

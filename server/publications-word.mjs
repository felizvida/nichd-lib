import { readFileSync, realpathSync, lstatSync } from "node:fs";
import path from "node:path";
import { zipSync, strFromU8, strToU8 } from "fflate";
import { XMLParser } from "fast-xml-parser";
import { decode } from "html-entities";
import {
  cleanText,
  normalizeName,
  normalizeDoi,
  digest,
} from "./metadata-utils.mjs";
import { storedJatsAuthorMetadata } from "./stored-author-metadata.mjs";

const template = Object.fromEntries(
  Object.entries(JSON.parse(readFileSync(new URL("./assets/publications-word-template.json", import.meta.url), "utf8")))
    .map(([name, xml]) => [name, strToU8(xml)]),
);
const patterns = JSON.parse(
  readFileSync(
    new URL("./assets/publications-word-patterns.json", import.meta.url),
    "utf8",
  ),
);
const array = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
const text = (v) => cleanText(typeof v === "object" ? v?.["#text"] : v);
// XML 1.0 cannot contain these controls. Bibliographic text is never markup.
const xml = (v) =>
  decode(String(v ?? ""))
    .normalize("NFC")
    // oxlint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, "")
    .replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&apos;",
        })[c],
    );
const months = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];
const tooLarge = () =>
  Object.assign(
    Error(
      "Publication report is too large for Word export; select a shorter period",
    ),
    { status: 413 },
  );
function dateText(value) {
  if (typeof value === "string") {
    const match = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?/.exec(value);
    return match
      ? [
          match[1],
          months[Number(match[2]) - 1],
          match[3] ? Number(match[3]) : "",
        ]
          .filter(Boolean)
          .join(" ")
      : text(value);
  }
  const day = text(value?.Day);
  return (
    [
      text(value?.Year),
      months[Number(text(value?.Month)) - 1] || text(value?.Month),
      /^\d+$/.test(day) ? Number(day) : day,
    ]
      .filter(Boolean)
      .join(" ") || text(value?.MedlineDate)
  );
}
const initials = (given) =>
  text(given)
    .split(/[\s-]+/u)
    .filter(Boolean)
    .map((s) => Array.from(s)[0])
    .join("");
const finish = (value) => (value ? value.replace(/[.\s]+$/, "") + "." : "");
function alignedNames(row, authors) {
  return (
    row.authors.length === authors.length &&
    row.authors.every(
      (a, i) => normalizeName(a.name) === normalizeName(authors[i].name),
    )
  );
}
function samePaper(row, { doi, pmid, title }) {
  if (row.doi && doi && normalizeDoi(row.doi) !== normalizeDoi(doi))
    return false;
  if (row.pmid && pmid && String(row.pmid) !== String(pmid)) return false;
  return !!(
    (row.doi && doi) ||
    (row.pmid && pmid) ||
    (title && normalizeName(row.title) === normalizeName(title))
  );
}
function observationCitation(row, source, raw) {
  let result;
  if (source === "pubmed") {
    const article = raw.MedlineCitation?.Article,
      journal = article?.Journal,
      issue = journal?.JournalIssue;
    if (!article) return null;
    const ids = array(raw.PubmedData?.ArticleIdList?.ArticleId);
    if (
      !samePaper(row, {
        pmid: text(raw.MedlineCitation.PMID),
        doi: text(ids.find((i) => i["@_IdType"] === "doi")),
        title: text(article.ArticleTitle),
      })
    )
      return null;
    result = {
      journal: text(
        journal?.ISOAbbreviation ||
          raw.MedlineCitation?.MedlineJournalInfo?.MedlineTA ||
          journal?.Title,
      ),
      date: dateText(issue?.PubDate),
      volume: text(issue?.Volume),
      issue: text(issue?.Issue),
      pages: text(
        article.Pagination?.MedlinePgn ||
          array(article.ELocationID).find((i) => i["@_EIdType"] === "pii"),
      ),
      electronic: dateText(
        array(article.ArticleDate).find(
          (d) => d["@_DateType"] === "Electronic",
        ),
      ),
      collection: dateText(
        array(raw.PubmedData?.History?.PubMedPubDate).find(
          (d) => d["@_PubStatus"] === "ecollection",
        ),
      ),
      types: array(article.PublicationTypeList?.PublicationType).map(text),
      authors: array(article.AuthorList?.Author).map((a) => ({
        name:
          [
            text(a.ForeName) || text(a.Initials).split("").join(" "),
            text(a.LastName),
          ]
            .filter(Boolean)
            .join(" ") || text(a.CollectiveName),
        citationName:
          [text(a.LastName), text(a.Initials) || initials(a.ForeName)]
            .filter(Boolean)
            .join(" ") || text(a.CollectiveName),
        surname: text(a.LastName),
      })),
    };
  } else if (source === "europepmc") {
    if (
      !samePaper(row, {
        doi: raw.doi,
        pmid: raw.pmid || (raw.source === "MED" ? raw.id : null),
        title: raw.title,
      })
    )
      return null;
    result = {
      journal: text(
        raw.journalInfo?.journal?.medlineAbbreviation ||
          raw.journalInfo?.journal?.title ||
          raw.journalTitle,
      ),
      date: dateText(
        raw.journalInfo?.printPublicationDate || raw.firstPublicationDate,
      ),
      volume: text(raw.journalInfo?.volume),
      issue: text(raw.journalInfo?.issue),
      pages: text(raw.pageInfo),
      electronic: dateText(raw.electronicPublicationDate),
      types: array(raw.pubTypeList?.pubType).map(text),
      authors: array(raw.authorList?.author).map((a) => ({
        name:
          [a.firstName, a.lastName].filter(Boolean).join(" ") ||
          a.fullName ||
          a.collectiveName ||
          "",
        citationName: a.lastName
          ? [text(a.lastName), text(a.initials) || initials(a.firstName)]
              .filter(Boolean)
              .join(" ")
          : text(a.collectiveName || a.fullName),
        surname: text(a.lastName),
      })),
    };
  } else if (source === "crossref") {
    if (!samePaper(row, { doi: raw.DOI, title: array(raw.title)[0] }))
      return null;
    result = {
      journal: text(
        array(raw["short-container-title"])[0] ||
          array(raw["container-title"])[0],
      ),
      date: dateText(
        array(
          raw["published-print"]?.["date-parts"] ||
            raw.published?.["date-parts"],
        )[0]
          ?.map((v) => String(v).padStart(2, "0"))
          .join("-"),
      ),
      volume: text(raw.volume),
      issue: text(raw.issue),
      pages: text(raw.page || raw["article-number"]),
      types: [],
      authors: array(raw.author).map((a) => ({
        name: [a.given, a.family].filter(Boolean).join(" "),
        citationName: [text(a.family), initials(a.given)]
          .filter(Boolean)
          .join(" "),
        surname: text(a.family),
      })),
    };
  }
  return result;
}

// Existing source files only, with the same path/hash/front-matter safeguards as
// author metadata. A corresponding author is explicit evidence, never a PI,
// last-author, email or shared correspondence inference.
function storedCorrespondence(db, rows, dataRoot) {
  const result = new Map();
  let inspectedBytes = 0;
  let root;
  try {
    root = realpathSync(dataRoot);
  } catch {
    return result;
  }
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const file of db
    .prepare(
      `SELECT * FROM files WHERE media_type='application/xml' AND work_id IN (SELECT value FROM json_each(?)) ORDER BY downloaded_at DESC,id`,
    )
    .iterate(JSON.stringify([...byId.keys()]))) {
    if (result.has(file.work_id)) continue;
    try {
      if (
        !file.relative_path ||
        path.isAbsolute(file.relative_path) ||
        file.relative_path.split(/[\\/]/).includes("..")
      )
        continue;
      const filename = path.resolve(root, file.relative_path);
      if (
        !filename.startsWith(root + path.sep) ||
        realpathSync(filename) !== filename
      )
        continue;
      const stat = lstatSync(filename);
      if (!stat.isFile() || stat.size > 20_000_000) continue;
      inspectedBytes += stat.size;
      if (inspectedBytes > 64 * 1024 * 1024) throw tooLarge();
      const bytes = readFileSync(filename);
      if (digest(bytes) !== file.sha256) continue;
      const metadata = storedJatsAuthorMetadata(bytes.toString("utf8")),
        row = byId.get(file.work_id);
      if (!samePaper(row, metadata) || !alignedNames(row, metadata.authors))
        continue;
      const front = bytes
        .toString("utf8")
        .match(/<front\b[^>]*>[\s\S]*?<\/front\s*>/)[0];
      const parsed = new XMLParser({
        ignoreAttributes: false,
        parseTagValue: false,
        processEntities: false,
      }).parse(front).front["article-meta"];
      const collect = (groups) =>
        array(groups).flatMap((g) => [
          ...array(g.contrib).filter(
            (c) => !c["@_contrib-type"] || c["@_contrib-type"] === "author",
          ),
          ...collect(g["contrib-group"]),
        ]);
      const authors = collect(parsed["contrib-group"]);
      if (authors.length !== row.authors.length) continue;
      const references = new Set(
        array(parsed["author-notes"]?.corresp)
          .map((c) => c["@_id"])
          .filter(Boolean),
      );
      result.set(
        file.work_id,
        authors.map(
          (a) =>
            /^(yes|true|1)$/i.test(a["@_corresp"] || "") ||
            array(a.xref).some(
              (ref) =>
                ref["@_ref-type"] === "corresp" &&
                String(ref["@_rid"] || "")
                  .split(/\s+/)
                  .some((id) => references.has(id)),
            ),
        ),
      );
    } catch (error) {
      if (error.status === 413) throw error;
      // Missing or ambiguous source evidence leaves this note absent.
    }
  }
  return result;
}

export function publicationWordRows(
  db,
  rows,
  { dataRoot = process.env.DATA_DIR || "data" } = {},
) {
  if (
    rows.length > 2000 ||
    Buffer.byteLength(JSON.stringify(rows)) > 8 * 1024 * 1024
  )
    throw tooLarge();
  const citations = new Map(),
    sources = new Map(),
    byId = new Map(rows.map((r) => [r.id, r]));
  let inspectedBytes = 0;
  for (const observation of db
    .prepare(
      `SELECT o.work_id,o.source,o.raw_json FROM observations o
    WHERE o.work_id IN (SELECT value FROM json_each(?)) AND o.source IN ('pubmed','europepmc','crossref')
    AND o.rowid=(SELECT recent.rowid FROM observations recent WHERE recent.work_id=o.work_id AND recent.source=o.source ORDER BY recent.observed_at DESC,recent.id DESC LIMIT 1)
    ORDER BY CASE o.source WHEN 'pubmed' THEN 0 WHEN 'europepmc' THEN 1 ELSE 2 END`,
    )
    .iterate(JSON.stringify([...byId.keys()]))) {
    const size = Buffer.byteLength(observation.raw_json);
    if (citations.has(observation.work_id) || size > 2_000_000) continue;
    inspectedBytes += size;
    if (inspectedBytes > 32 * 1024 * 1024) throw tooLarge();
    try {
      const citation = observationCitation(
        byId.get(observation.work_id),
        observation.source,
        JSON.parse(observation.raw_json),
      );
      if (citation) {
        citations.set(observation.work_id, citation);
        sources.set(observation.work_id, observation.source);
      }
    } catch {
      /* Keep the public bibliographic fields when an observation is unusable. */
    }
  }
  const correspondence = storedCorrespondence(db, rows, dataRoot);
  return rows.map((row) => {
    const citation = citations.get(row.id),
      aligned = citation && alignedNames(row, citation.authors);
    return {
      ...row,
      citation,
      citationSource: sources.get(row.id),
      authors: row.authors.map((a, i) => ({
        ...a,
        citationName: aligned ? citation.authors[i].citationName : a.name,
        citationSurname: aligned ? citation.authors[i].surname : null,
        corresponding: correspondence.get(row.id)?.[i] === true,
      })),
    };
  });
}

export function publicationCitation(row) {
  const c = row.citation || {},
    date = c.date || dateText(row.published);
  const volume = c.volume
    ? `;${c.volume}${c.issue ? `(${c.issue})` : ""}`
    : c.issue
      ? `;(${c.issue})`
      : "";
  return [
    finish(c.journal || row.journal),
    finish(`${date}${volume}${c.pages ? `:${c.pages}` : ""}`),
    row.doi ? `doi: ${finish(row.doi)}` : "",
    c.electronic && c.electronic !== date ? `Epub ${finish(c.electronic)}` : "",
    c.collection ? `eCollection ${finish(c.collection)}` : "",
  ]
    .filter(Boolean)
    .join(" ");
}
function run(value, properties) {
  return `<w:r><w:rPr>${properties}</w:rPr><w:t xml:space="preserve">${xml(value)}</w:t></w:r>`;
}
function paragraph(kind, content, keepNext = false) {
  let properties = patterns[kind];
  if (keepNext)
    properties = properties.includes("<w:pStyle")
      ? properties.replace(/(<w:pStyle\b[^>]*\/>)/, "$1<w:keepNext/>")
      : properties.replace("<w:pPr>", "<w:pPr><w:keepNext/>");
  return `<w:p>${properties}${content}</w:p>`;
}
export function renderPublicationsWord(report) {
  if (
    report.rows.length > 2000 ||
    Buffer.byteLength(JSON.stringify(report)) > 8 * 1024 * 1024
  )
    throw tooLarge();
  const files = { ...template },
    relationships = [];
  const entries = report.rows
    .map((row, i) => {
      const dirNames = new Set(row.dirAuthors || []);
      const dir = (a) =>
        a.identity?.status === "verified" && dirNames.has(a.name);
      const url = /^\d+$/.test(row.pmid || "")
        ? `https://pubmed.ncbi.nlm.nih.gov/${row.pmid}/`
        : row.doi
          ? `https://doi.org/${encodeURIComponent(row.doi).replace(/%2F/gi, "/")}`
          : null;
      const titleText = /[.!?]$/.test(row.title) ? row.title : row.title + ".";
      const title = run(titleText + "\u00a0", patterns.titleRun);
      if (url)
        relationships.push(
          `<Relationship Id="publication${i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${xml(url)}" TargetMode="External"/>`,
        );
      const boldRun = patterns.authorRun.replace(
        /(<w:rFonts[^>]*\/>)/,
        "$1<w:b/><w:bCs/>",
      );
      const authors = row.authors
        .map(
          (a, j) =>
            run(
              a.citationName || a.name,
              dir(a) ? boldRun : patterns.authorRun,
            ) +
            run(
              j < row.authors.length - 1 ? ", " : ".",
              dir(a) &&
                (j === row.authors.length - 1 || dir(row.authors[j + 1]))
                ? boldRun
                : patterns.authorRun,
            ),
        )
        .join("");
      const corresponding = row.authors
        .filter((a) => dir(a) && a.corresponding)
        .map((a) => a.citationSurname || a.citationName || a.name);
      const review = row.citation?.types?.some((t) => /^review$/i.test(t))
        ? "\u00a0\u00a0\u00a0\u00a0\u00a0\u00a0Review."
        : "";
      const note = corresponding.length
        ? `, ${corresponding.join(" and ")} ${corresponding.length === 1 ? "is corresponding author" : "are corresponding authors"}.`
        : "";
      const pmid = row.pmid
        ? `PMID:\u00a0${row.pmid}${note}${review}`
        : note.replace(/^, /, "");
      const spacer = i
        ? patterns.spacers[
            Math.min(i - 1, patterns.spacers.length - 1)
          ].replace(/ w14:(?:paraId|textId)="[^"]*"/g, "")
        : "";
      return (
        spacer +
        paragraph(
          "title",
          url
            ? `<w:hyperlink r:id="publication${i}" w:history="1">${title}</w:hyperlink>`
            : run(titleText, patterns.authorRun),
          true,
        ) +
        paragraph("authors", authors, true) +
        paragraph(
          "citation",
          run(publicationCitation(row), patterns.citationRun),
          Boolean(pmid || row.labNote),
        ) +
        (pmid || row.labNote
          ? paragraph(
              "pmid",
              run(pmid, patterns.pmidRun) +
                (row.labNote
                  ? "<w:r><w:tab/></w:r>" +
                    run(`(${row.labNote})`, patterns.pmidRun)
                  : ""),
            )
          : "")
      );
    })
    .join("");
  const day = new Date(`${report.start}T12:00:00Z`);
  const label =
    report.period === "year"
      ? `Year ${day.getUTCFullYear()}`
      : report.period === "week"
      ? `Week of ${day.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" })}`
      : `Month of ${day.toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" })}`;
  files["word/document.xml"] = strToU8(
    strFromU8(template["word/document.xml"])
      .replace(
        "{{PERIOD}}",
        xml(label + (report.basis === "discovery" ? " (discovered)" : "")),
      )
      .replace(
        "<!--ENTRIES-->",
        () =>
          entries ||
          paragraph(
            "authors",
            run("No publications for this period.", patterns.authorRun),
          ),
      ),
  );
  files["word/_rels/document.xml.rels"] = strToU8(
    strFromU8(template["word/_rels/document.xml.rels"]).replace(
      "</Relationships>",
      relationships.join("") + "</Relationships>",
    ),
  );
  return Buffer.from(zipSync(files, { level: 6 }));
}

import { readFileSync, realpathSync, lstatSync } from "node:fs";
import path from "node:path";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { decode } from "html-entities";
import { digest, normalizeDoi, normalizeOrcid } from "./metadata-utils.mjs";

export const STORED_AUTHOR_METADATA_RULE =
  "stored-jats-explicit-author-affiliations-v1";
const MAX_XML_BYTES = 20_000_000;
const children = (nodes, tag) => (nodes || []).filter((n) => tag in n);
const attr = (node, key) => String(node?.[":@"]?.[`@_${key}`] || "");
const rawText = (nodes) =>
  (nodes || [])
    .map((n) => {
      if ("#text" in n) return String(n["#text"]);
      return Object.entries(n)
        .filter(([k]) => k !== ":@" && k !== "label")
        .map(([, v]) => (Array.isArray(v) ? rawText(v) : ""))
        .join("");
    })
    .join("");
const text = (nodes) => decode(rawText(nodes)).replace(/\s+/g, " ").trim();

// Parse only bibliographic front matter from an already registered file. Never
// assign an article-wide address, correspondence note or coauthor's identifier.
export function storedJatsAuthorMetadata(xml) {
  const fronts = [
    ...String(xml).matchAll(/<front\b[^>]*>[\s\S]*?<\/front\s*>/g),
  ];
  if (fronts.length !== 1 || XMLValidator.validate(fronts[0][0]) !== true)
    throw Error("invalid_jats_front_matter");
  const doc = new XMLParser({
    preserveOrder: true,
    ignoreAttributes: false,
    parseTagValue: false,
    processEntities: false,
    trimValues: false,
  }).parse(fronts[0][0]);
  const front = children(doc, "front")[0]?.front;
  const metas = children(front, "article-meta");
  if (metas.length !== 1) throw Error("ambiguous_jats_article_metadata");
  const meta = metas[0]["article-meta"];
  const ids = (kind) => [
    ...new Set(
      children(meta, "article-id")
        .filter((n) => attr(n, "pub-id-type") === kind)
        .map((n) => text(n["article-id"]))
        .filter(Boolean),
    ),
  ];
  const dois = [...new Set(ids("doi").map(normalizeDoi))],
    pmids = ids("pmid");
  if (dois.length > 1 || pmids.length > 1)
    throw Error("ambiguous_jats_identifier");
  const titles = children(meta, "title-group").flatMap((n) =>
    children(n["title-group"], "article-title"),
  );
  if (titles.length !== 1) throw Error("ambiguous_jats_title");
  const affiliations = new Map();
  const collectAffiliations = (nodes) => {
    for (const n of nodes || []) {
      if (n.aff) {
        const id = attr(n, "id");
        if (id) {
          if (affiliations.has(id))
            throw Error("duplicate_jats_affiliation_id");
          affiliations.set(id, text(n.aff));
        }
      }
      if (n["contrib-group"]) collectAffiliations(n["contrib-group"]);
      if (n.contrib) collectAffiliations(n.contrib);
    }
  };
  collectAffiliations(meta);
  const contributors = [];
  const collectContributors = (nodes) => {
    for (const n of nodes || []) {
      if (
        n.contrib &&
        (!attr(n, "contrib-type") || attr(n, "contrib-type") === "author")
      )
        contributors.push(n);
      if (n["contrib-group"]) collectContributors(n["contrib-group"]);
    }
  };
  for (const g of children(meta, "contrib-group"))
    collectContributors(g["contrib-group"]);
  const authors = contributors.map((node) => {
    const names = children(node.contrib, "name"),
      collective = children(node.contrib, "collab");
    let authorName;
    if (names.length === 1 && collective.length === 0) {
      const name = names[0].name,
        given = children(name, "given-names"),
        family = children(name, "surname");
      if (given.length !== 1 || family.length !== 1)
        throw Error("unsupported_jats_author_name");
      authorName =
        `${text(given[0]["given-names"])} ${text(family[0].surname)}`.trim();
    } else if (names.length === 0 && collective.length === 1)
      authorName = text(collective[0].collab);
    else throw Error("unsupported_jats_author_name");
    if (!authorName) throw Error("unsupported_jats_author_name");
    const refs = children(node.contrib, "xref")
      .filter((n) => attr(n, "ref-type") === "aff")
      .flatMap((n) => attr(n, "rid").split(/\s+/).filter(Boolean));
    if (refs.some((id) => !affiliations.has(id)))
      throw Error("missing_jats_affiliation_reference");
    const orcids = [
      ...new Set(
        children(node.contrib, "contrib-id")
          .filter((n) => attr(n, "contrib-id-type").toLowerCase() === "orcid")
          .map((n) => normalizeOrcid(text(n["contrib-id"])))
          .filter(Boolean),
      ),
    ];
    if (orcids.length > 1) throw Error("conflicting_jats_author_orcids");
    const emails = [
      ...new Set(
        children(node.contrib, "email")
          .map((n) => text(n.email).toLowerCase())
          .filter((value) => /^[^\s@]+@[^\s@]+$/.test(value)),
      ),
    ];
    return {
      name: authorName,
      affiliations: [
        ...new Set(
          [
            ...refs.map((id) => affiliations.get(id)),
            ...children(node.contrib, "aff").map((n) => text(n.aff)),
          ].filter(Boolean),
        ),
      ],
      orcid: orcids[0] || null,
      ...(emails.length === 1 ? { email: emails[0] } : {}),
    };
  });
  if (!authors.length) throw Error("jats_has_no_authors");
  return {
    source: "stored-jats-author-metadata",
    doi: dois[0] || null,
    pmid: pmids[0] || null,
    title: text(titles[0]["article-title"]),
    authors,
  };
}

export function storedAuthorMetadata(
  db,
  {
    workIds = null,
    dataRoot = process.env.DATA_DIR || "data",
    report = {},
  } = {},
) {
  const facts = [];
  report.files = 0;
  report.accepted = 0;
  report.failures = {};
  if (workIds?.size === 0) return facts;
  let root;
  try {
    root = realpathSync(dataRoot);
  } catch {
    return facts;
  }
  const ids = workIds ? [...workIds] : [];
  for (const f of db
    .prepare(
      `SELECT f.* FROM files f JOIN works w ON w.id=f.work_id
    WHERE w.review_status!='excluded' AND f.media_type='application/xml'
    ${workIds ? `AND f.work_id IN (${ids.map(() => "?").join(",")})` : ""} ORDER BY f.work_id,f.id`,
    )
    .iterate(...ids)) {
    report.files++;
    try {
      if (
        !f.relative_path ||
        path.isAbsolute(f.relative_path) ||
        f.relative_path.split(/[\\/]/).some((p) => p === "..")
      )
        throw Error("invalid_stored_xml_path");
      const filename = path.resolve(root, f.relative_path);
      if (
        !filename.startsWith(root + path.sep) ||
        realpathSync(filename) !== filename
      )
        throw Error("invalid_stored_xml_path");
      const stat = lstatSync(filename);
      if (!stat.isFile() || stat.size > MAX_XML_BYTES)
        throw Error("invalid_stored_xml_size");
      const bytes = readFileSync(filename);
      if (digest(bytes) !== f.sha256) throw Error("stored_xml_hash_mismatch");
      const metadata = storedJatsAuthorMetadata(bytes.toString("utf8"));
      facts.push({
        workId: f.work_id,
        metadata,
        sourceUrl: f.source_url,
        observedAt: f.downloaded_at,
        fileId: f.id,
        fileSha256: f.sha256,
        rule: STORED_AUTHOR_METADATA_RULE,
      });
      report.accepted++;
    } catch (error) {
      // Preserve unavailable/unsupported files; they supply no new identity.
      const reason = error.code || error.message;
      report.failures[reason] = (report.failures[reason] || 0) + 1;
    }
  }
  return facts;
}

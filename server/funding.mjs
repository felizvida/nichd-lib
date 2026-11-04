import { XMLParser } from "fast-xml-parser";
import { cleanText, digest } from "./metadata-utils.mjs";
const array = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);
const text = (x) => cleanText(typeof x === "object" ? x?.["#text"] || "" : x);
const namedNICHD =
  /\bNICHD\b|\b(?:National|Natl\.?)\s+Inst(?:itute|\.)?\s+(?:of\s+)?Child Health\s*(?:and|&)\s*Human Develop(?:ment|\.)?/i;
// NIH's HD institute code is considered only in an actual award/funding field,
// never in titles, methods, affiliations, or arbitrary body/reference text.
const hdAward =
  /^(?:[1-9]\s*)?(?:[A-Z][A-Z0-9]\d\s*)?HD\s*[- ]?\d{5,7}(?:[-\s].*)?$/i;
export function initFunding(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS paper_funding_evidence(
    id TEXT PRIMARY KEY,work_id TEXT NOT NULL REFERENCES works(id),funder TEXT NOT NULL,
    award_id TEXT,source TEXT NOT NULL,source_id TEXT NOT NULL,evidence TEXT NOT NULL,observed_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS paper_funding_work ON paper_funding_evidence(work_id);
    CREATE TABLE IF NOT EXISTS funding_only_watchlist(work_id TEXT PRIMARY KEY REFERENCES works(id),first_seen TEXT NOT NULL,last_seen TEXT NOT NULL);`);
}
function grant(agency, award, evidence) {
  agency = text(agency);
  award = text(award);
  if (
    !namedNICHD.test(agency) &&
    !(
      hdAward.test(award) &&
      (!agency ||
        /\bNIH\b|\bHHS\b|National Institutes? of Health/i.test(agency))
    )
  )
    return null;
  return {
    funder: "NICHD",
    awardId: award || null,
    evidence: cleanText(
      evidence || [agency, award].filter(Boolean).join("; "),
    ).slice(0, 2500),
  };
}
export function fundingFromObservation(source, raw) {
  const rows = [];
  if (source === "europepmc")
    for (const g of array(raw.grantsList?.grant))
      rows.push(grant(g.agency, g.grantId));
  if (source === "pubmed")
    for (const g of array(raw.MedlineCitation?.Article?.GrantList?.Grant))
      rows.push(grant(g.Agency, g.GrantID));
  if (source === "crossref")
    for (const f of array(raw.funder)) {
      const awards = array(f.award);
      for (const a of awards.length ? awards : [null])
        rows.push(grant(f.name, a));
    }
  if (source === "openalex")
    for (const g of array(raw.grants))
      rows.push(grant(g.funder_display_name, g.award_id));
  return rows.filter(Boolean);
}
export function fundingFromXml(xml) {
  const rows = [];
  const parser = new XMLParser({
    ignoreAttributes: false,
    stopNodes: ["*.funding-source", "*.funding-statement", "*.award-id"],
  });
  for (const block of xml.match(
    /<funding-group\b[^>]*>[\s\S]*?<\/funding-group>/gi,
  ) || []) {
    const group = parser.parse(block)["funding-group"];
    for (const award of array(group?.["award-group"])) {
      const agencies = array(award["funding-source"]).map(text).join("; ");
      const ids = array(award["award-id"]);
      for (const id of ids.length ? ids : [null])
        rows.push(grant(agencies, id));
    }
    for (const f of array(group?.["funding-source"])) rows.push(grant(f, null));
    for (const f of array(group?.["funding-statement"]))
      rows.push(...statementFunding(text(f)));
  }
  // Acknowledgments can report awards absent from structured grant metadata.
  // Only acknowledgment sections, not methods, abstract text or references.
  for (const ack of xml.match(/<ack\b[^>]*>[\s\S]*?<\/ack>/gi) || [])
    rows.push(...statementFunding(cleanText(ack)));
  return rows.filter(Boolean);
}
function statementFunding(s) {
  if (!namedNICHD.test(s)) return [];
  if (
    /(?:not|never)\s+(?:supported|funded)|no\s+(?:support|funding)\s+(?:from|by)/i.test(
      s,
    )
  )
    return [];
  if (
    !/\b(?:funded|funding|supported|support|grants?|awards?|intramural research program)\b/i.test(
      s,
    )
  )
    return [];
  const agency = s.match(namedNICHD)?.[0];
  const match = namedNICHD.exec(s);
  const before = s.slice(Math.max(0, match.index - 160), match.index);
  const after = s.slice(
    match.index + match[0].length,
    match.index + match[0].length + 100,
  );
  const directedBefore =
    /(?:supported|funded|funding|support|grants?|awards?|intramural research program)\b[^.!?]{0,150}$/i.test(
      before,
    ) &&
    !/\b(?:thank|thanks|acknowledge)\b/i.test(before.split(/[.!?]/).at(-1));
  const directedAfter =
    /^[^.!?]{0,80}\b(?:funding|financial support|grants?|awards?|intramural research program)\b/i.test(
      after,
    );
  if (!directedBefore && !directedAfter) return [];
  const ids =
    s.match(
      /\b(?:[1-9]?[A-Z][A-Z0-9]\d\s*)?HD\s*[- ]?\d{5,7}(?:-\d+[A-Z0-9]*)?\b/gi,
    ) || [];
  return (ids.length ? ids : [null]).map((id) => grant(agency, id, s));
}
export function indexFunding(db, workId, source, sourceId, rows) {
  const insert = db.prepare(
    "INSERT OR IGNORE INTO paper_funding_evidence VALUES (?,?,?,?,?,?,?,?)",
  );
  for (const r of rows)
    insert.run(
      digest([workId, source, sourceId, r]),
      workId,
      r.funder,
      r.awardId,
      source,
      String(sourceId),
      r.evidence,
      new Date().toISOString(),
    );
}
// One query for a page of papers; every requested id gets a summary.
export function fundingSummaries(db, ids) {
  const summaries = new Map(
    ids.map((id) => [id, { nichdFunded: false, evidence: [] }]),
  );
  if (!ids.length) return summaries;
  for (const { work_id, ...row } of db
    .prepare(
      "SELECT work_id,source,source_id,award_id,evidence FROM paper_funding_evidence WHERE work_id IN (SELECT value FROM json_each(?)) ORDER BY work_id,source,award_id",
    )
    .all(JSON.stringify(ids))) {
    const summary = summaries.get(work_id);
    summary.nichdFunded = true;
    summary.evidence.push(row);
  }
  return summaries;
}
export function fundingSummary(db, id) {
  return fundingSummaries(db, [id]).get(id);
}

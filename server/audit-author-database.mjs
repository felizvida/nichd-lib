import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { cleanText, isNichdAffiliation } from "./metadata-utils.mjs";

export function auditAuthorDatabase(db) {
  const result = {
    works: 0,
    visibleWorks: 0,
    sourceAuthorOccurrences: 0,
    visibleSourceAuthorOccurrences: 0,
    indexedAuthorOccurrences: 0,
    visibleIndexedAuthorOccurrences: 0,
    missingOrDifferentOccurrences: 0,
    brokenAuthorReferences: 0,
    visibleAuthorEntities: 0,
    visibleVerifiedDirectoryPeople: 0,
    visibleUnresolvedOccurrences: 0,
    visibleOrcidEntities: 0,
    visibleAffiliations: 0,
    visibleExternalAffiliationOccurrences: 0,
    visibleUnassignedAffiliationOccurrences: 0,
  };
  const entities = new Set(),
    people = new Set(),
    orcids = new Set();
  const indexed = db.prepare(
    "SELECT position,name,author_id,person_id,orcid,identity_status,affiliations FROM authorships WHERE work_id=? ORDER BY position",
  );
  const entityExists = db.prepare("SELECT 1 FROM research_authors WHERE id=?");
  for (const work of db
    .prepare("SELECT id,authors,review_status FROM works")
    .iterate()) {
    const authors = JSON.parse(work.authors);
    const rows = indexed.all(work.id);
    const visible = work.review_status !== "excluded";
    result.works++;
    result.sourceAuthorOccurrences += authors.length;
    result.indexedAuthorOccurrences += rows.length;
    if (visible) {
      result.visibleWorks++;
      result.visibleSourceAuthorOccurrences += authors.length;
      result.visibleIndexedAuthorOccurrences += rows.length;
    }
    result.missingOrDifferentOccurrences += Math.abs(
      authors.length - rows.length,
    );
    for (const row of rows) {
      if (
        !authors[row.position] ||
        cleanText(authors[row.position].name) !== row.name ||
        JSON.stringify(authors[row.position].affiliations || []) !==
          row.affiliations
      )
        result.missingOrDifferentOccurrences++;
      if (!entityExists.get(row.author_id)) result.brokenAuthorReferences++;
      if (!visible) continue;
      entities.add(row.author_id);
      if (row.orcid) orcids.add(row.orcid);
      if (row.identity_status === "verified" && row.person_id)
        people.add(row.person_id);
      else result.visibleUnresolvedOccurrences++;
      const affiliations = JSON.parse(row.affiliations || "[]").filter((x) =>
        String(x).trim(),
      );
      result.visibleAffiliations += affiliations.length;
      if (!affiliations.length)
        result.visibleUnassignedAffiliationOccurrences++;
      else if (
        !affiliations.some(isNichdAffiliation) &&
        row.identity_status !== "verified"
      )
        result.visibleExternalAffiliationOccurrences++;
    }
  }
  result.visibleAuthorEntities = entities.size;
  result.visibleVerifiedDirectoryPeople = people.size;
  result.visibleOrcidEntities = orcids.size;
  return result;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const db = new DatabaseSync(
    path.resolve(process.env.DATA_DIR || "data", "nichd-pub.sqlite"),
    { readOnly: true },
  );
  try {
    console.log(JSON.stringify(auditAuthorDatabase(db), null, 2));
  } finally {
    db.close();
  }
}

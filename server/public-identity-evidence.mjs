import { digest, normalizeName, normalizeOrcid } from "./metadata-utils.mjs";
import { hasExpandedGivenName, printedAuthorParts } from "./author-names.mjs";

const APPROVED_SOURCE_HOSTS = new Set([
  "pubmed.ncbi.nlm.nih.gov",
  "pmc.ncbi.nlm.nih.gov",
]);

// Operator import of a reviewed public identifier fact. The identifier must be
// connected to an already sourced publication name for one pinned directory
// person; neither a matching name nor an ORCID alone is enough.
export function importPublicIdentityEvidence(
  db,
  facts,
  { transaction = true } = {},
) {
  const rows = facts.map((fact) => {
    const url = new URL(fact.sourceUrl);
    if (
      url.protocol !== "https:" ||
      !APPROVED_SOURCE_HOSTS.has(url.hostname) ||
      url.username ||
      url.password
    )
      throw Error("Unapproved public identity source");
    if (fact.kind !== "orcid") throw Error("Unsupported public identity kind");
    const value = normalizeOrcid(fact.value);
    const normalized = normalizeName(fact.printedName);
    if (
      !value ||
      !hasExpandedGivenName(fact.printedName) ||
      printedAuthorParts(fact.printedName).surname.replaceAll(" ", "").length <
        2 ||
      !fact.personId ||
      !/^[a-f0-9]{64}$/.test(fact.directoryNameHash || "") ||
      !fact.nameEvidenceSourceUrl ||
      !fact.basis ||
      !/^\d{4}-\d{2}-\d{2}/.test(fact.observedAt || "")
    )
      throw Error("Complete reviewed public identity fact required");
    const nameSource = new URL(fact.nameEvidenceSourceUrl);
    if (
      nameSource.protocol !== "https:" ||
      !(
        nameSource.hostname === "nih.gov" ||
        nameSource.hostname.endsWith(".nih.gov")
      ) ||
      nameSource.username ||
      nameSource.password
    )
      throw Error("Unapproved publication-name evidence source");
    return {
      personId: fact.personId,
      kind: fact.kind,
      value,
      printedName: fact.printedName,
      normalized,
      sourceUrl: url.href,
      observedAt: fact.observedAt,
      directoryNameHash: fact.directoryNameHash,
      nameEvidenceSourceUrl: nameSource.href,
      basis: fact.basis,
      evidenceHash: digest(fact),
    };
  });

  if (transaction) db.exec("BEGIN IMMEDIATE");
  try {
    const insertKey = db.prepare(
      "INSERT OR IGNORE INTO person_identity_keys VALUES (?,?,?,?,?)",
    );
    const insertEvidence = db.prepare(
      "INSERT OR IGNORE INTO public_identity_evidence VALUES (?,?,?,?,?,?,?,?,?)",
    );
    let identityKeysAdded = 0,
      evidenceAdded = 0;
    for (const row of rows) {
      const person = db
        .prepare("SELECT name FROM people WHERE id=?")
        .get(row.personId);
      if (
        !person ||
        digest(normalizeName(person.name)) !== row.directoryNameHash
      )
        throw Error("Stale or missing directory identity");
      const nameEvidence = db
        .prepare(
          `SELECT evidence_hash FROM publication_name_evidence
          WHERE person_id=? AND normalized=? AND source_url=?`,
        )
        .get(row.personId, row.normalized, row.nameEvidenceSourceUrl);
      if (!nameEvidence)
        throw Error("Sourced publication-name bridge required");
      const existing = db
        .prepare(
          "SELECT DISTINCT person_id FROM person_identity_keys WHERE kind=? AND value=?",
        )
        .all(row.kind, row.value);
      if (existing.some((key) => key.person_id !== row.personId))
        throw Error("Public identity identifier belongs to another person");
      identityKeysAdded += insertKey.run(
        row.personId,
        row.kind,
        row.value,
        `Reviewed public ${row.kind.toUpperCase()} evidence: ${row.sourceUrl}`,
        row.observedAt,
      ).changes;
      evidenceAdded += insertEvidence.run(
        row.personId,
        row.kind,
        row.value,
        row.printedName,
        row.sourceUrl,
        row.evidenceHash,
        row.observedAt,
        nameEvidence.evidence_hash,
        row.basis,
      ).changes;
    }
    if (transaction) db.exec("COMMIT");
    return {
      facts: rows.length,
      people: new Set(rows.map((row) => row.personId)).size,
      identityKeysAdded,
      evidenceAdded,
    };
  } catch (error) {
    if (transaction) db.exec("ROLLBACK");
    throw error;
  }
}

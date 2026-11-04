import { digest, normalizeName } from "./metadata-utils.mjs";

// Curator/operator import of inspected public facts, not name-variant guessing
// or an automatic web crawler. Institutional identifiers never leave the host.
export function importPublicationNameEvidence(
  db,
  facts,
  { transaction = true } = {},
) {
  const rows = [];
  for (const fact of facts) {
    const url = new URL(fact.sourceUrl);
    if (
      url.protocol !== "https:" ||
      !(url.hostname === "nih.gov" || url.hostname.endsWith(".nih.gov")) ||
      url.username ||
      url.password
    )
      throw Error("Unapproved publication-name source");
    const email = String(fact.institutionalEmail || fact.publicEmail || "")
      .trim()
      .toLowerCase();
    if (!/^[a-z0-9._%+-]+@(?:[a-z0-9.-]+\.)?nih\.gov$/.test(email))
      throw Error("Institutional public email required");
    const normalized = normalizeName(fact.name);
    const tokens = normalized.split(" ");
    if (
      tokens.length < 2 ||
      tokens[0].length < 2 ||
      !fact.basis ||
      !/^\d{4}-\d{2}-\d{2}/.test(fact.observedAt || "")
    )
      throw Error("Expanded sourced name and observation required");
    const key = digest(email);
    const candidates = db
      .prepare(
        "SELECT DISTINCT p.id,p.name FROM person_identity_keys k JOIN people p ON p.id=k.person_id WHERE k.kind='nih_email_sha256' AND k.value=?",
      )
      .all(key);
    if (candidates.length !== 1)
      throw Error("Publication-name identifier missing or ambiguous");
    const person = candidates[0];
    if (normalizeName(person.name).split(" ")[0] !== tokens[0]) {
      // A different given name is an identity decision, not a nickname rule.
      // Pin the inspected directory record and retain the independent review.
      const review = fact.identityReview;
      if (
        !review ||
        review.personId !== person.id ||
        review.directoryNameHash !== digest(normalizeName(person.name)) ||
        ![
          "official_name_and_contact",
          "directory_alias_and_independent_name",
        ].includes(review.kind) ||
        !/^[a-f0-9]{64}$/.test(review.evidenceHash || "") ||
        !review.basis ||
        !/^\d{4}-\d{2}-\d{2}/.test(review.reviewedAt || "")
      )
        throw Error(
          "Publication-name given-name conflict requires pinned identity review",
        );
      if (
        review.kind === "directory_alias_and_independent_name" &&
        email.split("@")[0] !== `${tokens[0]}.${tokens.at(-1)}`
      )
        throw Error(
          "Reviewed structured directory alias does not match publication name",
        );
    }
    rows.push({
      personId: person.id,
      normalized,
      name: fact.name,
      sourceUrl: url.href,
      evidenceHash: digest(fact),
      observedAt: fact.observedAt,
      identifierKind: "nih_email_sha256",
      identifierDigest: key,
      reviewedNameHash: fact.identityReview?.directoryNameHash,
      basis: fact.identityReview
        ? JSON.stringify({
            basis: fact.basis,
            identityReview: fact.identityReview,
          })
        : fact.basis,
    });
  }
  if (transaction) db.exec("BEGIN IMMEDIATE");
  try {
    const insert = db.prepare(
      "INSERT OR IGNORE INTO publication_name_evidence VALUES (?,?,?,?,?,?,?,?,?)",
    );
    let added = 0;
    for (const r of rows) {
      // Guard key changes between plan construction and the write transaction.
      const ids = db
        .prepare(
          "SELECT DISTINCT person_id FROM person_identity_keys WHERE kind=? AND value=?",
        )
        .all(r.identifierKind, r.identifierDigest);
      if (ids.length !== 1 || ids[0].person_id !== r.personId)
        throw Error("Stale publication-name identifier");
      if (
        r.reviewedNameHash &&
        r.reviewedNameHash !==
          digest(
            normalizeName(
              db.prepare("SELECT name FROM people WHERE id=?").get(r.personId)
                .name,
            ),
          )
      )
        throw Error("Stale publication-name directory record");
      added += insert.run(
        r.personId,
        r.normalized,
        r.name,
        r.sourceUrl,
        r.evidenceHash,
        r.observedAt,
        r.identifierKind,
        r.identifierDigest,
        r.basis,
      ).changes;
    }
    if (transaction) db.exec("COMMIT");
    return {
      added,
      facts: rows.length,
      people: new Set(rows.map((r) => r.personId)).size,
    };
  } catch (e) {
    if (transaction) db.exec("ROLLBACK");
    throw e;
  }
}

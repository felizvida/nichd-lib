import { digest, normalizeOrcid } from "./metadata-utils.mjs";
import {
  compatibleDirectoryName,
  matchesSourcedPublicationName,
} from "./author-names.mjs";

// These are observed identifiers in the author occurrence, never constructed
// email guesses. An individually assigned, uniquely owned ORCID takes priority
// over email addresses that may be embedded in a shared affiliation block.
export function publicationIdentifierCandidates(db, author) {
  let newPolicy = false;
  try {
    newPolicy =
      JSON.parse(
        db
          .prepare(
            "SELECT value FROM settings WHERE key='identity-resolution-policy'",
          )
          .get()?.value || "{}",
      ).enabled === true;
  } catch {}
  const orcidIds = new Set(),
    orcid = normalizeOrcid(author.orcid);
  if (orcid)
    for (const r of db
      .prepare(
        "SELECT person_id FROM person_identity_keys WHERE kind='orcid' AND value=?",
      )
      .all(orcid))
      orcidIds.add(r.person_id);
  if (orcidIds.size) return orcidIds;
  const ids = new Set();
  const direct = new Set(
    (
      String(author.email || "").match(
        /[A-Z0-9._%+-]+@(?:[A-Z0-9.-]+\.)?nih\.gov\b/gi,
      ) || []
    ).map((x) => x.toLowerCase()),
  );
  for (const email of JSON.stringify([
    author.affiliations || [],
    author.email || "",
  ]).match(/[A-Z0-9._%+-]+@(?:[A-Z0-9.-]+\.)?nih\.gov\b/gi) || [])
    for (const r of db
      .prepare(
        "SELECT k.person_id,p.name FROM person_identity_keys k JOIN people p ON p.id=k.person_id WHERE k.kind='nih_email_sha256' AND k.value=?",
      )
      .all(digest(email.toLowerCase()))) {
      // A shared affiliation may print a corresponding coauthor's email. It is
      // not an identifier for a differently named author. Explicit author.email
      // fields retain contradictory ownership so the resolver can block them.
      if (
        !newPolicy ||
        db
          .prepare(
            "SELECT count(DISTINCT person_id) n FROM person_identity_keys WHERE kind='nih_email_sha256' AND value=?",
          )
          .get(digest(email.toLowerCase())).n > 1 ||
        direct.has(email.toLowerCase()) ||
        compatibleDirectoryName(author.name, r.name, {
          requireExpanded: false,
        }) ||
        matchesSourcedPublicationName(db, r.person_id, author.name)
      )
        ids.add(r.person_id);
    }
  return ids;
}

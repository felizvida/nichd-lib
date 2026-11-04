import {
  cachedDirectoryNameMatcher,
  hasExpandedGivenName,
} from "./author-names.mjs";
import { publicationIdentifierCandidates } from "./public-identifiers.mjs";
import {
  isNichdAffiliation,
  normalizeOrcid,
  digest,
} from "./metadata-utils.mjs";

export const DIRECTORY_RESOLUTION_RULE =
  "individual-affiliation-unique-directory-v1";
export function directoryResolutionEnabled(db) {
  const row = db
    .prepare(
      "SELECT value FROM settings WHERE key='identity-resolution-policy'",
    )
    .get();
  try {
    return JSON.parse(row?.value || "{}").enabled === true;
  } catch {
    return false;
  }
}

// One policy for import, runtime, audit and repair. Identity and current role
// are separate: a supported identity can retain an unknown role/status.
export function resolveAffiliatedDirectoryName(db, workId, position, author) {
  const match = cachedDirectoryNameMatcher(db),
    candidates = hasExpandedGivenName(author.name) ? match(author.name) : [];
  const result = {
    personId: null,
    candidates: candidates.map((r) => r.person_id),
    rule: DIRECTORY_RESOLUTION_RULE,
  };
  if (!(author.affiliations || []).some(isNichdAffiliation))
    return { ...result, reason: "missing_individual_affiliation" };
  if (!hasExpandedGivenName(author.name))
    return { ...result, reason: "initials_need_identifier" };
  if (!candidates.length)
    return { ...result, reason: "no_directory_name_match" };
  if (candidates.length !== 1)
    return { ...result, reason: "ambiguous_directory_name" };
  const pid = candidates[0].person_id;
  const person = db
    .prepare("SELECT id,username,name,last_seen FROM people WHERE id=?")
    .get(pid);
  if (!person) return { ...result, reason: "missing_directory_context" };
  if (!person.username || !person.last_seen)
    return { ...result, reason: "directory_identity_unconfirmed" };
  if (
    db
      .prepare(
        "SELECT 1 FROM identity_source_conflicts WHERE work_id=? AND position=? AND source_hash=? AND active=1",
      )
      .get(workId, position, digest(author))
  )
    return { ...result, reason: "conflicting_primary_metadata" };
  const identifiers = publicationIdentifierCandidates(db, author);
  if ([...identifiers].some((id) => id !== pid))
    return { ...result, reason: "conflicting_publication_identifier" };
  const orcid = normalizeOrcid(author.orcid);
  const own = orcid
    ? db
        .prepare(
          "SELECT value FROM person_identity_keys WHERE person_id=? AND kind='orcid'",
        )
        .all(pid)
    : [];
  if (own.length && !own.some((r) => normalizeOrcid(r.value) === orcid))
    return { ...result, reason: "conflicting_publication_identifier" };
  const work = db.prepare("SELECT authors FROM works WHERE id=?").get(workId);
  if (work)
    for (const [i, other] of JSON.parse(work.authors).entries()) {
      if (
        i === position ||
        !(other.affiliations || []).some(isNichdAffiliation)
      )
        continue;
      const cc = hasExpandedGivenName(other.name) ? match(other.name) : [];
      if (cc.length === 1 && cc[0].person_id === pid)
        return { ...result, reason: "repeated_person_on_work" };
    }
  if (
    db
      .prepare(
        "SELECT 1 FROM authorships WHERE work_id=? AND person_id=? AND identity_status='verified' AND position!=? LIMIT 1",
      )
      .get(workId, pid, position)
  )
    return { ...result, reason: "repeated_person_on_work" };
  return {
    ...result,
    personId: pid,
    reason: "verified_directory_name_affiliation",
    evidenceHash: digest({
      rule: DIRECTORY_RESOLUTION_RULE,
      name: author.name,
      affiliations: author.affiliations,
      personId: pid,
      orcid,
    }),
    basis:
      "The publication reports an individual NICHD affiliation and an expanded given name/surname with compatible ordered middle names; the complete directory guard set has one match with an established NIH username. Conflicting identifiers, namesakes, repeated authors and prior curator decisions remain guarded.",
  };
}

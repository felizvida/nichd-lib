import {
  digest,
  normalizeName,
  isNichdAffiliation,
} from "./metadata-utils.mjs";
import {
  printedAuthorParts,
  hasExpandedGivenName,
  directoryNameMatcher,
} from "./author-names.mjs";
import {
  identifyAuthor,
  publicationIdentifierCandidates,
  roleCategory,
} from "./knowledge.mjs";
import { HAS_DIR_HISTORY_SQL, DIR_ALUM_SQL } from "./alumni.mjs";

// Deliberately a candidate detector, NEVER an identity acceptance rule. A
// constructed email is not an observed publication identifier. Existing hashed
// institutional aliases let us notice gaps without exporting the directory.
export function auditPublicationNameGaps(
  db,
  {
    summaryOnly = false,
    recentFromYear = new Date().getUTCFullYear() - 1,
  } = {},
) {
  if (!Number.isInteger(recentFromYear) || recentFromYear < 1900)
    throw Error("A valid recent publication year is required");
  const matchName = directoryNameMatcher(db);
  const roles = new Map(
    db
      .prepare(
        `SELECT p.*,${HAS_DIR_HISTORY_SQL} has_dir_history,${DIR_ALUM_SQL} dir_alum FROM people p`,
      )
      .all()
      .map((p) => [
        p.id,
        roleCategory(
          p,
          db
            .prepare(
              "SELECT * FROM person_role_claims WHERE person_id=? ORDER BY as_of DESC LIMIT 1",
            )
            .get(p.id),
          db
            .prepare(
              "SELECT * FROM person_research_role_groups WHERE person_id=? ORDER BY as_of DESC LIMIT 1",
            )
            .get(p.id),
        ),
      ]),
  );
  const keys = new Map();
  for (const r of db
    .prepare(
      "SELECT person_id,value FROM person_identity_keys WHERE kind='nih_email_sha256'",
    )
    .all()) {
    if (!keys.has(r.value)) keys.set(r.value, new Set());
    keys.get(r.value).add(r.person_id);
  }
  const names = new Map(),
    papers = new Set(),
    recentPapers = new Set();
  const counts = {
    activeVersions: 0,
    authorOccurrences: 0,
    candidateOccurrences: 0,
    explicitAffiliationOccurrences: 0,
    canonicalPapers: 0,
    printedNames: 0,
    candidatePeople: 0,
    recentCandidateOccurrences: 0,
    recentCanonicalPapers: 0,
  };
  const people = new Set(),
    reasons = {};
  for (const w of db
    .prepare(
      "SELECT w.id,w.year,w.doi,f.canonical_work_id canonical_id,w.authors FROM works w LEFT JOIN paper_families f ON f.work_id=w.id WHERE w.review_status!='excluded'",
    )
    .iterate()) {
    counts.activeVersions++;
    const authors = JSON.parse(w.authors);
    for (const [position, author] of authors.entries()) {
      counts.authorOccurrences++;
      if (!hasExpandedGivenName(author.name)) continue;
      const p = printedAuthorParts(author.name);
      const local = `${p.given[0]}.${p.surname.replaceAll(" ", "")}`;
      if (!/^[a-z]+\.[a-z]+$/.test(local)) continue;
      const candidates = new Set();
      for (const domain of ["nih.gov", "mail.nih.gov", "nichd.nih.gov"])
        for (const id of keys.get(digest(`${local}@${domain}`)) || [])
          candidates.add(id);
      if (!candidates.size) continue;
      const identity = identifyAuthor(db, w.id, position, author);
      if (identity.status === "verified") continue;
      const affiliated = (author.affiliations || []).some(isNichdAffiliation);
      const ids = [...publicationIdentifierCandidates(db, author)];
      const nameMatches = matchName(author.name);
      const matchedPerson =
        nameMatches.length === 1 ? nameMatches[0].person_id : null;
      const repeatedPerson =
        matchedPerson &&
        (authors.some((other, otherPosition) => {
          if (
            otherPosition === position ||
            !(other.affiliations || []).some(isNichdAffiliation)
          )
            return false;
          const otherMatches = matchName(other.name);
          return (
            otherMatches.length === 1 &&
            otherMatches[0].person_id === matchedPerson
          );
        }) ||
          db
            .prepare(
              "SELECT 1 FROM authorships WHERE work_id=? AND person_id=? AND identity_status='verified' AND position!=? LIMIT 1",
            )
            .get(w.id, matchedPerson, position));
      const reason = ["rejected", "review_stale"].includes(identity.status)
        ? "curator_review"
        : candidates.size !== 1
          ? "ambiguous_directory_key"
          : ids.some((id) => !candidates.has(id))
            ? "conflicting_publication_identifier"
            : nameMatches.length > 1
              ? "ambiguous_directory_name"
              : nameMatches.length === 1 &&
                  !candidates.has(nameMatches[0].person_id)
                ? "directory_key_name_conflict"
                : repeatedPerson
                  ? "repeated_directory_person_on_work"
                  : !affiliated
                    ? "missing_individual_affiliation"
                    : nameMatches.length === 1 &&
                        candidates.has(nameMatches[0].person_id) &&
                        roles.get(nameMatches[0].person_id) === "unknown"
                      ? "directory_match_without_supported_role"
                      : nameMatches.length === 1
                        ? "needs_supported_identity_review"
                        : "needs_independent_name_evidence";
      counts.candidateOccurrences++;
      if (affiliated) counts.explicitAffiliationOccurrences++;
      papers.add(w.canonical_id || w.id);
      const recent = Number.isInteger(w.year) && w.year >= recentFromYear;
      if (recent) {
        counts.recentCandidateOccurrences++;
        recentPapers.add(w.canonical_id || w.id);
      }
      reasons[reason] = (reasons[reason] || 0) + 1;
      for (const id of candidates) people.add(id);
      const nameKey = normalizeName(author.name);
      if (!names.has(nameKey))
        names.set(nameKey, {
          name: author.name,
          occurrences: 0,
          reasons: {},
          candidatePersonIds: new Set(),
          recentOccurrences: 0,
          explicitAffiliationOccurrences: 0,
          latestPublicationYear: null,
          examples: [],
        });
      const row = names.get(nameKey);
      row.occurrences++;
      row.recentOccurrences += Number(recent);
      row.explicitAffiliationOccurrences += Number(affiliated);
      if (Number.isInteger(w.year))
        row.latestPublicationYear = Math.max(
          row.latestPublicationYear || 0,
          w.year,
        );
      row.reasons[reason] = (row.reasons[reason] || 0) + 1;
      for (const id of candidates) row.candidatePersonIds.add(id);
      row.examples.push({ workId: w.id, position, year: w.year, doi: w.doi });
      row.examples.sort(
        (a, b) =>
          (b.year || 0) - (a.year || 0) ||
          a.workId.localeCompare(b.workId) ||
          a.position - b.position,
      );
      row.examples.length = Math.min(3, row.examples.length);
    }
  }
  Object.assign(counts, {
    canonicalPapers: papers.size,
    printedNames: names.size,
    candidatePeople: people.size,
    recentCanonicalPapers: recentPapers.size,
  });
  return {
    at: new Date().toISOString(),
    rule: "structured-directory-alias-candidates-v2-not-verified",
    recentFromYear,
    scope:
      "Candidate screen over active versions; canonical paper counts deduplicate versions. Constructed emails find candidates only. This is not complete identity recall or an error rate.",
    counts,
    reasons,
    ...(!summaryOnly
      ? {
          candidates: [...names.values()]
            .map((r) => ({
              ...r,
              candidatePersonIds: [...r.candidatePersonIds].sort(),
            }))
            .sort(
              (a, b) =>
                b.recentOccurrences - a.recentOccurrences ||
                b.explicitAffiliationOccurrences -
                  a.explicitAffiliationOccurrences ||
                b.occurrences - a.occurrences ||
                a.name.localeCompare(b.name),
            ),
        }
      : {}),
  };
}

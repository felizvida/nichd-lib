// Read-only workload triage. Groups are work packets, never identity assertions.
import { digest } from "./metadata-utils.mjs";
import { identifyAuthor } from "./knowledge.mjs";
import { duplicateReviewClue } from "./automatic-versions.mjs";
import { loadPublicationContext } from "./publication-stage.mjs";

const sourceConflicts = new Set([
  "author_count_conflict",
  "ambiguous_author_alignment",
  "metadata_title_conflict",
  "source_metadata_conflict",
]);
// Presentation priority only. Related manifestations stay available under All.
export const REVIEW_PRIORITY_SQL = `CASE
  WHEN c.status='verified_role_unknown' THEN 'roles'
  WHEN c.status IN ('needs_directory_history','needs_affiliation_evidence','needs_directory_context','source_incomplete','needs_metadata','stale_source','blocked_duplicate') THEN 'evidence'
  WHEN c.status='blocked_review' AND c.reason='curator_rejected_match' THEN 'evidence'
  WHEN c.status='needs_identity_review' AND c.reason IN (${[...sourceConflicts, "directory_record_has_no_confirmed_username"].map((s) => `'${s}'`).join(",")}) THEN 'evidence'
  WHEN c.status IN ('needs_identity_review','blocked_identifier','blocked_duplicate','blocked_review')
    AND EXISTS(SELECT 1 FROM paper_families f WHERE f.work_id=c.work_id AND f.canonical_work_id!=c.work_id) THEN 'evidence'
  ELSE 'attention' END`;
export function reviewPriorityCounts(db, fromYear) {
  const counts = { attention: 0, evidence: 0, roles: 0, total: 0 };
  const rows = db
    .prepare(
      `SELECT ${REVIEW_PRIORITY_SQL} priority,count(*) n
    FROM author_resolution_cases c JOIN works w ON w.id=c.work_id
    WHERE c.active=1 AND w.review_status!='excluded' AND c.status NOT IN ('verified_directory','source_other_affiliation')
    ${fromYear === null ? "" : "AND w.year>=?"} GROUP BY priority`,
    )
    .all(...(fromYear === null ? [] : [fromYear]));
  for (const row of rows) {
    counts[row.priority] = row.n;
    counts.total += row.n;
  }
  return counts;
}
export function reviewTrack(row) {
  if (row.status === "verified_role_unknown") return "role_information";
  if (row.status === "blocked_duplicate") return "paper_metadata";
  if (row.status === "needs_identity_review" && sourceConflicts.has(row.reason))
    return "paper_metadata";
  if (
    row.status === "needs_identity_review" &&
    row.reason === "directory_record_has_no_confirmed_username"
  )
    return "directory_confirmation";
  return (
    {
      needs_directory_history: "historical_directory_evidence",
      needs_affiliation_evidence: "individual_affiliation_evidence",
      needs_directory_context: "directory_context",
      source_incomplete: "publication_identifiers",
      needs_metadata: "metadata_collection",
      needs_identity_review: "identity_exceptions",
      blocked_identifier: "identity_exceptions",
      blocked_review: "identity_exceptions",
      stale_source: "inventory_refresh",
    }[row.status] || "unclassified_exception"
  );
}
export function buildReviewTriage(db, { fromYear = 2025 } = {}) {
  if (!Number.isInteger(fromYear) || fromYear < 1900 || fromYear > 2200)
    throw Error("Invalid triage year");
  const ownRead = !db.isTransaction;
  if (ownRead) db.exec("BEGIN");
  try {
    const rows = db
      .prepare(
        `SELECT c.*,w.title,w.doi,w.pmid,w.year,w.authors,w.published,
      coalesce(f.canonical_work_id,w.id) canonical_id,m.identity_status stored_identity_status,m.source_hash stored_source_hash
      FROM author_resolution_cases c JOIN works w ON w.id=c.work_id
      LEFT JOIN paper_families f ON f.work_id=w.id
      LEFT JOIN metadata_author_facts m ON m.work_id=c.work_id AND m.position=c.position
      WHERE c.active=1 AND w.review_status!='excluded' AND w.year>=?
      AND c.status NOT IN ('verified_directory','source_other_affiliation') ORDER BY w.year DESC,w.published DESC,c.work_id,c.position`,
      )
      .all(fromYear);
    const groups = new Map(),
      tracks = {},
      reasons = {},
      works = new Set(),
      rolePeople = new Set();
    let changedSources = 0,
      currentVerified = 0,
      noncanonical = 0;
    for (const row of rows) {
      const author = JSON.parse(row.authors)[row.position] || null;
      const track = reviewTrack(row),
        candidates = JSON.parse(row.candidates_json).sort();
      const sourceChanged = author
        ? digest(author) !== row.source_hash
        : row.position >= 0;
      const current = author
        ? identifyAuthor(db, row.work_id, row.position, author)
        : null;
      const sourceConflict = author
        ? Boolean(
            db
              .prepare(
                "SELECT 1 FROM identity_source_conflicts WHERE work_id=? AND position=? AND source_hash=? AND active=1",
              )
              .get(row.work_id, row.position, digest(author)),
          )
        : false;
      const key = [
        "paper_metadata",
        "individual_affiliation_evidence",
        "publication_identifiers",
        "metadata_collection",
      ].includes(track)
        ? [track, row.work_id]
        : track === "role_information" && row.person_id
          ? [track, row.person_id]
          : track === "directory_context" && candidates.length
            ? [track, candidates]
            : [
                track,
                author?.name || "missing_author",
                author?.orcid || null,
                candidates,
                row.reason,
              ];
      const id = digest(key);
      if (!groups.has(id))
        groups.set(id, {
          id,
          track,
          sourceReasons: [],
          items: [],
          ownerReviewCandidate:
            track === "identity_exceptions" ||
            track === "unclassified_exception",
          automaticResolutionApplied: false,
        });
      const group = groups.get(id);
      if (!group.sourceReasons.includes(row.reason))
        group.sourceReasons.push(row.reason);
      group.items.push({
        workId: row.work_id,
        canonicalId: row.canonical_id,
        position: row.position,
        year: row.year,
        title: row.title,
        doi: row.doi,
        pmid: row.pmid,
        author,
        status: row.status,
        reason: row.reason,
        personId: row.person_id,
        candidates,
        evidence: JSON.parse(row.evidence_json),
        sourceChanged,
        currentIdentity: current,
        activeSourceConflict: sourceConflict,
      });
      tracks[track] ||= {
        appearances: 0,
        papers: new Set(),
        groups: new Set(),
      };
      tracks[track].appearances++;
      tracks[track].papers.add(row.work_id);
      tracks[track].groups.add(id);
      reasons[row.reason] = (reasons[row.reason] || 0) + 1;
      works.add(row.work_id);
      if (track === "role_information" && row.person_id)
        rolePeople.add(row.person_id);
      if (sourceChanged) changedSources++;
      if (current?.status === "verified") currentVerified++;
      if (row.canonical_id !== row.work_id) noncanonical++;
    }
    const order = [
      "identity_exceptions",
      "unclassified_exception",
      "publication_identifiers",
      "paper_metadata",
      "directory_confirmation",
      "directory_context",
      "metadata_collection",
      "role_information",
      "individual_affiliation_evidence",
      "historical_directory_evidence",
      "inventory_refresh",
    ];
    const packets = [...groups.values()].sort(
      (a, b) =>
        order.indexOf(a.track) - order.indexOf(b.track) ||
        Math.max(...b.items.map((i) => i.year)) -
          Math.max(...a.items.map((i) => i.year)) ||
        b.items.length - a.items.length ||
        a.id.localeCompare(b.id),
    );
    const pairs = db
      .prepare(
        `SELECT d.*,a.title left_title,b.title right_title FROM duplicate_candidates d
      JOIN works a ON a.id=d.left_id JOIN works b ON b.id=d.right_id WHERE d.status='review' AND a.review_status!='excluded' AND b.review_status!='excluded'`,
      )
      .all();
    const context = loadPublicationContext(
      db,
      pairs.flatMap((p) => [p.left_id, p.right_id]),
    );
    const get = db.prepare("SELECT * FROM works WHERE id=?");
    const versionPackets = pairs.map((p) => ({
      ...p,
      ...duplicateReviewClue(get.get(p.left_id), get.get(p.right_id), context),
      automaticResolutionApplied: false,
    }));
    const summary = {
      rule: "review-workload-triage-v1",
      fromYear,
      authorAppearances: rows.length,
      papers: works.size,
      tracks: Object.fromEntries(
        Object.entries(tracks).map(([key, t]) => [
          key,
          {
            appearances: t.appearances,
            papers: t.papers.size,
            workPackets: t.groups.size,
          },
        ]),
      ),
      reasonCounts: reasons,
      verifiedRolePeople: rolePeople.size,
      currentVerifiedAppearances: currentVerified,
      changedSourceAppearances: changedSources,
      noncanonicalVersionAppearances: noncanonical,
      paperVersionPairs: versionPackets.length,
      identityChangesApplied: 0,
      productionWrites: 0,
      paidCalls: 0,
      scientificIdentityAcceptance: false,
    };
    if (packets.reduce((n, g) => n + g.items.length, 0) !== rows.length)
      throw Error("Triage coverage mismatch");
    return { summary, packets, versionPackets };
  } finally {
    if (ownRead) db.exec("ROLLBACK");
  }
}

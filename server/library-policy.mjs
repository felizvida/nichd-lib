import { isNichdAffiliation } from "./metadata-utils.mjs";
import { identifyAuthor } from "./knowledge.mjs";
import {
  loadPublicationContext,
  publicationRank,
} from "./publication-stage.mjs";
export const INCLUSION_RULE = "verified-nichd-author-v1";
export function initLibraryPolicy(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS library_scope(
    work_id TEXT PRIMARY KEY REFERENCES works(id),verified_author_count INTEGER NOT NULL,
    nichd_funded INTEGER NOT NULL,classification TEXT NOT NULL,policy_excluded INTEGER NOT NULL DEFAULT 0,
    previous_review_status TEXT,checked_at TEXT NOT NULL);`);
}
export function inclusionEnabled(db) {
  const row = db
    .prepare("SELECT value FROM settings WHERE key='library_inclusion_policy'")
    .get();
  return Boolean(row && JSON.parse(row.value).enabled);
}
export function verifiedAuthors(db, w) {
  return JSON.parse(w.authors).filter(
    (a, i) =>
      String(a.name || "").trim() &&
      ((a.affiliations || []).some(isNichdAffiliation) ||
        identifyAuthor(db, w.id, i, a).status === "verified"),
  ).length;
}
export function refreshWorkScope(
  db,
  id,
  { enforce = inclusionEnabled(db) } = {},
) {
  const w = db.prepare("SELECT * FROM works WHERE id=?").get(id);
  if (!w) return null;
  const count = verifiedAuthors(db, w);
  const funded = Boolean(
    db
      .prepare("SELECT 1 FROM paper_funding_evidence WHERE work_id=? LIMIT 1")
      .get(id),
  );
  const old = db.prepare("SELECT * FROM library_scope WHERE work_id=?").get(id);
  let owned = old?.policy_excluded || 0,
    previous = old?.previous_review_status || null;
  if (enforce && !count && w.review_status !== "excluded") {
    previous = w.review_status;
    owned = 1;
    db.prepare(
      "UPDATE works SET review_status='excluded',updated_at=CURRENT_TIMESTAMP WHERE id=?",
    ).run(id);
  } else if (
    enforce &&
    count &&
    owned &&
    !(Number(w.year) > new Date().getUTCFullYear() + 1)
  ) {
    // Only restore exclusions owned by this policy. Curator/source exclusions
    // must never be resurrected by a metadata update.
    db.prepare(
      "UPDATE works SET review_status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?",
    ).run(previous || "candidate", id);
    owned = 0;
    previous = null;
  }
  const classification = count
    ? "affiliated"
    : funded
      ? "funding_without_verified_affiliation"
      : "affiliation_unverified";
  db.prepare(
    `INSERT INTO library_scope VALUES (?,?,?,?,?,?,?) ON CONFLICT(work_id) DO UPDATE SET
    verified_author_count=excluded.verified_author_count,nichd_funded=excluded.nichd_funded,classification=excluded.classification,
    policy_excluded=excluded.policy_excluded,previous_review_status=excluded.previous_review_status,checked_at=excluded.checked_at`,
  ).run(
    id,
    count,
    Number(funded),
    classification,
    owned,
    previous,
    new Date().toISOString(),
  );
  if (funded && !count)
    db.prepare(
      "INSERT INTO funding_only_watchlist VALUES (?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP) ON CONFLICT(work_id) DO UPDATE SET last_seen=excluded.last_seen",
    ).run(id);
  return { verifiedAuthors: count, nichdFunded: funded, classification };
}
export function reconcileVisibleCanonicals(db, workIds = null) {
  const families = workIds
    ? [
        ...new Set(
          workIds
            .map(
              (id) =>
                db
                  .prepare(
                    "SELECT family_id FROM paper_families WHERE work_id=?",
                  )
                  .get(id)?.family_id,
            )
            .filter(Boolean),
        ),
      ]
    : db
        .prepare("SELECT DISTINCT family_id FROM paper_families")
        .all()
        .map((r) => r.family_id);
  let changed = 0;
  let context;
  for (const family of families) {
    const members = db
      .prepare(
        "SELECT w.*,f.canonical_work_id FROM paper_families f JOIN works w ON w.id=f.work_id WHERE f.family_id=?",
      )
      .all(family);
    const visible = members.filter((w) => w.review_status !== "excluded");
    if (!visible.length || visible.some((w) => w.id === w.canonical_work_id))
      continue;
    context ||= loadPublicationContext(db);
    visible.sort(
      (a, b) =>
        publicationRank(b, context) - publicationRank(a, context) ||
        String(b.published).localeCompare(String(a.published)) ||
        a.id.localeCompare(b.id),
    );
    changed += Number(
      db
        .prepare(
          "UPDATE paper_families SET canonical_work_id=? WHERE family_id=?",
        )
        .run(visible[0].id, family).changes,
    );
  }
  return changed;
}
export function fundingWatchlist(db) {
  return db
    .prepare(
      `SELECT w.id,w.title,w.doi,w.pmid,w.pmcid,l.first_seen,l.last_seen,
    CASE WHEN s.verified_author_count>0 THEN 'affiliation_verified_later' ELSE 'no_verified_nichd_author' END disposition,
    (SELECT json_group_array(DISTINCT coalesce(e.award_id,'')) FROM paper_funding_evidence e WHERE e.work_id=w.id) awards
    FROM funding_only_watchlist l JOIN works w ON w.id=l.work_id LEFT JOIN library_scope s ON s.work_id=w.id ORDER BY l.first_seen,w.id`,
    )
    .all()
    .map((r) => ({ ...r, awards: JSON.parse(r.awards) }));
}

import { identifyAuthor } from "./knowledge.mjs";
import { digest } from "./metadata-utils.mjs";
import {
  storeAuthorMetadata,
  projectPaperMetadata,
} from "./metadata-facts.mjs";
import { metadataProjectionStatus } from "./metadata-state.mjs";
export function captureWorkMetadata(db, id, { resolve = identifyAuthor } = {}) {
  const w = db.prepare("SELECT * FROM works WHERE id=?").get(id);
  if (!w) return;
  const authors = JSON.parse(w.authors);
  storeAuthorMetadata(
    db,
    id,
    authors,
    authors.map((a, i) => resolve(db, id, i, a)),
  );
}
export function processMetadataChanges(
  db,
  {
    limit = 500,
    resolve = identifyAuthor,
    batchSize = 25,
    stopWhen = () => false,
  } = {},
) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100000)
    throw Error("Invalid metadata update budget");
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 25)
    throw Error("Invalid metadata batch size");
  if (db.isTransaction)
    throw Error("Metadata queue must run after the source transaction");
  if (db.prepare("SELECT 1 FROM metadata_global_dirty LIMIT 1").get()) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(
        "INSERT INTO metadata_dirty SELECT w.id,1 FROM works w LEFT JOIN metadata_paper_facts p ON p.work_id=w.id WHERE p.identity_generation IS NULL OR p.identity_generation<CAST((SELECT value FROM metadata_state WHERE key='identity_generation') AS INTEGER) ON CONFLICT(work_id) DO UPDATE SET recheck_identity=1; DELETE FROM metadata_global_dirty",
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  const pending = db
    .prepare("SELECT * FROM metadata_dirty ORDER BY work_id LIMIT ?")
    .all(limit);
  let processed = 0;
  for (let start = 0; start < pending.length; start += batchSize) {
    // Between batches a caller may yield, e.g. when a daily refresh takes
    // its lease; remaining rows stay queued for the next pass.
    if (start > 0 && stopWhen()) break;
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const queued of pending.slice(start, start + batchSize)) {
        const job = db
          .prepare("SELECT * FROM metadata_dirty WHERE work_id=?")
          .get(queued.work_id);
        if (!job) continue;
        const w = db.prepare("SELECT * FROM works WHERE id=?").get(job.work_id);
        if (w) {
          const generation = Number(
            db
              .prepare(
                "SELECT value FROM metadata_state WHERE key='identity_generation'",
              )
              .get()?.value || 0,
          );
          const authors = JSON.parse(w.authors),
            old = new Map(
              db
                .prepare("SELECT * FROM metadata_author_facts WHERE work_id=?")
                .all(w.id)
                .map((f) => [f.position, f]),
            );
          const identities = authors.map((a, i) =>
            !job.recheck_identity &&
            old.get(i)?.source_hash === digest(a) &&
            old.get(i)?.identity_generation === generation
              ? JSON.parse(old.get(i).identity_json)
              : resolve(db, w.id, i, a),
          );
          storeAuthorMetadata(db, w.id, authors, identities);
        } else projectPaperMetadata(db, job.work_id);
        db.prepare("DELETE FROM metadata_dirty WHERE work_id=?").run(
          job.work_id,
        );
        processed++;
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  const status = metadataProjectionStatus(db);
  if (!status.pending && !status.global && !status.enabled)
    db.exec(
      "INSERT INTO metadata_state VALUES('enabled','1') ON CONFLICT(key) DO UPDATE SET value='1'",
    );
  return {
    processed,
    ...metadataProjectionStatus(db),
    sourceWrites: 0,
    paidCalls: 0,
    externalRequests: 0,
  };
}

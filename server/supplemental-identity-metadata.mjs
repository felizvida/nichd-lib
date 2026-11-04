import { digest, normalizeDoi } from "./metadata-utils.mjs";
import {
  fetchCoauthorMetadata,
  corroborateMetadata,
  assertCoauthorStorage,
} from "./coauthor-metadata.mjs";
import { alignIdentityMetadata } from "./review-initial-identities.mjs";

export const SUPPLEMENTAL_IDENTITY_RULE =
  "incomplete-author-metadata-independent-providers-v1";
const sourceHash = (w) =>
  digest({ doi: w.doi, pmid: w.pmid, title: w.title, authors: w.authors });

// A successful first-author-only PubMed response is an observation, not complete
// author coverage. Track each independent provider separately and retain failures.
export function enqueueSupplementalIdentityMetadata(db) {
  let enqueued = 0;
  const insert =
    db.prepare(`INSERT INTO identity_supplement_jobs(work_id,provider,source_hash) VALUES (?,?,?)
    ON CONFLICT(work_id,provider) DO UPDATE SET source_hash=excluded.source_hash,status='pending',
    attempts=0,last_attempt_at=NULL,retry_at=NULL,reason=NULL,last_result_hash=NULL
    WHERE identity_supplement_jobs.source_hash!=excluded.source_hash`);
  for (const w of db
    .prepare(
      `SELECT w.id,w.doi,w.pmid,w.title,w.authors FROM works w
    WHERE w.review_status!='excluded' AND EXISTS(SELECT 1 FROM author_resolution_cases c WHERE c.work_id=w.id
      AND c.active=1 AND c.status IN ('needs_affiliation_evidence','needs_directory_history','needs_metadata','needs_identity_review')
      AND (c.candidates_json!='[]' OR json_extract(c.evidence_json,'$.affiliationReported')=1))`,
    )
    .iterate()) {
    const hash = sourceHash(w),
      doi = /^10\.\d{4,9}\/\S+$/i.test(normalizeDoi(w.doi));
    if (doi) enqueued += insert.run(w.id, "crossref", hash).changes;
    if (doi || /^\d+$/.test(String(w.pmid || "")))
      enqueued += insert.run(w.id, "europepmc", hash).changes;
  }
  return { enqueued };
}

export async function collectSupplementalIdentityMetadata(
  db,
  {
    limit = 100,
    now,
    fetcher = fetchCoauthorMetadata,
    renewLease = () => {},
    checkStorage = assertCoauthorStorage,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    onProgress = () => {},
  } = {},
) {
  if (!Number.isInteger(limit) || limit < 0 || limit > 10000)
    throw Error("Invalid supplemental metadata budget");
  const at = new Date(now || Date.now()).toISOString();
  const order = `CASE WHEN EXISTS(SELECT 1 FROM author_resolution_cases c WHERE c.work_id=w.id AND c.active=1
    AND json_array_length(c.candidates_json)=1 AND c.status NOT IN ('verified_directory','verified_role_unknown')
    AND EXISTS(SELECT 1 FROM people p WHERE p.id=json_extract(c.candidates_json,'$[0]') AND p.status='current' AND p.is_dir=1)) THEN 0 WHEN EXISTS(SELECT 1 FROM author_resolution_cases c WHERE c.work_id=w.id AND c.active=1
    AND c.candidates_json!='[]' AND c.status NOT IN ('verified_directory','verified_role_unknown')) THEN 1 ELSE 2 END,w.year DESC,w.id,j.provider`;
  const query = (where) =>
    db.prepare(`SELECT w.*,j.provider,j.source_hash expected_source_hash,j.attempts,j.reason job_reason
    FROM identity_supplement_jobs j JOIN works w ON w.id=j.work_id WHERE w.review_status!='excluded' AND ${where} ORDER BY ${order} LIMIT ?`);
  const fresh = query("j.status='pending'").all(limit);
  const retries = query("j.status='retry_wait' AND j.retry_at<=?").all(
    at,
    limit,
  );
  const jobs = [];
  let freshAt = 0,
    retryAt = 0;
  while (
    jobs.length < limit &&
    (freshAt < fresh.length || retryAt < retries.length)
  ) {
    for (let i = 0; i < 4 && freshAt < fresh.length && jobs.length < limit; i++)
      jobs.push(fresh[freshAt++]);
    if (retryAt < retries.length && jobs.length < limit)
      jobs.push(retries[retryAt++]);
  }
  const report = {
    selected: jobs.length,
    captured: 0,
    reused: 0,
    conflicts: 0,
    retry: 0,
    stale: 0,
    requests: 0,
  };
  for (const job of jobs) {
    renewLease();
    checkStorage();
    const latest = db
      .prepare(
        "SELECT raw_json FROM observations WHERE work_id=? AND source=? ORDER BY observed_at DESC,id DESC LIMIT 1",
      )
      .get(job.id, job.provider + "-author-metadata");
    let metadata = null,
      reused = false,
      reason,
      sourceUrl = null,
      retryAfter = null;
    // Reuse retained independent observations rather than fetching them again.
    if (
      latest &&
      job.attempts === 0 &&
      job.job_reason !== "curator_requested_retry"
    ) {
      try {
        const raw = JSON.parse(latest.raw_json);
        metadata = raw.metadata || raw;
        corroborateMetadata(job, metadata);
        alignIdentityMetadata(job, metadata, { allowIdentifierConflict: true });
        if (metadata.source !== job.provider + "-author-metadata")
          throw Error("wrong_provider");
        sourceUrl = raw.sourceUrl || null;
        reused = true;
      } catch {
        metadata =
          null; /* Unusable retained metadata still gets one independent source check. */
      }
    }
    if (!metadata) {
      try {
        const result = await fetcher(job, { providers: [job.provider] });
        report.requests += result.attempts?.length || 0;
        metadata = result.metadata;
        retryAfter = result.attempts?.at(-1)?.retryAfter;
        reason =
          result.reason ||
          result.attempts?.at(-1)?.reason ||
          `source_http_${result.attempts?.at(-1)?.status || "unavailable"}`;
      } catch {
        reason = "supplemental_source_unavailable";
        report.requests++;
      }
      await sleep(500);
    }
    let conflict = null;
    if (metadata) {
      try {
        corroborateMetadata(job, metadata);
        alignIdentityMetadata(job, metadata);
      } catch (error) {
        conflict = String(error.message).slice(0, 160);
      }
      if (metadata.source !== job.provider + "-author-metadata")
        conflict = "metadata_provider_conflict";
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      const current = db.prepare("SELECT * FROM works WHERE id=?").get(job.id);
      if (
        !current ||
        current.review_status === "excluded" ||
        sourceHash(current) !== job.expected_source_hash
      ) {
        report.stale++;
        db.exec("ROLLBACK");
        continue;
      }
      const safe =
        metadata && (!conflict || conflict === "author_orcid_conflict");
      if (safe && !reused) {
        sourceUrl =
          job.provider === "crossref"
            ? `https://api.crossref.org/works/${encodeURIComponent(normalizeDoi(current.doi))}`
            : current.pmid
              ? `https://europepmc.org/article/MED/${current.pmid}`
              : `https://doi.org/${normalizeDoi(current.doi)}`;
        const raw = JSON.stringify({
          metadata,
          sourceUrl,
          rule: SUPPLEMENTAL_IDENTITY_RULE,
        });
        db.prepare(
          "INSERT OR IGNORE INTO observations VALUES (?,?,?,?,?,?,?)",
        ).run(
          digest({ workId: job.id, provider: job.provider, raw }),
          job.id,
          metadata.source,
          String(metadata.doi || metadata.pmid),
          SUPPLEMENTAL_IDENTITY_RULE,
          at,
          raw,
        );
      }
      const status = conflict
        ? "conflict"
        : metadata
          ? "complete"
          : "retry_wait";
      const requestedRetry =
        Number(retryAfter) > 0
          ? Date.parse(at) + Number(retryAfter) * 1000
          : Date.parse(retryAfter || "") || 0;
      const retryTime =
        status === "retry_wait"
          ? new Date(
              Math.max(
                requestedRetry,
                Date.parse(at) +
                  Math.min(30, 2 ** Math.min(job.attempts, 5)) * 86400000,
              ),
            ).toISOString()
          : null;
      db.prepare(
        `UPDATE identity_supplement_jobs SET status=?,attempts=attempts+1,last_attempt_at=?,retry_at=?,reason=?,last_result_hash=?
        WHERE work_id=? AND provider=? AND source_hash=?`,
      ).run(
        status,
        at,
        retryTime,
        conflict ||
          (metadata ? "independent_author_metadata_captured" : reason),
        safe ? digest(metadata) : null,
        job.id,
        job.provider,
        job.expected_source_hash,
      );
      if (safe)
        db.prepare(
          `INSERT INTO identity_resolution_dirty VALUES (?,'supplemental_metadata',?)
        ON CONFLICT(work_id) DO UPDATE SET reason=excluded.reason,updated_at=excluded.updated_at`,
        ).run(job.id, at);
      if (conflict) report.conflicts++;
      else if (metadata) report.captured++;
      else report.retry++;
      if (reused) report.reused++;
      db.exec("COMMIT");
      onProgress({ ...report });
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  return report;
}

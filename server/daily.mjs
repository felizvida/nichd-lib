import { config } from "dotenv";
config({ override: true, quiet: true });
import { randomUUID } from "node:crypto";
import { statfsSync } from "node:fs";
import path from "node:path";
import { openDb, getSetting, setSetting, upsertWork } from "./db.mjs";
import { auditPublicationNameGaps } from "./publication-name-audit.mjs";
import { runIdentityMaintenance } from "./identity-workflow.mjs";
import { harvestPage, candidateNames } from "./harvest.mjs";
import { syncFamilies } from "./knowledge.mjs";
import { processCollaboratorChanges } from "./collaborator-index.mjs";
import { processMetadataChanges } from "./metadata-projector.mjs";
import { refreshWorkScope } from "./library-policy.mjs";
import { pruneSemanticIndex } from "./semantic-index.mjs";
import {
  runCoauthorEnrichment,
  fetchCoauthorMetadata,
  assertCoauthorStorage,
  authorResolutionCoverage,
} from "./coauthor-metadata.mjs";
import {
  buildStoredMetadataPlan,
  applyStoredMetadataPlan,
} from "./stored-metadata.mjs";
import {
  buildRoleReviewPlan,
  applyRoleReviewPlan,
} from "./review-role-identities.mjs";
import {
  cachedIdentityMetadata,
  buildInitialIdentityPlan,
  applyInitialIdentityPlan,
} from "./review-initial-identities.mjs";
import {
  localDay,
  previousMonth,
  snapshotMonthlyDraft,
  REPORT_ZONE,
} from "./publications.mjs";

export const SCHEDULE = {
  timezone: REPORT_ZONE,
  hour: 6,
  metadataOnly: true,
  fulltextDownloads: false,
  paidAI: false,
};
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function failureDetails(error, stage) {
  return {
    stage,
    code: error.code || null,
    sqliteCode: error.errcode || null,
    error: String(error.message || error)
      .replace(/https?:\/\/\S+/g, "[request URL]")
      .replace(
        /((?:api[_-]?key|token|password|authorization)\s*[=:]\s*)\S+/gi,
        "$1[redacted]",
      )
      .slice(0, 500),
  };
}
export function shiftDay(day, days) {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
export function refreshDue(now, lastCompletedDay) {
  const day = localDay(now);
  const hour = Number(
    new Intl.DateTimeFormat("en-US", {
      timeZone: REPORT_ZONE,
      hour: "2-digit",
      hourCycle: "h23",
    }).format(new Date(now)),
  );
  return hour >= 6 && lastCompletedDay !== day;
}
export function dailyQueries(day, lastSuccessDay) {
  const from = [
      shiftDay(day, -7),
      lastSuccessDay ? shiftDay(lastSuccessDay, -1) : day,
    ].sort()[0],
    recent = shiftDay(day, -90);
  const epmcAff =
    '(AFF:NICHD OR AFF:"National Institute of Child Health and Human Development" OR AFF:"nichd.nih.gov")';
  const pubAff =
    '(NICHD[ad] OR "National Institute of Child Health and Human Development"[ad] OR "nichd.nih.gov"[ad])';
  const pubRange = (a, b, field) =>
    `("${a.replaceAll("-", "/")}"[${field}] : "${b.replaceAll("-", "/")}"[${field}])`;
  return {
    from,
    to: day,
    queries: {
      europepmc: `${epmcAff} AND (UPDATE_DATE:[${from} TO ${day}] OR FIRST_IDATE:[${from} TO ${day}] OR FIRST_PDATE:[${recent} TO ${day}])`,
      pubmed: `${pubAff} AND (${pubRange(from, day, "edat")} OR ${pubRange(from, day, "mdat")} OR ${pubRange(recent, day, "dp")})`,
      biorxiv: `${from}/${day}`,
    },
  };
}
export function acquireRefreshLease(db, owner, now = Date.now()) {
  return (
    db
      .prepare(
        "INSERT INTO update_lease VALUES ('daily-refresh',?,?) ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at WHERE update_lease.expires_at<? OR update_lease.owner=excluded.owner",
      )
      .run(owner, now + 15 * 60 * 1000, now).changes > 0
  );
}
export async function runDailyRefresh(
  db,
  {
    now = new Date(),
    pageFetcher = harvestPage,
    sleep = delay,
    enforceStorage = true,
    coauthorMetadataFetcher = fetchCoauthorMetadata,
    identityMaintenanceRunner = runIdentityMaintenance,
    onStage = () => {},
  } = {},
) {
  const day = localDay(now),
    id = `daily:${day}`,
    owner = randomUUID();
  if (!acquireRefreshLease(db, owner)) return { status: "locked", day };
  let stage = "start";
  const progress = (next) => {
    stage = next;
    onStage(next);
  };
  try {
    const existing = db.prepare("SELECT * FROM update_runs WHERE id=?").get(id);
    if (existing?.status === "complete")
      return { status: "already_complete", day };
    const last = db
      .prepare(
        "SELECT to_day FROM update_runs WHERE status='complete' ORDER BY to_day DESC LIMIT 1",
      )
      .get();
    const plan = dailyQueries(day, last?.to_day);
    db.prepare(
      "INSERT OR IGNORE INTO update_runs(id,day,from_day,to_day,status,started_at) VALUES (?,?,?,?,'running',?)",
    ).run(id, day, plan.from, plan.to, new Date(now).toISOString());
    db.prepare(
      "UPDATE update_runs SET status='running',finished_at=NULL,error=NULL WHERE id=?",
    ).run(id);
    for (const [source, query] of Object.entries(plan.queries))
      db.prepare(
        "INSERT OR IGNORE INTO update_sources(run_id,source,query) VALUES (?,?,?)",
      ).run(id, source, query);
    setSetting(db, "daily-refresh", {
      schedule: SCHEDULE,
      day,
      status: "running",
      startedAt: new Date(now).toISOString(),
    });
    progress("candidate_names");
    const names = candidateNames(db),
      failures = [];
    for (const source of ["europepmc", "pubmed", "biorxiv"]) {
      progress(`harvest:${source}`);
      try {
        for (;;) {
          const task = db
            .prepare("SELECT * FROM update_sources WHERE run_id=? AND source=?")
            .get(id, source);
          if (task.status === "complete") break;
          if (enforceStorage) {
            const space = statfsSync(
              path.resolve(process.env.DATA_DIR || "data"),
            );
            if (Number(space.bavail) * Number(space.bsize) < 2_000_000_000)
              throw Error(
                "Metadata storage reserve below 2 GB; no cursor advanced",
              );
          }
          if (!acquireRefreshLease(db, owner))
            throw Error("Daily refresh lease lost");
          const page = await pageFetcher(task, names);
          for (const record of page.records) {
            const result = upsertWork(db, record, source, task.query);
            if (result.id)
              db.prepare(
                "INSERT INTO update_papers VALUES (?,?,?,?) ON CONFLICT(run_id,source,work_id) DO UPDATE SET was_new=max(was_new,excluded.was_new)",
              ).run(id, source, result.id, result.created ? 1 : 0);
          }
          db.prepare(
            "UPDATE update_sources SET cursor=?,scanned=scanned+?,retained=retained+?,expected=?,status=?,error=NULL WHERE run_id=? AND source=?",
          ).run(
            page.cursor,
            page.scanned,
            page.records.length,
            page.expected,
            page.complete ? "complete" : "running",
            id,
            source,
          );
          console.log(
            JSON.stringify({
              at: new Date().toISOString(),
              run: id,
              source,
              scanned: task.scanned + page.scanned,
              retained: task.retained + page.records.length,
              complete: page.complete,
            }),
          );
          if (page.complete) break;
          await sleep(source === "pubmed" ? 500 : 400);
        }
      } catch (error) {
        const failure = failureDetails(error, stage);
        failures.push({ source, ...failure });
        db.prepare(
          "UPDATE update_sources SET status='failed',error=? WHERE run_id=? AND source=?",
        ).run(JSON.stringify(failure), id, source);
      }
    }
    const touchedWorks = new Set(
      db
        .prepare("SELECT DISTINCT work_id FROM update_papers WHERE run_id=?")
        .all(id)
        .map((row) => row.work_id),
    );
    progress("stored_metadata");
    const metadataPlan = buildStoredMetadataPlan(
      db,
      path.resolve(process.env.DATA_DIR || "data"),
      { workIds: touchedWorks },
    );
    const metadataRepairs = {
      ...applyStoredMetadataPlan(db, metadataPlan),
      failures: metadataPlan.failures,
    };
    progress("coauthor_metadata");
    const coauthorMetadata = await runCoauthorEnrichment(db, {
      workIds: touchedWorks,
      fetchMetadata: coauthorMetadataFetcher,
      checkStorage: enforceStorage ? assertCoauthorStorage : () => {},
      renewLease: () => {
        if (!acquireRefreshLease(db, owner))
          throw Error("Daily refresh lease lost");
      },
      sleep,
      now,
    });
    for (const id of coauthorMetadata.workIds || []) touchedWorks.add(id);
    progress("role_reviews");
    const roleReviews = applyRoleReviewPlan(
      db,
      buildRoleReviewPlan(db, { workIds: touchedWorks }),
    );
    progress("initial_metadata");
    const identityMetadata = cachedIdentityMetadata(db, {
      workIds: touchedWorks,
    });
    progress("initial_reviews");
    const initialReviews = applyInitialIdentityPlan(
      db,
      buildInitialIdentityPlan(db, {
        metadata: identityMetadata,
        workIds: touchedWorks,
      }),
      { metadata: identityMetadata },
    );
    progress("scope_refresh");
    for (const workId of touchedWorks) refreshWorkScope(db, workId);
    // Global durable queue also revisits old papers outside this harvest window.
    progress("identity_maintenance");
    const identityMaintenance = await identityMaintenanceRunner(db, {
      now,
      metadataLimit: 100,
      directoryLimit: 100,
      checkStorage: enforceStorage ? assertCoauthorStorage : () => {},
      renewLease: () => {
        if (!acquireRefreshLease(db, owner))
          throw Error("Daily refresh lease lost");
      },
      sleep,
      onProgress: (step) => progress(`identity_maintenance:${step}`),
    });
    progress("family_reconciliation");
    let versionFamilies, prunedSemanticDocuments;
    db.exec("BEGIN IMMEDIATE");
    try {
      versionFamilies = syncFamilies(db);
      prunedSemanticDocuments = pruneSemanticIndex(db);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    progress("collaborator_index");
    const collaborators = processCollaboratorChanges(db, { limit: 100000 });
    progress("stored_author_metadata");
    const authorMetadata = processMetadataChanges(db, { limit: 100000 });
    const status = failures.length ? "partial_failure" : "complete";
    const counts = db
      .prepare(
        "SELECT count(DISTINCT work_id) seen,count(DISTINCT CASE WHEN was_new=1 THEN work_id END) newRecords FROM update_papers WHERE run_id=?",
      )
      .get(id);
    progress("monthly_draft");
    const reportMonth = previousMonth(day);
    // One automatic immutable draft per completed month. Later revisions are explicit curator actions.
    let draft = db
      .prepare(
        "SELECT id FROM publication_drafts WHERE month=? AND basis='publication' ORDER BY generated_at LIMIT 1",
      )
      .get(reportMonth);
    if (!draft && !failures.length)
      draft = snapshotMonthlyDraft(db, reportMonth);
    progress("coverage_audit");
    const result = {
      schedule: SCHEDULE,
      day,
      status,
      from: plan.from,
      to: plan.to,
      ...counts,
      roleReviews,
      initialReviews,
      publicationNameGaps: auditPublicationNameGaps(db, {
        summaryOnly: true,
        recentFromYear: Number(day.slice(0, 4)) - 1,
      }),
      recentCanonicalAuthorCoverage: {
        fromYear: Number(day.slice(0, 4)) - 1,
        basis:
          "Stored author index; appearances, not unique people; latest observed directory roles, not roles at publication.",
        ...authorResolutionCoverage(db, {
          canonicalOnly: true,
          fromYear: Number(day.slice(0, 4)) - 1,
        }),
      },
      coauthorMetadata,
      identityMaintenance,
      collaborators,
      authorMetadata,
      metadataRepairs,
      versionFamilies,
      prunedSemanticDocuments,
      failures,
      monthlyDraft: draft || null,
    };
    progress("complete");
    result.finishedAt = new Date().toISOString();
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(
        "UPDATE update_runs SET status=?,finished_at=?,error=? WHERE id=?",
      ).run(
        status,
        result.finishedAt,
        failures.length ? JSON.stringify(failures) : null,
        id,
      );
      setSetting(db, "daily-refresh", result);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return result;
  } catch (error) {
    const failure = {
      schedule: SCHEDULE,
      day,
      status: "failed",
      finishedAt: new Date().toISOString(),
      ...failureDetails(error, stage),
    };
    try {
      db.exec("BEGIN IMMEDIATE");
      db.prepare(
        "UPDATE update_runs SET status='failed',finished_at=?,error=? WHERE id=?",
      ).run(failure.finishedAt, JSON.stringify(failure), id);
      setSetting(db, "daily-refresh", failure);
      db.exec("COMMIT");
    } catch {
      if (db.isTransaction) db.exec("ROLLBACK");
      // Preserve the original failure even if exhausted storage blocks reporting.
    }
    throw error;
  } finally {
    db.prepare(
      "DELETE FROM update_lease WHERE id='daily-refresh' AND owner=?",
    ).run(owner);
  }
}
// The scheduler's identity and family steps run multi-statement transactions;
// a reader-side writer (curator edit, AI ledger row) must not fail them with
// the 5 s default, so this connection waits up to a minute for the lock.
export const SCHEDULER_BUSY_TIMEOUT_MS = 60_000;
if (import.meta.url === `file://${process.argv[1]}`) {
  const db = openDb(undefined, { busyTimeoutMs: SCHEDULER_BUSY_TIMEOUT_MS }),
    command = process.argv[2] || "schedule";
  try {
    if (command === "status")
      console.log(
        JSON.stringify(
          {
            schedule: getSetting(db, "daily-schedule"),
            last: getSetting(db, "daily-refresh"),
            runs: db
              .prepare("SELECT * FROM update_runs ORDER BY day DESC LIMIT 14")
              .all(),
          },
          null,
          2,
        ),
      );
    else if (command === "once") {
      const result = await runDailyRefresh(db);
      console.log(JSON.stringify(result));
      if (result.status === "partial_failure") process.exitCode = 1;
    } else if (command === "schedule") {
      setSetting(db, "daily-schedule", {
        ...SCHEDULE,
        mode: "server-container",
        enabled: true,
        startedAt: new Date().toISOString(),
        catchUp:
          "On startup after 6 a.m.; missed source dates covered from last successful run with overlap",
        retryMinutes: 30,
      });
      console.log(JSON.stringify({ event: "scheduler_started", ...SCHEDULE }));
      let retryAfter = 0;
      for (;;) {
        const now = new Date(),
          day = localDay(now),
          complete = db
            .prepare(
              "SELECT day FROM update_runs WHERE day=? AND status='complete'",
            )
            .get(day);
        if (Date.now() >= retryAfter && refreshDue(now, complete?.day)) {
          try {
            const result = await runDailyRefresh(db);
            console.log(JSON.stringify(result));
          } catch (error) {
            console.error(
              JSON.stringify({
                event: "daily_refresh_failed",
                ...failureDetails(
                  error,
                  getSetting(db, "daily-refresh")?.stage || "start",
                ),
              }),
            );
          }
          retryAfter = Date.now() + 30 * 60 * 1000;
        }
        await delay(60000);
      }
    } else throw Error("Usage: daily.mjs schedule|once|status");
  } finally {
    db.close();
  }
}

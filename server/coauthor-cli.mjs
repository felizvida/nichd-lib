import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { openDb } from "./db.mjs";
import { auditPublicationNameGaps } from "./publication-name-audit.mjs";
import {
  authorResolutionCoverage,
  assertCoauthorStorage,
  enqueueCoauthorMetadata,
  needsCoauthorMetadata,
  runCoauthorEnrichment,
  buildCorroboratedIdentityRepair,
  applyCorroboratedIdentityRepair,
} from "./coauthor-metadata.mjs";
import {
  buildRoleReviewPlan,
  applyRoleReviewPlan,
} from "./review-role-identities.mjs";
import {
  refreshWorkScope,
  reconcileVisibleCanonicals,
} from "./library-policy.mjs";
const mode = process.argv[2] || "audit";
if (!["audit", "enqueue", "run", "repair"].includes(mode))
  throw Error(
    "Usage: node server/coauthor-cli.mjs audit|enqueue|run|repair [batch limit 1-100]",
  );
// Audit is read-only; mutation modes stop before schema/queue/network writes
// when capacity is insufficient. No full text or paid AI is used.
if (mode !== "audit") assertCoauthorStorage();
const filename = path.resolve(
  process.env.DATA_DIR || "data",
  "nichd-pub.sqlite",
);
const db =
  mode === "audit"
    ? new DatabaseSync(filename, { readOnly: true })
    : openDb(filename);
try {
  const coverage = authorResolutionCoverage(db);
  if (mode === "audit") {
    const eligible = [
      ...db
        .prepare(
          "SELECT id,authors FROM works WHERE review_status!='excluded' AND doi IS NOT NULL",
        )
        .iterate(),
    ].filter(needsCoauthorMetadata).length;
    const queueExists = !!db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='coauthor_metadata_jobs'",
      )
      .get();
    console.log(
      JSON.stringify(
        {
          rule: "author-level-coverage",
          readOnly: true,
          coverage,
          canonicalCoverage: authorResolutionCoverage(db, {
            canonicalOnly: true,
          }),
          recentCanonicalCoverage: {
            fromYear: new Date().getUTCFullYear() - 1,
            basis:
              "Stored authorship index; latest observed directory roles, not publication-time roles. Counts are appearances, not unique people.",
            ...authorResolutionCoverage(db, {
              canonicalOnly: true,
              fromYear: new Date().getUTCFullYear() - 1,
            }),
          },
          publicationNameGaps: auditPublicationNameGaps(db),
          metadataCandidates: eligible,
          jobs: queueExists
            ? db
                .prepare(
                  "SELECT status,count(*) n FROM coauthor_metadata_jobs GROUP BY status",
                )
                .all()
            : [],
          paidCalls: 0,
        },
        null,
        2,
      ),
    );
  } else if (mode === "enqueue") {
    const ids = new Set(
      db
        .prepare(
          "SELECT id FROM works WHERE review_status!='excluded' AND doi IS NOT NULL",
        )
        .all()
        .map((x) => x.id),
    );
    enqueueCoauthorMetadata(db, ids);
    console.log(
      JSON.stringify(
        {
          jobs: db
            .prepare(
              "SELECT status,count(*) n FROM coauthor_metadata_jobs GROUP BY status",
            )
            .all(),
          paidCalls: 0,
        },
        null,
        2,
      ),
    );
  } else if (mode === "repair") {
    const n = Number(process.argv[3] || 100);
    if (!Number.isInteger(n) || n < 1 || n > 100)
      throw Error("Batch limit must be 1-100");
    const plan = buildCorroboratedIdentityRepair(db, { limit: n });
    const applied = applyCorroboratedIdentityRepair(db, plan);
    console.log(
      JSON.stringify(
        {
          candidateWorks: plan.candidateWorks,
          withheld: plan.withheld.length,
          applied,
          after: authorResolutionCoverage(db),
          paidCalls: 0,
        },
        null,
        2,
      ),
    );
  } else {
    const n = Number(process.argv[3] || 20);
    if (!Number.isInteger(n) || n < 1 || n > 100)
      throw Error("Batch limit must be 1-100");
    const before = coverage;
    const result = await runCoauthorEnrichment(db, { limit: n });
    const ids = new Set(result.workIds || []);
    const roles = applyRoleReviewPlan(
      db,
      buildRoleReviewPlan(db, { workIds: ids }),
    );
    for (const id of ids) refreshWorkScope(db, id);
    reconcileVisibleCanonicals(db, [...ids]);
    console.log(
      JSON.stringify(
        {
          before,
          result,
          roles,
          after: authorResolutionCoverage(db),
          paidCalls: 0,
        },
        null,
        2,
      ),
    );
  }
} finally {
  db.close();
}

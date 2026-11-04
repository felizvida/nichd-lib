import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { openDb } from "./db.mjs";
import { importSeed } from "./directory-seed.mjs";
import {
  buildRoleReviewPlan,
  applyRoleReviewPlan,
  roleCoverage,
} from "./review-role-identities.mjs";
import { auditAuthorDatabase } from "./audit-author-database.mjs";

// One-off release operation. The recovery file contains the precise pre-change
// author edges and newly created review keys, allowing rollback without a
// second large database copy on the capacity-constrained hosted volume.
const db = openDb();
try {
  const plan = buildRoleReviewPlan(db);
  if (plan.counts.eligible !== 2134 || plan.counts.conflictingIdentity !== 0)
    throw Error(`Role audit changed: ${JSON.stringify(plan.counts)}`);
  const touched = [...new Set(plan.plan.map((item) => item.workId))];
  const authorships = db.prepare(
    "SELECT * FROM authorships WHERE work_id=? ORDER BY position",
  );
  const folder = path.resolve(process.env.DATA_DIR || "data", "operations");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const recovery = path.join(
    folder,
    "2026-10-22-v047-name-roles-recovery.json",
  );
  writeFileSync(
    recovery,
    JSON.stringify({
      createdAt: new Date().toISOString(),
      rule: "expanded-first-surname-compatible-middle-v1",
      counts: plan.counts,
      plan: plan.plan,
      beforeAuthorships: touched.flatMap((id) => authorships.all(id)),
      beforeCoverage: roleCoverage(db),
    }),
    { mode: 0o600, flag: "wx" },
  );
  const applied = applyRoleReviewPlan(db, plan);
  importSeed(db, JSON.parse(readFileSync(process.argv[2], "utf8")), {
    contextOnly: true,
  });
  const remaining = buildRoleReviewPlan(db);
  if (remaining.plan.length)
    throw Error("Eligible assignments remain after repair");
  const basser = plan.plan.filter((item) => item.personId === "appcost:702");
  console.log(
    JSON.stringify(
      {
        recovery,
        applied,
        basserAssignments: basser.length,
        authorDatabase: auditAuthorDatabase(db),
        after: roleCoverage(db),
        remaining: remaining.counts,
        directoryContext: Object.fromEntries(
          [
            "directory_person_context",
            "affinity_groups",
            "affinity_memberships",
          ].map((table) => [
            table,
            db.prepare(`SELECT count(*) n FROM ${table}`).get().n,
          ]),
        ),
      },
      null,
      2,
    ),
  );
} finally {
  db.close();
}

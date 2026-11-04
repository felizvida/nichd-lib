import { DatabaseSync } from "node:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { openDb } from "./db.mjs";
import {
  buildStoredMetadataPlan,
  applyStoredMetadataPlan,
} from "./stored-metadata.mjs";
import {
  buildRoleReviewPlan,
  applyRoleReviewPlan,
  roleCoverage,
} from "./review-role-identities.mjs";
import { auditColorCoverage } from "./audit-color-coverage.mjs";
import { buildAffiliationAudit } from "./audit-affiliations.mjs";
const mode = process.argv[2] || "audit",
  root = path.resolve(process.env.DATA_DIR || "data");
if (!["audit", "apply"].includes(mode)) throw Error("Use audit or apply");
const db =
  mode === "apply"
    ? openDb()
    : new DatabaseSync(path.join(root, "nichd-pub.sqlite"), { readOnly: true });
try {
  const plan = buildStoredMetadataPlan(db, root);
  if (mode === "audit") console.log(JSON.stringify(plan));
  else {
    const folder = path.join(root, "operations");
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const recovery = path.join(
      folder,
      `stored-metadata-${new Date().toISOString().replaceAll(":", "-")}-recovery.json`,
    );
    const rows = (table, id) =>
      db.prepare(`SELECT * FROM ${table} WHERE work_id=?`).all(id);
    writeFileSync(
      recovery,
      JSON.stringify({
        createdAt: new Date().toISOString(),
        rule: plan.rule,
        plan,
        before: plan.plans.map((p) => ({
          work: db.prepare("SELECT * FROM works WHERE id=?").get(p.id),
          authorships: rows("authorships", p.id),
          reviews: rows("identity_reviews", p.id),
          bindings: rows("identity_review_bindings", p.id),
          matches: rows("matches", p.id),
          identifiers: rows("identifiers", p.id),
        })),
      }),
      { mode: 0o600, flag: "wx" },
    );
    const applied = applyStoredMetadataPlan(db, plan);
    const rolePlan = buildRoleReviewPlan(db, {
      workIds: new Set(plan.plans.map((p) => p.id)),
    });
    const roles = applyRoleReviewPlan(db, rolePlan);
    const audit = auditColorCoverage(db);
    console.log(
      JSON.stringify({
        recovery,
        applied,
        roles,
        roleCoverage: roleCoverage(db),
        colorAudit: audit,
        affiliationAudit: buildAffiliationAudit(db).summary,
        failures: plan.failures,
      }),
    );
  }
} finally {
  db.close();
}

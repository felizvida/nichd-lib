import { DatabaseSync } from "node:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { openDb } from "./db.mjs";
import { buildAutomaticPreprintPlan } from "./preprint-matches.mjs";
import { buildAutomaticVersionPlan } from "./automatic-versions.mjs";
import { syncFamilies } from "./knowledge.mjs";
import { abstractIndexStatus, pruneSemanticIndex } from "./semantic-index.mjs";

const mode = process.argv[2] || "audit";
if (!["audit", "apply"].includes(mode))
  throw Error("Usage: node server/preprint-cli.mjs audit|apply");
const root = path.resolve(process.env.DATA_DIR || "data");
const db =
  mode === "apply"
    ? openDb()
    : new DatabaseSync(path.join(root, "nichd-pub.sqlite"), { readOnly: true });
try {
  const audit = buildAutomaticPreprintPlan(db);
  const general = buildAutomaticVersionPlan(db);
  const output = { mode, ...audit, general };
  if (mode === "apply") {
    const folder = path.join(root, "operations");
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const families = db.prepare("SELECT * FROM paper_families").all();
    const affectedFamilies = new Set(
      families
        .filter((row) =>
          [
            ...audit.plan.map((item) => [item.preprintId, item.journalId]),
            ...general.links.map((item) => [item.leftId, item.rightId]),
          ].some((ids) => ids.includes(row.work_id)),
        )
        .map((row) => row.family_id),
    );
    const affectedWorks = new Set(
      families
        .filter((row) => affectedFamilies.has(row.family_id))
        .map((row) => row.work_id),
    );
    const vectors = [];
    for (const id of affectedWorks) {
      const document = db
        .prepare("SELECT * FROM semantic_documents WHERE work_id=?")
        .get(id);
      if (!document) continue;
      const vector = db
        .prepare("SELECT embedding FROM semantic_vectors_v1 WHERE rowid=?")
        .get(document.id);
      vectors.push({
        document,
        embeddingBase64: Buffer.from(vector.embedding).toString("base64"),
      });
    }
    const recovery = path.join(
      folder,
      `preprint-families-${new Date().toISOString().replaceAll(":", "-")}-recovery.json`,
    );
    writeFileSync(
      recovery,
      JSON.stringify({
        createdAt: new Date().toISOString(),
        audit,
        beforeFamilies: families,
        beforeRedirects: db.prepare("SELECT * FROM family_redirects").all(),
        beforeDuplicates: db
          .prepare("SELECT * FROM duplicate_candidates")
          .all(),
        beforeAutomaticLinks: db
          .prepare("SELECT * FROM automatic_preprint_links")
          .all(),
        beforeAutomaticFamilyLinks: db
          .prepare("SELECT * FROM automatic_family_links")
          .all(),
        beforeAutomaticDuplicateDecisions: db
          .prepare("SELECT * FROM automatic_duplicate_decisions")
          .all(),
        general,
        vectors,
      }),
      { mode: 0o600, flag: "wx" },
    );
    db.exec("BEGIN IMMEDIATE");
    try {
      output.families = syncFamilies(db);
      output.prunedSemanticDocuments = pruneSemanticIndex(db);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    output.recovery = recovery;
    output.semantic = abstractIndexStatus(db);
    output.pendingDuplicateReview = db
      .prepare(
        "SELECT count(*) n FROM duplicate_candidates WHERE status='review'",
      )
      .get().n;
  }
  console.log(JSON.stringify(output, null, 2));
} finally {
  db.close();
}

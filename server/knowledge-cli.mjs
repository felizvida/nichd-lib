import { config } from "dotenv";
config({ override: true, quiet: true });
import { openDb } from "./db.mjs";
import {
  indexAuthors,
  indexObservation,
  syncFamilies,
  queueDuplicates,
} from "./knowledge.mjs";
import { exportAnalysisDatabases } from "./analysis-databases.mjs";
const db = openDb(),
  command = process.argv[2] || "rebuild";
try {
  if (command === "rebuild") {
    let n = 0;
    db.exec("BEGIN IMMEDIATE");
    for (const row of db
      .prepare("SELECT id,work_id,source,raw_json FROM observations")
      .iterate()) {
      indexObservation(
        db,
        row.work_id,
        row.source,
        JSON.parse(row.raw_json),
        row.id,
      );
      n++;
      if (n % 500 === 0) {
        db.exec("COMMIT");
        console.log(JSON.stringify({ stage: "metadata", observations: n }));
        db.exec("BEGIN IMMEDIATE");
      }
    }
    db.exec("COMMIT");
    n = 0;
    db.exec("BEGIN IMMEDIATE");
    for (const row of db.prepare("SELECT id,authors FROM works").iterate()) {
      indexAuthors(db, row.id, JSON.parse(row.authors));
      n++;
      if (n % 250 === 0) {
        db.exec("COMMIT");
        console.log(JSON.stringify({ stage: "authors", works: n }));
        db.exec("BEGIN IMMEDIATE");
      }
    }
    const families = syncFamilies(db),
      duplicateCandidates = queueDuplicates(db);
    db.exec("COMMIT");
    console.log(
      JSON.stringify({ stage: "indexed", ...families, duplicateCandidates }),
    );
    console.log(
      JSON.stringify({
        stage: "exported",
        ...(await exportAnalysisDatabases(db)),
      }),
    );
  } else if (command === "export")
    console.log(JSON.stringify(await exportAnalysisDatabases(db)));
  else if (command === "status")
    console.log(
      JSON.stringify({
        authorships: db
          .prepare(
            "SELECT identity_status,role,count(*) n FROM authorships GROUP BY identity_status,role",
          )
          .all(),
        families: db
          .prepare("SELECT count(DISTINCT family_id) n FROM paper_families")
          .get(),
        terms: db
          .prepare("SELECT scheme,count(*) n FROM paper_terms GROUP BY scheme")
          .all(),
        metadata: db
          .prepare("SELECT value FROM settings WHERE key='analysis_export'")
          .get(),
      }),
    );
  else throw Error("Usage: knowledge-cli.mjs rebuild|export|status");
} catch (error) {
  try {
    db.exec("ROLLBACK");
  } catch {}
  console.error({ error: error.message });
  process.exitCode = 1;
} finally {
  db.close();
}

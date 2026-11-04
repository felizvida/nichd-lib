// Private NIH operator command. stdout is aggregate-only; no application jobs.
import { DatabaseSync } from "node:sqlite";
import { readFileSync, statSync } from "node:fs";
import { importDirectoryReviewBundle } from "./directory-review.mjs";
try {
  const [command, bundleFile, databaseFile, ...rest] = process.argv.slice(2);
  if (
    command !== "import" ||
    !bundleFile ||
    !databaseFile ||
    rest.length ||
    statSync(bundleFile).size > 32 * 1024 * 1024 ||
    !statSync(databaseFile).isFile()
  )
    throw Error("Invalid arguments");
  const input = JSON.parse(readFileSync(bundleFile, "utf8"));
  const db = new DatabaseSync(databaseFile);
  try {
    db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000");
    if (
      !db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE name='people' AND type='table'",
        )
        .get()
    )
      throw Error("Existing library required");
    console.log(JSON.stringify(importDirectoryReviewBundle(db, input)));
  } finally {
    db.close();
  }
} catch {
  process.stderr.write('{"error":"DIRECTORY_REVIEW_IMPORT_FAILED"}\n');
  process.exitCode = 1;
}

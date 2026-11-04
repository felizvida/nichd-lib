import { config } from "dotenv";
config({ override: true, quiet: true });
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { openDb } from "./db.mjs";
import {
  runIdentityMaintenance,
  identityResolutionSummary,
} from "./identity-workflow.mjs";
import { assertCoauthorStorage } from "./coauthor-metadata.mjs";
const mode = process.argv[2] || "status",
  filename = path.resolve(process.env.DATA_DIR || "data", "nichd-pub.sqlite");
if (!["status", "run"].includes(mode))
  throw Error(
    "Usage: node server/identity-cli.mjs status|run [metadata limit 0-10000] [directory limit 0-2000]",
  );
if (mode === "run") assertCoauthorStorage();
const db =
  mode === "status"
    ? new DatabaseSync(filename, { readOnly: true })
    : openDb(filename);
try {
  console.log(
    JSON.stringify(
      mode === "status"
        ? identityResolutionSummary(db)
        : await runIdentityMaintenance(db, {
            metadataLimit: Number(process.argv[3] || 100),
            directoryLimit: Number(process.argv[4] || 100),
          }),
      null,
      2,
    ),
  );
} finally {
  db.close();
}

import assert from "node:assert/strict";
import { openDb, refreshLeaseHeld } from "./db.mjs";
import { processMetadataChanges } from "./metadata-projector.mjs";
assert.equal(process.env.AI_ENABLED, "false");
assert.ok(!process.env.OPENAI_API_KEY);
const filename = process.argv[2];
if (!filename) throw Error("Metadata database path required");
const db = openDb(filename);
try {
  processMetadataChanges(db, {
    limit: 1000,
    batchSize: 1,
    stopWhen: () => refreshLeaseHeld(db),
  });
} finally {
  db.close();
}

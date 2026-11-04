import { config } from "dotenv";
config({ override: true, quiet: true });
const { openDb } = await import("./db.mjs");
const { adjudicatePendingVersions, adjudicatePair } =
  await import("./preprint-adjudication.mjs");
const { budgetStatus } = await import("./budget.mjs");
const db = openDb();
try {
  const retry = process.argv
    .find((arg) => arg.startsWith("--retry="))
    ?.slice(8);
  let result;
  if (retry) {
    if (!/^[a-f0-9]{64}$/.test(retry)) throw Error("Invalid exact retry hash");
    const row = db
      .prepare(
        "SELECT * FROM semantic_version_decisions WHERE source_hash=? AND status='failed'",
      )
      .get(retry);
    if (!row) throw Error("No failed assessment at that exact hash");
    const get = (id) => db.prepare("SELECT * FROM works WHERE id=?").get(id);
    const { studyPairHash } = await import("./preprint-semantics.mjs");
    const p = get(row.preprint_id),
      j = get(row.journal_id);
    if (studyPairHash(p, j) !== retry)
      throw Error("Retry source evidence has changed");
    result = {
      results: [
        await adjudicatePair(db, p, j, undefined, { retryFailed: true }),
      ],
      errors: [],
    };
  } else
    result = await adjudicatePendingVersions(db, Number(process.argv[2] || 5));
  console.log(JSON.stringify({ ...result, budget: budgetStatus(db) }, null, 2));
  if (result.errors.length) process.exitCode = 1;
} finally {
  db.close();
}

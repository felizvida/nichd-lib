import { adjudicatePendingVersions } from "./preprint-adjudication.mjs";
import { syncFamilies } from "./knowledge.mjs";
import { pruneSemanticIndex } from "./semantic-index.mjs";

export function startPreprintWorker(db) {
  // Opt-in only on the existing hosted key/ledger. Scheduler remains keyless.
  if (
    process.env.SEMANTIC_VERSION_AUTORUN !== "true" ||
    process.env.AI_ENABLED !== "true" ||
    !process.env.OPENAI_API_KEY
  )
    return () => {};
  let active = false,
    stopped = false;
  const run = async () => {
    if (active || stopped) return;
    active = true;
    try {
      const result = await adjudicatePendingVersions(db, 5);
      if (result.errors.length)
        console.warn(
          "Semantic version batch stopped after a failed assessment; cached failures require diagnosis before retry",
        );
      if (!stopped && result.processed) {
        db.exec("BEGIN IMMEDIATE");
        try {
          syncFamilies(db);
          pruneSemanticIndex(db);
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
        console.log(`Semantic versions: ${result.processed} pairs assessed`);
      }
    } catch {
      console.warn(
        "Semantic version job paused after an error or budget limit; no unverified links applied",
      );
    } finally {
      active = false;
    }
  };
  const initial = setTimeout(run, 30000),
    timer = setInterval(run, 6 * 60 * 60 * 1000);
  initial.unref();
  timer.unref();
  return () => {
    stopped = true;
    clearTimeout(initial);
    clearInterval(timer);
  };
}

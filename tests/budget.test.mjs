import test from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../server/db.mjs";
import {
  budgetStatus,
  reserveCost,
  settleCost,
  estimateUSD,
} from "../server/budget.mjs";

test("Cumulative $25 allowance reserves costs, survives month changes, and cannot be raised through environment", () => {
  const prior = process.env.AI_PILOT_USD_LIMIT;
  process.env.AI_PILOT_USD_LIMIT = "100";
  const db = openDb(":memory:");
  try {
    assert.equal(budgetStatus(db).limitUSD, 25);
    db.prepare(
      "INSERT INTO ai_usage(id,month,model,task,tokens,status) VALUES (1,'2026-10','gpt-6-astra','test',1,'reserved')",
    ).run();
    assert.equal(reserveCost(db, 1, "gpt-6-astra", 100000, 1000), 3.55);
    assert.equal(budgetStatus(db).remainingUSD, 21.45);
    settleCost(db, 1, "gpt-6-astra", {
      input_tokens: 1000,
      output_tokens: 100,
    });
    assert.equal(budgetStatus(db).estimatedSpentAndReservedUSD, 0.04);
    db.prepare("UPDATE ai_usage SET month='2026-09'").run();
    assert.equal(budgetStatus(db).estimatedSpentAndReservedUSD, 0.04);
    assert.throws(
      () => reserveCost(db, 2, "gpt-6-astra", 1000000, 100000),
      /allowance/,
    );
    assert.throws(() => estimateUSD("unreviewed-model", 1, 1), /price ceiling/);
  } finally {
    db.close();
    if (prior === undefined) delete process.env.AI_PILOT_USD_LIMIT;
    else process.env.AI_PILOT_USD_LIMIT = prior;
  }
});

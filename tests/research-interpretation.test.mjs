import test from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../server/db.mjs";
import { buildResearchPlan } from "../server/research-plan.mjs";
import { interpretResearchPlan } from "../server/research-interpretation.mjs";

test("interpreter uses one bounded structured call, records refusal costs, and never retries silently", async () => {
  const keys = ["OPENAI_API_KEY", "OPENAI_MODEL", "AI_ENABLED"],
    saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const fetch = globalThis.fetch,
    db = openDb(":memory:");
  Object.assign(process.env, {
    OPENAI_API_KEY: "synthetic-test-key",
    OPENAI_MODEL: "gpt-6-astra",
    AI_ENABLED: "true",
  });
  let calls = 0;
  globalThis.fetch = async (_url, options) => {
    calls++;
    const payload = JSON.parse(options.body);
    assert.equal(payload.store, false);
    assert.equal(payload.max_output_tokens, 1400);
    assert.equal(payload.text.format.type, "json_schema");
    assert.ok(payload.text.format.schema.properties.references);
    assert.ok(
      payload.input[0].content.includes(
        "Do not assume a pronoun refers to authors or papers",
      ),
    );
    assert.ok(!options.body.includes("synthetic-test-key"));
    assert.ok(!options.body.includes("publicationNameCandidates"));
    return new Response(
      JSON.stringify({
        id: "resp_fixture",
        object: "response",
        created_at: 1,
        status: "completed",
        model: "gpt-6-astra",
        output: [
          {
            type: "message",
            role: "assistant",
            id: "msg_fixture",
            status: "completed",
            content: [{ type: "refusal", refusal: "Synthetic refusal" }],
          },
        ],
        usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  try {
    const query = "human studies only",
      plan = buildResearchPlan(query, []);
    await assert.rejects(
      interpretResearchPlan(db, { query, plan, candidates: [] }),
      /unavailable/,
    );
    assert.equal(calls, 1);
    const usage = db.prepare("SELECT * FROM ai_usage").get();
    assert.equal(usage.task, "query_interpretation");
    assert.equal(usage.status, "complete");
    assert.ok(
      db.prepare("SELECT charged_usd FROM ai_costs").get().charged_usd > 0,
    );
    process.env.AI_ENABLED = "false";
    await assert.rejects(
      interpretResearchPlan(db, { query, plan, candidates: [] }),
      /not enabled/,
    );
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = fetch;
    db.close();
    for (const k of keys)
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { openDb, upsertWork, setSetting } from "../server/db.mjs";
import { createApp } from "../server/app.mjs";
import {
  nextAbstractDocuments,
  upsertAbstractEmbedding,
} from "../server/semantic-index.mjs";
import {
  buildResearchEvidence,
  renderResearchAnswer,
  assertResearchEvidence,
  sourceHash,
  sentenceWindows,
} from "../server/research-evidence.mjs";
import {
  prepareResearch,
  generateResearch,
} from "../server/research-assistant.mjs";
import { searchWithPlan } from "../server/research-planner.mjs";

const paper = (db, id, extra = {}) =>
  upsertWork(
    db,
    {
      sourceId: id,
      title: `Study ${id}`,
      abstract:
        "Researchers measured β-cell activity in human tissue. The study used microscopy. The sample was small and follow-up was not available.",
      authors: [{ name: "Test Scientist", affiliations: ["NICHD, NIH"] }],
      year: 2020,
      published: "2020-01-01",
      ...extra,
    },
    "test",
  ).id;
const vector = () => {
  const v = Array(3072).fill(0);
  v[0] = 1;
  return v;
};
const noAI = () => {
  throw new Error("Provider must not be called");
};
function answer(evidence) {
  return {
    statements: [
      {
        text: "The study used microscopy.",
        category: "methods",
        span_ids: [evidence.spans[0].id],
      },
    ],
    gaps: ["Long-term outcomes are not reported in the supplied evidence."],
    insufficient_evidence: false,
  };
}

test("research statements render exact Unicode source slices and reject malformed or stale evidence", () => {
  const db = openDb(":memory:");
  try {
    const id = paper(db, "span");
    const evidence = buildResearchEvidence(db, [id], "methods");
    const result = renderResearchAnswer(db, answer(evidence), evidence);
    assert.ok(result.citations[0].quote.includes("β-cell"));
    assert.equal(result.citations[0].quote, evidence.spans[0].text);
    assert.equal(
      result.citations[0].sourceHash,
      sourceHash(
        db
          .prepare("SELECT text FROM passages WHERE id=?")
          .get(evidence.spans[0].passage_id).text,
      ),
    );
    assert.throws(
      () =>
        renderResearchAnswer(
          db,
          {
            ...answer(evidence),
            statements: [
              { text: "No source", category: "answer", span_ids: [] },
            ],
          },
          evidence,
        ),
      /evidence requirements/,
    );
    assert.throws(() =>
      renderResearchAnswer(
        db,
        {
          ...answer(evidence),
          statements: [
            { text: "Bad ID", category: "answer", span_ids: ["S999"] },
          ],
        },
        evidence,
      ),
    );
    assert.throws(
      () =>
        assertResearchEvidence(db, {
          ...evidence,
          spans: [{ ...evidence.spans[0], start: 1 }],
        }),
      /source text changed/,
    );
    db.prepare("UPDATE passages SET text=? WHERE id=?").run(
      "Changed source text",
      evidence.spans[0].passage_id,
    );
    assert.throws(
      () => assertResearchEvidence(db, evidence),
      /source text changed/,
    );
  } finally {
    db.close();
  }
});

test("sentence windows retain adjacent qualifications and label exceptionally long sentence cuts", () => {
  const text =
    "The experiment used mouse cells. Treatment increased the measured signal. This finding did not establish a benefit in humans. Follow-up was unavailable.";
  const windows = sentenceWindows({ text }, "signal");
  assert.ok(
    windows.some(
      (w) =>
        w.text.includes("Treatment increased") &&
        w.text.includes("did not establish") &&
        w.text.includes("mouse cells"),
    ),
  );
  for (const w of windows) assert.equal(w.text, text.slice(w.start, w.end));
  const long = sentenceWindows({ text: "word ".repeat(400) + "." }, "word");
  assert.ok(long.every((w) => w.contextTruncated));
  assert.ok(long.every((w) => w.text.split(/\s+/).length <= 160));
});

test("Ask reuses accepted OR scope and reads a small source pool without a new interpretation or embedding", async () => {
  const db = openDb(":memory:");
  try {
    const a = paper(db, "a", { authors: [{ name: "Riley Dawson" }] });
    const b = paper(db, "b", { authors: [{ name: "Harper Larkin" }] });
    paper(db, "outside");
    const query = "Riley Dawson or Harper Larkin";
    const search = await searchWithPlan(
      db,
      { version: "research-plan-v2", query },
      { embed: noAI },
    );
    const result = await prepareResearch(
      db,
      {
        task: "answer",
        question: "What did they find?",
        searchScope: { query, mode: "research", planRef: search.planRef },
      },
      { embed: noAI },
    );
    assert.deepEqual(
      new Set(result.evidence.papers.map((p) => p.id)),
      new Set([a, b]),
    );
    assert.equal(result.retrieval.method, "accepted-search");
    assert.equal(db.prepare("SELECT count(*) n FROM ai_usage").get().n, 0);
  } finally {
    db.close();
  }
});

test("comparison allocates bounded evidence to every selected paper and counts overlapping spans once", () => {
  const db = openDb(":memory:");
  try {
    const long = Array.from({ length: 600 }, (_, i) => `measurement${i}`).join(
      " ",
    );
    const ids = Array.from({ length: 5 }, (_, i) =>
      paper(db, `long-${i}`, { abstract: long }),
    );
    const evidence = buildResearchEvidence(db, ids, "measurement300");
    assert.ok(evidence.spans.length <= 30);
    for (const id of ids) {
      assert.ok(evidence.spans.some((s) => s.workId === id));
      const coverage = evidence.coverage.papers.find((p) => p.workId === id);
      assert.ok(coverage.selectedCharacters <= coverage.availableCharacters);
    }
    assert.equal(db.prepare("SELECT count(*) n FROM ai_usage").get().n, 0);
  } finally {
    db.close();
  }
});

test("selected comparisons reject duplicate versions, excluded papers and absent evidence without provider calls", async () => {
  const db = openDb(":memory:");
  try {
    const first = paper(db, "one"),
      second = paper(db, "two");
    await assert.rejects(
      () =>
        prepareResearch(
          db,
          { task: "compare", workIds: [first, first], question: "Compare" },
          { embed: noAI },
        ),
      /distinct papers/,
    );
    const preprint = paper(db, "preprint", { type: "preprint" });
    db.prepare("INSERT OR REPLACE INTO paper_families VALUES (?,?,?,?)").run(
      preprint,
      "test-family",
      first,
      "fixture",
    );
    await assert.rejects(
      () =>
        prepareResearch(
          db,
          { task: "compare", workIds: [first, preprint], question: "Compare" },
          { embed: noAI },
        ),
      /distinct papers/,
    );
    db.prepare("UPDATE works SET review_status='excluded' WHERE id=?").run(
      second,
    );
    await assert.rejects(
      () =>
        prepareResearch(
          db,
          { task: "compare", workIds: [first, second] },
          { embed: noAI },
        ),
      /visible NICHD/,
    );
    const empty = paper(db, "empty", { abstract: "" });
    const result = await generateResearch(
      db,
      { task: "summary", workId: empty },
      { embed: noAI },
    );
    assert.equal(result.insufficient_evidence, true);
    assert.equal(result.model, undefined);
  } finally {
    db.close();
  }
});

test("search scope intersects filters, and title-only metadata never supplies scientific excerpts", async () => {
  const db = openDb(":memory:");
  try {
    const keep = paper(db, "target", { title: "Target placental microscopy" });
    paper(db, "distractor", { title: "Unrelated tissue study" });
    const title = paper(db, "title", {
      title: "Target placental methods",
      abstract: "",
    });
    for (const doc of nextAbstractDocuments(db, 20))
      upsertAbstractEmbedding(db, doc, vector());
    const result = await prepareResearch(
      db,
      {
        task: "answer",
        question: "microscopy",
        filters: { ids: [keep, "deleted-reading-list-entry"] },
        searchScope: { query: "Target", mode: "keyword" },
      },
      { embed: async () => vector() },
    );
    assert.deepEqual(
      result.evidence.papers.map((p) => p.id),
      [keep],
    );
    assert.equal(buildResearchEvidence(db, [title], "methods").spans.length, 0);
    const researched = await prepareResearch(
      db,
      {
        task: "answer",
        question: "methods",
        searchScope: { query: 'author:"Test Scientist"', mode: "research" },
      },
      { embed: async () => vector() },
    );
    assert.ok(researched.evidence.papers.some((p) => p.id === keep));
    setSetting(db, "library_inclusion_policy", { enabled: true });
    db.prepare(
      "UPDATE library_scope SET verified_author_count=0 WHERE work_id=?",
    ).run(keep);
    await assert.rejects(
      () =>
        prepareResearch(db, { task: "summary", workId: keep }, { embed: noAI }),
      /visible NICHD/,
    );
  } finally {
    db.close();
  }
});

test("collection answers use constrained hybrid discovery and never substitute keyword-only evidence", async () => {
  const db = openDb(":memory:");
  try {
    const keep = paper(db, "keep"),
      outside = paper(db, "outside", { year: 2021, published: "2021-01-01" });
    await assert.rejects(
      () =>
        prepareResearch(
          db,
          {
            task: "answer",
            question: "cell activity",
            filters: { year: "2020" },
          },
          { embed: noAI },
        ),
      /no compatible/,
    );
    for (const doc of nextAbstractDocuments(db, 10))
      upsertAbstractEmbedding(db, doc, vector());
    let calls = 0;
    const result = await prepareResearch(
      db,
      { task: "answer", question: "cell activity", filters: { year: "2020" } },
      {
        embed: async () => {
          calls++;
          return vector();
        },
      },
    );
    assert.deepEqual(
      result.evidence.papers.map((p) => p.id),
      [keep],
    );
    assert.ok(!result.evidence.papers.some((p) => p.id === outside));
    assert.equal(calls, 1);
    await prepareResearch(
      db,
      { task: "answer", question: "cell activity", filters: { year: "2020" } },
      { embed: noAI },
    );
  } finally {
    db.close();
  }
});

test("research API preserves reader, curator, cross-origin and verified-authorship boundaries", async () => {
  const db = openDb(":memory:");
  try {
    const id = paper(db, "protected");
    const app = createApp(db, {
      accessToken: "reader-test",
      curatorToken: "curator-test",
      publicRead: true,
      publicAI: false,
    });
    const body = {
      task: "summary",
      workId: id,
      evidenceVersion: "source-spans-v1",
    };
    assert.equal(
      (await request(app).post("/nichd-pub/api/ai").send(body)).status,
      403,
    );
    assert.equal(
      (
        await request(app)
          .post("/nichd-pub/api/ai")
          .set("Authorization", "Bearer curator-test")
          .set("Origin", "https://foreign.example")
          .send(body)
      ).status,
      403,
    );
    const publicApp = createApp(db, {
      accessToken: "reader-test",
      curatorToken: "curator-test",
      publicRead: true,
      publicAI: true,
    });
    assert.equal(
      (
        await request(publicApp)
          .post("/nichd-pub/api/ai")
          .send({ ...body, workIds: Array(6).fill(id) })
      ).status,
      400,
    );
    setSetting(db, "library_inclusion_policy", { enabled: true });
    db.prepare("UPDATE works SET review_status='excluded' WHERE id=?").run(id);
    assert.equal(
      (await request(publicApp).post("/nichd-pub/api/ai").send(body)).status,
      404,
    );
    assert.equal(db.prepare("SELECT count(*) n FROM ai_usage").get().n, 0);
  } finally {
    db.close();
  }
});

test("research generation uses exact citations, caches validated outputs and charges failed source rechecks", async () => {
  const names = ["OPENAI_API_KEY", "AI_ENABLED", "OPENAI_MODEL"];
  const prior = Object.fromEntries(names.map((k) => [k, process.env[k]]));
  const originalFetch = globalThis.fetch;
  Object.assign(process.env, {
    OPENAI_API_KEY: "synthetic-test-key",
    AI_ENABLED: "true",
    OPENAI_MODEL: "gpt-6-astra",
  });
  const db = openDb(":memory:");
  let calls = 0,
    mutate = false;
  const id = paper(db, "generate");
  globalThis.fetch = async (_url, options) => {
    calls++;
    const payload = JSON.parse(options.body),
      context = JSON.parse(payload.input[1].content);
    assert.ok(!JSON.stringify(context).includes("synthetic-test-key"));
    if (mutate)
      db.prepare("UPDATE works SET review_status='excluded' WHERE id=?").run(
        id,
      );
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
            content: [
              {
                type: "output_text",
                annotations: [],
                text: JSON.stringify({
                  statements: [
                    {
                      text: "The study used microscopy.",
                      category: "methods",
                      span_ids: [context.passages[0].span_id],
                    },
                  ],
                  gaps: [],
                  insufficient_evidence: false,
                }),
              },
            ],
          },
        ],
        usage: { input_tokens: 100, output_tokens: 30, total_tokens: 130 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  try {
    const request = { task: "answer", question: "Which methods?", workId: id };
    const first = await generateResearch(db, request, { embed: noAI });
    assert.ok(first.citations[0].quote.includes("microscopy"));
    assert.equal(
      (await generateResearch(db, request, { embed: noAI })).cached,
      true,
    );
    assert.equal(calls, 1);
    mutate = true;
    await assert.rejects(
      () =>
        generateResearch(
          db,
          { ...request, question: "Which findings?" },
          { embed: noAI },
        ),
      /visible NICHD|selection changed/,
    );
    assert.equal(db.prepare("SELECT count(*) n FROM ai_results").get().n, 1);
    assert.equal(
      db
        .prepare("SELECT count(*) n FROM ai_usage WHERE status='complete'")
        .get().n,
      2,
    );
  } finally {
    globalThis.fetch = originalFetch;
    db.close();
    for (const key of names) {
      if (prior[key] === undefined) delete process.env[key];
      else process.env[key] = prior[key];
    }
  }
});

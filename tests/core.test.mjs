import test from "node:test";
import assert from "node:assert/strict";
import {
  openDb,
  upsertWork,
  indexPassages,
  normalizeDate,
} from "../server/db.mjs";
import { extractArticle } from "../server/archive.mjs";
import {
  validateCitations,
  keywordPassages,
  aiStatus,
  generate,
  semanticSearch,
} from "../server/ai.mjs";

const paper = {
  title: "A study of developmental biology",
  abstract:
    "The investigators examined placental cells using microscopy. The findings require replication.",
  doi: "10.1234/EXAMPLE",
  pmid: "123456",
  sourceId: "MED:123456",
  published: "2025-9-2",
  year: 2025,
  authors: [{ name: "Jane Scientist" }],
  topics: ["Placenta"],
};
test("Provider authentication errors are redacted and uncertain calls retain their budget reservation", async () => {
  const previous = {
      key: process.env.OPENAI_API_KEY,
      enabled: process.env.AI_ENABLED,
      model: process.env.OPENAI_MODEL,
    },
    originalFetch = globalThis.fetch;
  process.env.OPENAI_API_KEY = "test-key-not-a-real-secret";
  process.env.AI_ENABLED = "true";
  process.env.OPENAI_MODEL = "gpt-6-astra";
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return new Response(
      JSON.stringify({
        error: {
          message: "Incorrect API key: test-key-not-a-real-secret",
          type: "invalid_request_error",
          code: "invalid_api_key",
        },
      }),
      { status: 401, headers: { "content-type": "application/json" } },
    );
  };
  const db = openDb(":memory:");
  try {
    const r = upsertWork(db, paper, "test");
    await assert.rejects(
      generate(db, { task: "summary", workId: r.id }),
      (error) =>
        error.status === 503 &&
        !error.message.includes("test-key-not-a-real-secret"),
    );
    assert.equal(requests, 1);
    assert.ok(aiStatus(db).budget.estimatedSpentAndReservedUSD > 0);
  } finally {
    db.close();
    globalThis.fetch = originalFetch;
    for (const [key, value] of [
      ["OPENAI_API_KEY", previous.key],
      ["AI_ENABLED", previous.enabled],
      ["OPENAI_MODEL", previous.model],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
test("Cross-source DOI/PMID reconciliation preserves one work and earliest date", () => {
  const db = openDb(":memory:");
  try {
    const a = upsertWork(db, paper, "europepmc");
    const b = upsertWork(
      db,
      {
        ...paper,
        doi: "https://doi.org/10.1234/example",
        published: "2026-Jan-02",
        sourceId: "123456",
      },
      "pubmed",
    );
    assert.equal(a.id, b.id);
    assert.equal(b.created, false);
    assert.equal(db.prepare("SELECT count(*) n FROM works").get().n, 1);
    assert.equal(
      db.prepare("SELECT doi,published FROM works").get().published,
      "2025-09-02",
    );
    assert.equal(db.prepare("SELECT count(*) n FROM observations").get().n, 2);
    upsertWork(db, paper, "europepmc");
    assert.equal(db.prepare("SELECT count(*) n FROM observations").get().n, 2);
  } finally {
    db.close();
  }
});
test("Conflicting persistent IDs enter the exception queue without merging", () => {
  const db = openDb(":memory:");
  try {
    upsertWork(db, paper, "europepmc");
    upsertWork(
      db,
      { ...paper, doi: "10.1/other", pmid: "777", sourceId: "777" },
      "pubmed",
    );
    assert.equal(
      upsertWork(db, { ...paper, pmid: "777" }, "crossref").conflict,
      true,
    );
    assert.equal(db.prepare("SELECT count(*) n FROM works").get().n, 2);
    assert.equal(db.prepare("SELECT count(*) n FROM exceptions").get().n, 1);
  } finally {
    db.close();
  }
});
test("Future-date source errors are retained but quarantined", () => {
  const db = openDb(":memory:");
  try {
    const r = upsertWork(
      db,
      { ...paper, year: 2121, published: "2121-04-30" },
      "crossref",
    );
    assert.equal(
      db.prepare("SELECT review_status FROM works WHERE id=?").get(r.id)
        .review_status,
      "excluded",
    );
    assert.equal(db.prepare("SELECT count(*) n FROM observations").get().n, 1);
    assert.equal(keywordPassages(db, "placental").length, 0);
  } finally {
    db.close();
  }
});
test("Date normalization preserves partial dates and normalizes month names", () => {
  assert.equal(normalizeDate("2026-Sep-7"), "2026-09-07");
  assert.equal(normalizeDate("2026-9-2"), "2026-09-02");
  assert.equal(normalizeDate("2026"), "2026");
});
test("Updating source text invalidates embeddings and stale full-text search rows", () => {
  const db = openDb(":memory:");
  try {
    const r = upsertWork(db, paper, "pubmed");
    const p = db.prepare("SELECT * FROM passages LIMIT 1").get();
    db.prepare("INSERT INTO embeddings VALUES (?,?,?,?)").run(
      p.id,
      "test",
      "old",
      "[1,0]",
    );
    indexPassages(
      db,
      r.id,
      "Replacement source text about a different phenomenon.",
      "abstract",
    );
    assert.equal(db.prepare("SELECT count(*) n FROM embeddings").get().n, 0);
    assert.equal(keywordPassages(db, "placental").length, 0);
  } finally {
    db.close();
  }
});
test("Full-text archiving refuses missing or unrecognized reuse permission", () => {
  const content =
    "The investigators studied cells and reported scientific results. ".repeat(
      8,
    );
  assert.throws(
    () => extractArticle(`<article><body><p>${content}</p></body></article>`),
    /license/,
  );
  const r = extractArticle(
    `<article><front><article-meta><permissions><license xlink:href="https://creativecommons.org/licenses/by/4.0/"><license-p>CC BY</license-p></license></permissions></article-meta></front><body><sec><title>Results</title><p>${content}</p></sec></body></article>`,
  );
  assert.equal(r.license, "https://creativecommons.org/licenses/by/4.0/");
  assert.match(r.text, /Results/);
});
test("Generated citations must contain exact supporting source text", () => {
  const passages = [
    {
      id: "p1",
      text: "The investigators examined placental cells using microscopy.",
    },
  ];
  assert.throws(
    () =>
      validateCitations(
        {
          answer: "x",
          citations: [
            { passage_id: "p1", quote: "The investigators proved a cure." },
          ],
        },
        passages,
      ),
    /verification/,
  );
  assert.throws(
    () => validateCitations({ answer: "x", citations: [] }, passages),
    /no verified/,
  );
  assert.equal(
    validateCitations(
      {
        answer: "x",
        citations: [
          {
            passage_id: "p1",
            quote: "examined placental cells using microscopy",
          },
        ],
      },
      passages,
    ).answer,
    "x",
  );
});
test("Unconfigured AI makes no external call and semantic search reports absent index", async () => {
  const previous = process.env.AI_ENABLED;
  process.env.AI_ENABLED = "false";
  const db = openDb(":memory:");
  try {
    const r = upsertWork(db, paper, "pubmed");
    await assert.rejects(
      generate(db, { task: "summary", workId: r.id }),
      /not enabled/,
    );
    await assert.rejects(
      semanticSearch(db, "placenta"),
      /compatible index has not been built yet/,
    );
    const status = aiStatus(db);
    assert.equal(status.semanticReady, false);
    assert.equal(status.compatibleEmbeddingCount, 0);
    assert.equal(status.usedTokens, 0);
  } finally {
    db.close();
    if (previous === undefined) delete process.env.AI_ENABLED;
    else process.env.AI_ENABLED = previous;
  }
});

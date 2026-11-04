import test from "node:test";
import assert from "node:assert/strict";
import { openDb, upsertWork, indexPassages } from "../server/db.mjs";
import {
  selectPaperPassages,
  keywordPassages,
  evidenceCoverage,
} from "../server/retrieval.mjs";
import { prepareEvidence, generate } from "../server/ai.mjs";

function fixture(db, type = "article") {
  const { id } = upsertWork(
    db,
    {
      sourceId: "retrieval-fixture",
      title: "Synthetic retrieval test",
      type,
      abstract: "Synthetic abstract, not a scientific claim.",
      published: "2026-01-01",
    },
    "test",
  );
  const paragraphs = [
    "Introduction",
    ...Array.from(
      { length: 40 },
      (_, i) =>
        `Background paragraph ${i} describes the synthetic setting and does not contain study results or details of the experimental protocol.`,
    ),
    "2. Methods",
    "The synthetic investigation used microscopy to measure cells. The statistical analysis used a paired comparison with prespecified thresholds.",
    "The synthetic investigators used a CRISPR perturbation and single-cell sequencing. These details exist only for a software test, not real research.",
    "3. Results",
    "The synthetic test result was an increase in signal under the test condition. This illustrative result is not a clinical or biological assertion.",
    "4. Discussion",
    "This synthetic study has several limitations. There was no untreated comparison group and the small sample prevents strong causal conclusions.",
    "5. Conclusion",
    "The synthetic authors concluded that replication was necessary before drawing any conclusion. This sentence is a software fixture only.",
    "References",
    "A cited but unrelated article reports a spurious efficacy claim. This bibliography entry must not be treated as a result of the current study.",
  ];
  indexPassages(db, id, paragraphs.join("\n\n"), "fulltext");
  return id;
}

test("Per-paper selection includes late methods, results, limitations and conclusion, not just opening passages", () => {
  const db = openDb(":memory:");
  try {
    const id = fixture(db);
    const rows = keywordPassages(db, "", id, 18);
    assert.equal(rows.length, 18);
    const sections = new Set(rows.map((p) => p.section));
    for (const section of ["methods", "results", "discussion", "conclusion"])
      assert.ok(sections.has(section));
    assert.ok(rows.some((p) => p.text.includes("no untreated comparison")));
    assert.ok(rows.some((p) => p.position > 40));
    assert.ok(rows.every((p) => !p.headingOnly && p.section !== "backmatter"));
    assert.deepEqual(keywordPassages(db, "", id, 18), rows);
    const coverage = evidenceCoverage(db, rows);
    assert.equal(coverage.excerptsOnly, true);
    assert.ok(coverage.papers[0].availablePassages > rows.length);
    assert.ok(
      coverage.papers[0].selectedCharacters <
        coverage.papers[0].availableCharacters,
    );
    assert.deepEqual(coverage.papers[0].omittedSections, []);
  } finally {
    db.close();
  }
});

test("The selected paper's question changes retrieval and original quotation text is preserved", () => {
  const db = openDb(":memory:");
  try {
    const id = fixture(db);
    const rows = keywordPassages(
      db,
      "Which CRISPR perturbation was used?",
      id,
      2,
    );
    assert.ok(rows.some((p) => p.text.includes("CRISPR")));
    for (const p of rows)
      assert.equal(
        p.text,
        db.prepare("SELECT text FROM passages WHERE id=?").get(p.id).text,
      );
    const referenceRows = keywordPassages(
      db,
      "Which unrelated article is in the references?",
      id,
      4,
    );
    assert.ok(referenceRows.some((p) => p.section === "backmatter"));
    assert.ok(
      !keywordPassages(db, "spurious efficacy", null, 4).some(
        (p) => p.section === "backmatter",
      ),
    );
    db.prepare("UPDATE works SET review_status='excluded' WHERE id=?").run(id);
    assert.deepEqual(keywordPassages(db, "CRISPR", id), []);
    assert.deepEqual(keywordPassages(db, "CRISPR", null), []);
  } finally {
    db.close();
  }
});

test("Unstructured papers are sampled across their length and empty/bounded inputs are safe", () => {
  const rows = Array.from({ length: 60 }, (_, position) => ({
    id: `p${position}`,
    work_id: "test",
    source: "fulltext",
    position,
    text: `Unstructured paragraph ${position} contains enough synthetic prose to represent evidence for a deterministic software retrieval test.`,
  }));
  const selected = selectPaperPassages(rows, "", 6);
  assert.ok(selected.some((p) => p.position === 59));
  assert.ok(selected.some((p) => p.position > 20 && p.position < 40));
  assert.equal(selected.length, 6);
  assert.deepEqual(selectPaperPassages([], "", 18), []);
  assert.deepEqual(selectPaperPassages(rows, "", 0), []);
});

test("Abstract-only context is labelled honestly and paper metadata includes preprint status", () => {
  const db = openDb(":memory:");
  try {
    const { id } = upsertWork(
      db,
      {
        sourceId: "preprint",
        title: "Synthetic preprint",
        type: "preprint",
        abstract:
          "No supporting result is available in this synthetic abstract.",
      },
      "test",
    );
    const evidence = prepareEvidence(db, { task: "summary", workId: id });
    const input = JSON.parse(evidence.input);
    assert.equal(input.papers[0].type, "preprint");
    assert.ok(input.passages.every((p) => p.source === "abstract excerpt"));
    assert.equal(input.evidence_coverage.excerptsOnly, true);
    assert.deepEqual(input.evidence_coverage.papers[0].sections, ["abstract"]);
    assert.equal(
      prepareEvidence(db, {
        task: "summary",
        workId: id,
        question: "Ignored for summaries",
      }).sourceHash,
      evidence.sourceHash,
    );
  } finally {
    db.close();
  }
});

test("Structured output keeps coverage, accepts explicit abstention, and caches only validated results", async () => {
  const prior = {
    key: process.env.OPENAI_API_KEY,
    enabled: process.env.AI_ENABLED,
    model: process.env.OPENAI_MODEL,
  };
  const originalFetch = globalThis.fetch;
  Object.assign(process.env, {
    OPENAI_API_KEY: "synthetic-test-key",
    AI_ENABLED: "true",
    OPENAI_MODEL: "gpt-6-astra",
  });
  const db = openDb(":memory:");
  let calls = 0;
  globalThis.fetch = async (_url, options) => {
    calls++;
    const payload = JSON.parse(options.body);
    const evidence = JSON.parse(payload.input[1].content);
    assert.equal(evidence.evidence_coverage.excerptsOnly, true);
    assert.ok(
      evidence.passages.some((p) => p.inferred_section === "discussion"),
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
                text: JSON.stringify({
                  answer: "The evidence does not report the requested fact.",
                  insufficient_evidence: true,
                  citations: [],
                }),
                annotations: [],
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
    const id = fixture(db);
    const request = {
      task: "answer",
      workId: id,
      question: "What is the laboratory cafeteria opening time?",
    };
    const output = await generate(db, request);
    assert.equal(output.insufficient_evidence, true);
    assert.equal(output.sourceScope, "full-text excerpts");
    assert.equal(output.coverage.selectionMethod, "section-query-v2");
    assert.equal(output.promptVersion, "evidence-v2");
    assert.equal((await generate(db, request)).cached, true);
    assert.equal(calls, 1);
  } finally {
    db.close();
    globalThis.fetch = originalFetch;
    for (const [key, value] of [
      ["OPENAI_API_KEY", prior.key],
      ["AI_ENABLED", prior.enabled],
      ["OPENAI_MODEL", prior.model],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

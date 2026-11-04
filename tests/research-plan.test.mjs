import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { openDb, upsertWork } from "../server/db.mjs";
import { createApp } from "../server/app.mjs";
import {
  buildResearchPlan,
  validateInterpretation,
  sourceSpan,
} from "../server/research-plan.mjs";
import {
  searchWithPlan,
  resolveResearchPlan,
  researchPlanScope,
} from "../server/research-planner.mjs";
import {
  nextAbstractDocuments,
  upsertAbstractEmbedding,
} from "../server/semantic-index.mjs";

const names = [
  "Riley K Dawson",
  "Riley Dawson",
  "Harper L Larkin",
  "Harper Larkin",
  "Other Author",
];
const noAI = () => {
  throw new Error("Unexpected model call");
};
const input = (query, extra = {}) => ({
  version: "research-plan-v2",
  query,
  ...extra,
});
function fixture(t) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const add = (id, authors, year = 2020) =>
    upsertWork(
      db,
      {
        sourceId: id,
        title: `${id} yeast evidence`,
        abstract:
          "Yeast studies report a negative association. Human studies were not performed.",
        authors: authors.map((name) => ({ name })),
        year,
        published: `${year}-01-01`,
      },
      "test",
    ).id;
  const joint = add("joint", ["Riley K Dawson", "Harper L Larkin"]);
  const dawson = add("dawson", ["Riley Dawson"], 2025);
  const larkin = add("larkin", ["Harper Larkin"], 2023);
  add("other", ["Other Author"]);
  return { db, joint, dawson, larkin };
}
test("author relations, topic OR, exclusions, surnames and explicit controls retain their meaning", () => {
  assert.equal(
    buildResearchPlan("Riley Dawson or Harper Larkin", names).authorMode,
    "any",
  );
  const topic = buildResearchPlan(
    "Riley Dawson and Harper Larkin on yeast or fly",
    names,
  );
  assert.equal(topic.authorMode, "all");
  assert.equal(topic.topic, "yeast or fly");
  assert.equal(
    buildResearchPlan(
      "Which papers did Riley Dawson and Harper Larkin publish together?",
      names,
    ).topic,
    "",
  );
  const exclusion = buildResearchPlan("Riley Dawson but not Harper Larkin", names);
  assert.equal(exclusion.authors.length, 1);
  assert.equal(exclusion.excludedAuthors[0].name, "Harper Larkin");
  assert.equal(
    buildResearchPlan("papers by Dawson and Larkin", names).clarification.kind,
    "author",
  );
  assert.equal(
    buildResearchPlan("Dawson", names, { edits: { authors: ["Riley Dawson"] } })
      .topic,
    "",
  );
  assert.equal(
    buildResearchPlan("Riley Dawson Harper Larkin", names).clarification.kind,
    "author-relation",
  );
  const p = buildResearchPlan(
    "Riley Dawson or Harper Larkin; prefer their joint papers",
    names,
  );
  assert.equal(p.preferJoint, true);
});

test("changed names invalidate saved plans and exclusions do not combine authors across versions", async (t) => {
  const { db, joint, dawson, larkin } = fixture(t);
  db.prepare("UPDATE works SET review_status='excluded' WHERE id=?").run(joint);
  db.prepare("INSERT OR REPLACE INTO paper_families VALUES (?,?,?,?)").run(
    larkin,
    "family-test",
    dawson,
    "fixture",
  );
  const both = await searchWithPlan(db, input("Riley Dawson and Harper Larkin"), {
    embed: noAI,
  });
  assert.equal(both.total, 0);
  const any = await searchWithPlan(db, input("Riley Dawson or Harper Larkin"), {
    embed: noAI,
  });
  assert.equal(any.total, 1);
  const except = await searchWithPlan(
    db,
    input("Riley Dawson but not Harper Larkin"),
    { embed: noAI },
  );
  assert.equal(except.total, 0);
  db.prepare("UPDATE works SET authors='[]' WHERE id=?").run(larkin);
  assert.throws(() => resolveResearchPlan(db, any.planRef), /names changed/);
});
test("recency and conflicting dates require visible choices; follow-up retains accepted authors", () => {
  assert.equal(
    buildResearchPlan("recent Riley Dawson papers", names).clarification.kind,
    "recency",
  );
  const recent = buildResearchPlan("recent Riley Dawson papers", names, {
    year: 2026,
    edits: { recency: "five-years" },
  });
  assert.equal(recent.yearFrom, 2022);
  assert.equal(recent.yearTo, 2026);
  assert.equal(recent.topic, "");
  const conflict = buildResearchPlan("Riley Dawson since 2020", names, {
    filters: { year: "2010" },
  });
  assert.equal(conflict.clarification.kind, "year-conflict");
  assert.equal(
    buildResearchPlan("Riley Dawson since 2020", names, {
      filters: { year: "2010" },
      edits: { yearSource: "query" },
    }).filters.year,
    undefined,
  );
  const previous = buildResearchPlan("Riley Dawson or Harper Larkin", names);
  const follow = buildResearchPlan("since 2023", names, { previous });
  assert.equal(follow.authors.length, 2);
  assert.equal(follow.authorMode, "any");
  assert.equal(follow.yearFrom, 2023);
});
test("model proposals cannot invent names, lose scientific terms, change spans or silently apply scientific requirements", () => {
  const query = "Which papers by Riley Dawson report negative yeast findings?",
    base = buildResearchPlan(query, names);
  const raw = {
    authors: [{ ...sourceSpan(query, "Riley Dawson"), action: "include" }],
    authorMode: "all",
    topicSpans: [sourceSpan(query, "report negative yeast findings")],
    unsupported: [],
    references: [],
    clarification: null,
    task: "question",
  };
  assert.equal(
    validateInterpretation(raw, base, names).interpretation,
    "assisted",
  );
  assert.throws(
    () =>
      validateInterpretation(
        {
          ...raw,
          topicSpans: [
            sourceSpan(query, "yeast findings"),
            sourceSpan(query, "report negative"),
          ],
        },
        base,
        names,
      ),
    /reordered/,
  );
  assert.throws(
    () => validateInterpretation({ ...raw, authors: [] }, base, names),
    /author condition/,
  );
  assert.throws(
    () =>
      validateInterpretation(
        { ...raw, topicSpans: [sourceSpan(query, "yeast findings")] },
        base,
        names,
      ),
    /omitted/,
  );
  assert.throws(
    () =>
      validateInterpretation(
        { ...raw, topicSpans: [{ text: "invented", start: 0, end: 8 }] },
        base,
        names,
      ),
    /original wording/,
  );
  const strict = buildResearchPlan("human studies only on diabetes", names);
  assert.throws(
    () =>
      validateInterpretation(
        {
          ...raw,
          authors: [],
          topicSpans: [sourceSpan(strict.query, strict.query)],
        },
        strict,
        names,
      ),
    /scientific requirement/,
  );
});
test("within-question references preserve biological subjects without inventing context", () => {
  const query = "how do we change zebrafish color by adjusting their genes?";
  const base = buildResearchPlan(query, names);
  const raw = {
    authors: [],
    authorMode: "all",
    topicSpans: [
      sourceSpan(query, "change zebrafish color by adjusting their genes"),
    ],
    references: [
      {
        reference: sourceSpan(query, "their"),
        antecedent: sourceSpan(query, "zebrafish"),
      },
    ],
    unsupported: [],
    clarification: null,
    task: "search",
  };
  const accepted = validateInterpretation(raw, base, names);
  assert.equal(
    accepted.topic,
    "change zebrafish color by adjusting their genes",
  );
  assert.equal(accepted.clarification, null);
  assert.deepEqual(accepted.authors, []);
  assert.equal(accepted.provenance.at(-1).antecedent.text, "zebrafish");
  assert.throws(
    () => validateInterpretation({ ...raw, references: [] }, base, names),
    /referred to/,
  );
  for (const antecedent of [
    sourceSpan(query, "genes"),
    sourceSpan(query, "how do we"),
  ])
    assert.throws(
      () =>
        validateInterpretation(
          { ...raw, references: [{ ...raw.references[0], antecedent }] },
          base,
          names,
        ),
      /earlier subject/,
    );
  assert.throws(
    () =>
      validateInterpretation(
        {
          ...raw,
          references: [
            {
              ...raw.references[0],
              antecedent: { start: 17, end: 26, text: "invented" },
            },
          ],
        },
        base,
        names,
      ),
    /original wording/,
  );
  assert.throws(
    () =>
      validateInterpretation(
        {
          ...raw,
          topicSpans: [sourceSpan(query, "color by adjusting their genes")],
        },
        base,
        names,
      ),
    /omitted/,
  );
  for (const vague of [
    "What did they find?",
    "Compare those papers",
    "their genes",
  ]) {
    const plan = buildResearchPlan(vague, names);
    const proposed = {
      ...raw,
      topicSpans: [sourceSpan(vague, vague)],
      references: [],
    };
    assert.throws(
      () => validateInterpretation(proposed, plan, names),
      /referred to/,
    );
    assert.ok(
      validateInterpretation(
        { ...proposed, clarification: "Which subjects or papers do you mean?" },
        plan,
        names,
      ).clarification,
    );
  }
});

test("zebrafish question reaches retrieval with one validated interpretation and unchanged topic constraints", async (t) => {
  const { db, joint } = fixture(t);
  const vector = Array(3072).fill(0);
  vector[0] = 1;
  for (const doc of nextAbstractDocuments(db, 128))
    upsertAbstractEmbedding(db, doc, vector);
  const query = "how do we change zebrafish color by adjusting their genes?";
  let calls = 0,
    embeddings = 0;
  const result = await searchWithPlan(
    db,
    input(query, { filters: { ids: [joint] } }),
    {
      interpretationEnabled: true,
      interpret: async () => {
        calls++;
        return {
          authors: [],
          authorMode: "all",
          topicSpans: [
            sourceSpan(
              query,
              "change zebrafish color by adjusting their genes",
            ),
          ],
          references: [
            {
              reference: sourceSpan(query, "their"),
              antecedent: sourceSpan(query, "zebrafish"),
            },
          ],
          unsupported: [],
          clarification: null,
          task: "search",
        };
      },
      embed: async (_db, topic) => {
        embeddings++;
        assert.equal(topic, "change zebrafish color by adjusting their genes");
        return vector;
      },
    },
  );
  assert.equal(result.status, "ready");
  assert.equal(calls, 1);
  assert.equal(embeddings, 1);
  assert.deepEqual(
    result.items.map((i) => i.workId),
    [joint],
  );
  assert.deepEqual(result.plan.filters.ids, [joint]);
});

test("v2 metadata and exact-word searches make no model calls and explain empty scopes without broadening", async (t) => {
  const { db, joint, dawson } = fixture(t),
    options = { embed: noAI, interpret: noAI, canUseAI: false };
  const both = await searchWithPlan(
    db,
    input("Riley Dawson and Harper Larkin"),
    options,
  );
  assert.deepEqual(
    both.items.map((i) => i.workId),
    [joint],
  );
  assert.equal(both.status, "ready");
  const either = await searchWithPlan(
    db,
    input("Riley Dawson or Harper Larkin", { edits: { preferJoint: true } }),
    options,
  );
  assert.equal(either.total, 3);
  assert.equal(either.items[0].workId, joint);
  const excluded = await searchWithPlan(
    db,
    input("Riley Dawson but not Harper Larkin"),
    options,
  );
  assert.deepEqual(
    excluded.items.map((i) => i.workId),
    [dawson],
  );
  const literal = await searchWithPlan(
    db,
    input("negative association", { mode: "literal" }),
    options,
  );
  assert.equal(literal.total, 4);
  assert.match(literal.items[0].matchReason.text, /^Yeast/);
  const zero = await searchWithPlan(
    db,
    input("Riley Dawson and Harper Larkin since 2024"),
    options,
  );
  assert.equal(zero.total, 0);
  assert.equal(
    zero.diagnostics.find((d) => d.label === "Either author").count,
    1,
  );
  assert.equal(
    zero.diagnostics.find((d) => d.label === "All publication years").count,
    1,
  );
  assert.deepEqual(both.receipt.pagePaperIds, [joint]);
  assert.equal(both.receipt.acceptedPlan.authorMode, "all");
  db.prepare(
    "UPDATE works SET abstract=abstract || ' Updated source.' WHERE id=?",
  ).run(joint);
  const refreshed = await searchWithPlan(
    db,
    input("Riley Dawson and Harper Larkin", { planRef: both.planRef }),
    options,
  );
  assert.notEqual(
    refreshed.receipt.sourceRevision.pageSources,
    both.receipt.sourceRevision.pageSources,
  );
});
test("plan references bind scope, expire, and retain accepted author logic for Ask", async (t) => {
  const { db } = fixture(t),
    req = input("Riley Dawson or Harper Larkin"),
    opts = { embed: noAI, now: 1000 };
  const first = await searchWithPlan(db, req, opts);
  assert.equal(
    (
      await searchWithPlan(
        db,
        { ...req, planRef: first.planRef, offset: 1 },
        opts,
      )
    ).total,
    3,
  );
  assert.equal(
    (await researchPlanScope(db, first.planRef, opts)).ids.length,
    3,
  );
  await assert.rejects(
    searchWithPlan(
      db,
      { ...req, query: "Other Author", planRef: first.planRef },
      opts,
    ),
    /scope changed/,
  );
  assert.throws(
    () =>
      resolveResearchPlan(db, first.planRef, {
        now: 1001,
        accessScope: "curator",
      }),
    /expired/,
  );
  assert.throws(
    () => resolveResearchPlan(db, first.planRef, { now: 1801001 }),
    /expired/,
  );
});
test("assisted interpretation coalesces requests, validates output, and fails explicitly when disabled", async (t) => {
  const { db } = fixture(t),
    query = "human studies only on diabetes";
  let calls = 0;
  const interpret = async () => {
    calls++;
    return {
      authors: [],
      authorMode: "all",
      topicSpans: [sourceSpan(query, query)],
      unsupported: [sourceSpan(query, "human studies only")],
      references: [],
      clarification: "Human-only evidence requires reading and review.",
      task: "search",
    };
  };
  const options = { interpret, interpretationEnabled: true, embed: noAI };
  const results = await Promise.all([
    searchWithPlan(db, input(query), options),
    searchWithPlan(db, input(query), options),
  ]);
  assert.equal(calls, 1);
  assert.ok(results.every((r) => r.status === "clarification"));
  const disabled = await searchWithPlan(db, input(query), {
    interpret: noAI,
    interpretationEnabled: false,
  });
  assert.equal(disabled.status, "unavailable");
  assert.match(disabled.message, /Search details/);
  const failed = await searchWithPlan(
    db,
    input("human studies only on yeast"),
    { ...options, interpret: async () => ({}) },
  );
  assert.equal(failed.status, "unavailable");
});
test("public v2 API preserves author logic and rejects forged fields and cross-origin requests", async (t) => {
  const { db } = fixture(t);
  const app = createApp(db, {
    publicRead: true,
    publicAI: false,
    curatorToken: "test-secret",
    searchEmbedding: noAI,
  });
  const result = await request(app)
    .post("/nichd-pub/api/search")
    .send(input("Riley Dawson or Harper Larkin"))
    .expect(200);
  assert.equal(result.body.total, 3);
  assert.ok(result.body.items[0].matchReason);
  await request(app)
    .post("/nichd-pub/api/search")
    .send(input("Riley Dawson", { sql: "anything" }))
    .expect(400);
  await request(app)
    .post("/nichd-pub/api/search")
    .set("Origin", "https://other.invalid")
    .send(input("Riley Dawson"))
    .expect(403);
  await request(app).get("/nichd-pub/api/people").expect(403);
});

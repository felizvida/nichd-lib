import test from "node:test";
import assert from "node:assert/strict";
import { openDb, upsertWork } from "../server/db.mjs";
import { authorFingerprint, indexAuthors } from "../server/knowledge.mjs";
import { processMetadataChanges } from "../server/metadata-projector.mjs";
import {
  buildResearchPlan,
  validateInterpretation,
  sourceSpan,
} from "../server/research-plan.mjs";
import {
  searchWithPlan,
  researchPlanScope,
} from "../server/research-planner.mjs";

const noAI = () => {
  throw Error("Unexpected paid/model request");
};
const request = (query, extra = {}) => ({
  version: "research-plan-v2",
  query,
  ...extra,
});
const options = { canUseAI: false, embed: noAI, interpret: noAI };
function fixture(t) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  for (const [id, group, status] of [
    ["DER Author", "der", "current"],
    ["DEA Author", "dea", "current"],
    ["PI Author", "pi", "current"],
    ["Trainee Author", "trainee", "current"],
    ["Former Author", "pi", "alumni"],
  ]) {
    db.prepare(
      "INSERT INTO people(id,name,status,is_dir,source_date) VALUES (?,?,?,?,?)",
    ).run(
      id,
      id,
      status,
      Number(group === "pi" || group === "trainee"),
      "2026-10-01",
    );
    db.prepare("INSERT INTO aliases VALUES (?,?,?,'fixture')").run(
      id,
      id,
      id.toLowerCase(),
    );
    db.prepare(
      "INSERT INTO person_research_role_groups VALUES (?,?,?,'2026-10-01','Synthetic evidence')",
    ).run(id, group, "fixture");
  }
  const add = (id, names, year = 2025, verified = true) => {
    const authors = names.map((name) => ({ name }));
    const w = upsertWork(
      db,
      {
        sourceId: id,
        title: `${id} evidence`,
        authors,
        year,
        published: `${year}-01-01`,
      },
      "fixture",
    );
    if (verified)
      for (const [position, author] of authors.entries()) {
        db.prepare(
          "INSERT INTO identity_reviews(work_id,position,person_id,decision,basis) VALUES (?,?,?,'verified','Synthetic reviewed source')",
        ).run(w.id, position, author.name);
        db.prepare("INSERT INTO identity_review_bindings VALUES (?,?,?)").run(
          w.id,
          position,
          authorFingerprint(author),
        );
      }
    indexAuthors(db, w.id, authors);
    return w.id;
  };
  return { db, add };
}

test("natural author metadata is general, composable and separated from scientific topic words", () => {
  for (const [query, groups] of [
    ["find all DER papers", ["der"]],
    ["papers from Division of Extramural Research", ["der"]],
    ["find all DIR papers", ["dir"]],
    ["DEA publications", ["dea"]],
    ["NCMRR papers", ["ncmrr"]],
    ["papers by staff scientists", ["staff_scientist"]],
    ["PI papers", ["pi"]],
    ["trainee papers", ["trainee"]],
    ["DIR alumni papers", ["dir_alumni"]],
    ["contractor papers", ["contractor"]],
    ["papers by administrative staff", ["administrative_staff"]],
  ]) {
    const p = buildResearchPlan(query, []);
    assert.deepEqual(p.authorGroups, groups, query);
    assert.equal(p.topic, "", query);
    assert.equal(p.clarification, null, query);
    assert.deepEqual(p.routingReasons, [], query);
  }
  const both = buildResearchPlan("DIR and DER papers since 2020", []);
  assert.equal(both.authorGroupMode, "all");
  assert.equal(both.yearFrom, 2020);
  assert.equal(both.topic, "");
  assert.equal(
    buildResearchPlan("DIR or DER papers", []).authorGroupMode,
    "any",
  );
  assert.deepEqual(
    buildResearchPlan("papers from NCMRR and DER", []).authorGroups,
    ["ncmrr", "der"],
  );
  assert.deepEqual(
    buildResearchPlan("papers from DEA or DIR", []).authorGroups,
    ["dea", "dir"],
  );
  assert.deepEqual(
    buildResearchPlan("papers about NCMRR and DER", []).authorGroups,
    [],
  );
  assert.equal(
    buildResearchPlan("division:unknown papers", []).clarification.kind,
    "author-group",
  );
  const excluded = buildResearchPlan("DER papers without trainees", []);
  assert.deepEqual(excluded.excludedAuthorGroups, ["trainee"]);
  assert.equal(excluded.topic, "");
  assert.deepEqual(
    buildResearchPlan("papers without DIR or DER authors", [])
      .excludedAuthorGroups,
    ["dir", "der"],
  );
  assert.deepEqual(
    buildResearchPlan("non-DER papers", []).excludedAuthorGroups,
    ["der"],
  );
  assert.deepEqual(
    buildResearchPlan("DER papers except trainees", []).excludedAuthorGroups,
    ["trainee"],
  );
  assert.equal(
    buildResearchPlan("DER papers on diabetes", []).topic,
    "diabetes",
  );
  assert.equal(
    buildResearchPlan("papers on PI signaling", []).topic,
    "PI signaling",
  );
  assert.equal(
    buildResearchPlan("papers about trainee burnout", []).authorGroups.length,
    0,
  );
  const surname = buildResearchPlan("papers by Pi", ["Adam Pi"]);
  assert.deepEqual(surname.authorGroups, []);
  assert.equal(surname.clarification.kind, "author");
  for (const q of [
    "papers from the Division of Extramural Research",
    "papers with at least one DER author",
  ]) {
    const p = buildResearchPlan(q, []);
    assert.deepEqual(p.authorGroups, ["der"]);
    assert.deepEqual(p.authors, []);
    assert.equal(p.topic, "");
  }
  assert.deepEqual(
    buildResearchPlan("papers without any DER authors", [])
      .excludedAuthorGroups,
    ["der"],
  );
  assert.equal(
    buildResearchPlan("DER funded papers", []).clarification.kind,
    "author-group",
  );
  assert.equal(
    buildResearchPlan("DER papers at publication", []).clarification.kind,
    "author-group",
  );
  assert.equal(
    buildResearchPlan("DER papers", [], { mode: "literal" }).literal,
    "DER papers",
  );
});

test("all matching papers paginate beyond semantic limits, with no model call, and scope keeps group conditions", async (t) => {
  const { db, add } = fixture(t);
  for (let i = 0; i < 125; i++) add(`der-${i}`, ["DER Author"]);
  const joint = add("joint", ["DER Author", "DEA Author", "Trainee Author"]);
  add("dea", ["DEA Author"]);
  add("pi", ["PI Author"]);
  add("name-only", ["DER Author"], 2025, false);
  const first = await searchWithPlan(
    db,
    request("find all DER papers"),
    options,
  );
  assert.equal(first.status, "ready");
  assert.equal(first.mode, "metadata");
  assert.equal(first.total, 126);
  assert.equal(first.capped, false);
  assert.equal(first.items.length, 30);
  assert.match(first.items[0].matchReason.text, /Verified author groups/);
  const all = new Set();
  for (let offset = 0; offset < first.total; offset += 30) {
    const page = await searchWithPlan(
      db,
      request("find all DER papers", { planRef: first.planRef, offset }),
      options,
    );
    for (const item of page.items) {
      assert.ok(!all.has(item.workId));
      all.add(item.workId);
    }
  }
  assert.equal(all.size, 126);
  assert.equal(
    (await researchPlanScope(db, first.planRef, options)).ids.length,
    126,
  );
  assert.deepEqual(first.receipt.acceptedPlan.authorGroups, ["der"]);
  assert.equal(
    (await searchWithPlan(db, request("DER and DEA papers"), options)).items[0]
      .workId,
    joint,
  );
  assert.equal(
    (await searchWithPlan(db, request("DER and DEA papers"), options)).total,
    1,
  );
  assert.equal(
    (await searchWithPlan(db, request("DER or DEA papers"), options)).total,
    127,
  );
  assert.equal(
    (await searchWithPlan(db, request("DER papers without trainees"), options))
      .total,
    125,
  );
  const followup = await searchWithPlan(
    db,
    request("since 2025", { previousPlanRef: first.planRef }),
    options,
  );
  assert.equal(followup.total, 126);
  assert.deepEqual(followup.receipt.acceptedPlan.authorGroups, ["der"]);
  const raw = JSON.stringify(first);
  assert.ok(
    !raw.includes("personId") && !raw.includes("Synthetic reviewed source"),
  );
});

test("live evidence rejects stale author/role indexes, removes excluded/old versions and tracks source corrections", async (t) => {
  const { db, add } = fixture(t);
  const der = add("der", ["DER Author"]),
    pi = add("pi", ["PI Author"]);
  db.prepare("UPDATE authorships SET role='der' WHERE work_id=?").run(pi);
  const pending = await searchWithPlan(db, request("DER papers"), options);
  assert.equal(pending.status, "unavailable");
  processMetadataChanges(db, { limit: 100000 });
  assert.deepEqual(
    (await searchWithPlan(db, request("DER papers"), options)).items.map(
      (w) => w.workId,
    ),
    [der],
  );
  db.prepare(
    "UPDATE person_research_role_groups SET group_key='dea' WHERE person_id='DER Author'",
  ).run();
  processMetadataChanges(db, { limit: 100000 });
  assert.equal(
    (await searchWithPlan(db, request("DER papers"), options)).total,
    0,
  );
  assert.equal(
    (await searchWithPlan(db, request("DEA papers"), options)).total,
    1,
  );
  db.prepare("UPDATE works SET authors=? WHERE id=?").run(
    JSON.stringify([{ name: "Changed Author" }]),
    der,
  );
  processMetadataChanges(db, { limit: 100000 });
  assert.equal(
    (await searchWithPlan(db, request("DEA papers"), options)).total,
    0,
  );
  const hidden = add("hidden", ["DEA Author"]);
  db.prepare("UPDATE works SET review_status='excluded' WHERE id=?").run(
    hidden,
  );
  processMetadataChanges(db, { limit: 100000 });
  assert.equal(
    (await searchWithPlan(db, request("DEA papers"), options)).total,
    0,
  );
  const old = add("preprint", ["DEA Author"]);
  db.prepare(
    "INSERT OR REPLACE INTO paper_families VALUES (?, 'versions', ?, 'fixture')",
  ).run(old, pi);
  processMetadataChanges(db, { limit: 100000 });
  assert.equal(
    (await searchWithPlan(db, request("DEA papers"), options)).total,
    0,
  );
});

test("permanent DIR alumni is independent of current role; inactive roles are historical", async (t) => {
  const { db, add } = fixture(t);
  add("former", ["Former Author"]);
  add("der", ["DER Author"]);
  db.exec(
    "INSERT INTO person_dir_alumni VALUES ('DER Author','fixture','2026-10-01','Synthetic transfer')",
  );
  processMetadataChanges(db, { limit: 100000 });
  assert.equal(
    (await searchWithPlan(db, request("DER papers"), options)).total,
    1,
  );
  assert.equal(
    (await searchWithPlan(db, request("DIR alumni papers"), options)).total,
    2,
  );
  assert.equal(
    (await searchWithPlan(db, request("alumni papers"), options)).total,
    2,
  );
  assert.equal(
    (await searchWithPlan(db, request("PI papers"), options)).total,
    1,
  );
  add("different-witnesses", ["PI Author", "Former Author"]);
  const activeAlum = await searchWithPlan(
    db,
    request("active DIR alumni papers"),
    options,
  );
  assert.equal(activeAlum.total, 1);
  assert.equal(activeAlum.plan.authorDirectoryStatus, "current");
  assert.equal(
    (await searchWithPlan(db, request("papers by inactive authors"), options))
      .total,
    2,
  );
  db.prepare("UPDATE people SET status='alumni' WHERE id='DER Author'").run();
  processMetadataChanges(db, { limit: 100000 });
  const historical = await searchWithPlan(
    db,
    request("inactive DER author papers"),
    options,
  );
  assert.equal(historical.total, 1);
  assert.match(
    historical.items[0].matchReason.text,
    /inactive; historical classification/,
  );
});

test("narrow appointments and mixed group logic require explicit choices; funding cannot bypass clarification", async (t) => {
  const { db, add } = fixture(t);
  add("trainee", ["Trainee Author"]);
  const narrow = await searchWithPlan(
    db,
    request("papers by postdocs"),
    options,
  );
  assert.equal(narrow.status, "clarification");
  assert.equal(
    narrow.plan.clarification.options[0].label,
    "Use the Trainee group",
  );
  const chosen = await searchWithPlan(
    db,
    request("papers by postdocs", {
      edits: narrow.plan.clarification.options[0].edits,
    }),
    options,
  );
  assert.equal(chosen.total, 1);
  const mixed = await searchWithPlan(
    db,
    request("DIR and DER or DEA papers"),
    options,
  );
  assert.equal(mixed.status, "clarification");
  const funded = await searchWithPlan(
    db,
    request("DER funded papers", {
      edits: { authorGroupMode: "any", topic: "" },
    }),
    options,
  );
  assert.equal(funded.status, "clarification");
});

test("combined topics retain group predicates and cannot turn metadata into semantic wording", async (t) => {
  const query = "Which DER papers report diabetes outcomes?",
    base = buildResearchPlan(query, []);
  const raw = {
    authors: [],
    authorMode: "all",
    topicSpans: [sourceSpan(query, "report diabetes outcomes")],
    unsupported: [],
    references: [],
    clarification: null,
    task: "search",
  };
  assert.deepEqual(validateInterpretation(raw, base, []).authorGroups, ["der"]);
  assert.throws(
    () =>
      validateInterpretation(
        { ...raw, topicSpans: [sourceSpan(query, "DER"), ...raw.topicSpans] },
        base,
        [],
      ),
    /author-group filter into the topic/,
  );
  const { db, add } = fixture(t);
  add("der", ["DER Author"]);
  const result = await searchWithPlan(
    db,
    request("DER papers on diabetes"),
    options,
  );
  assert.equal(result.status, "unavailable");
  assert.deepEqual(result.plan.authorGroups, ["der"]);
  assert.equal(result.plan.topic, "diabetes");
});

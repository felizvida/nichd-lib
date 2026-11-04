import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { openDb, upsertWork, setSetting } from "../server/db.mjs";
import { createApp } from "../server/app.mjs";
import {
  interpretResearchQuery,
  publicationNames,
  researchSearch,
} from "../server/research-search.mjs";
import {
  nextAbstractDocuments,
  upsertAbstractEmbedding,
} from "../server/semantic-index.mjs";

const names = [
  "Cuilin Zhang",
  "Aixia Zhang",
  "Zhen Chen",
  "V Gomez-Lobo",
  "José García",
];
const vector = (dimension = 0) => {
  const v = Array(3072).fill(0);
  v[dimension] = 1;
  return v;
};
function paper(db, id, overrides = {}) {
  return upsertWork(
    db,
    {
      sourceId: id,
      title: `${id}: maternal nutrition`,
      abstract: "Gestational diabetes and maternal nutrition.",
      year: 2020,
      published: "2020-01-01",
      authors: [{ name: "Cuilin Zhang" }],
      ...overrides,
    },
    "test",
  ).id;
}
const noAI = () => {
  throw new Error("This search must not call an embedding provider.");
};

test("cached publication names follow both local and external source edits", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "nichd-search-cache-"));
  const previous = process.env.SQLITE_TMPDIR;
  process.env.SQLITE_TMPDIR = path.join(root, "scratch");
  const db = openDb(path.join(root, "search.sqlite"));
  let other;
  try {
    const id = paper(db, "cache-source");
    assert.equal(
      (await researchSearch(db, { query: "Cuilin Zhang" }, { embed: noAI }))
        .total,
      1,
    );
    paper(db, "new-local-name", {
      authors: [{ name: "Local Printed Author" }],
    });
    assert.equal(
      (
        await researchSearch(
          db,
          { query: "Local Printed Author" },
          { embed: noAI },
        )
      ).total,
      1,
    );
    other = openDb(path.join(root, "search.sqlite"));
    other
      .prepare("UPDATE works SET authors=? WHERE id=?")
      .run(JSON.stringify([{ name: "New Printed Author" }]), id);
    assert.equal(
      (
        await researchSearch(
          db,
          { query: "New Printed Author" },
          { embed: noAI },
        )
      ).total,
      1,
    );
    assert.equal(
      (
        await researchSearch(
          db,
          { query: 'author:"Cuilin Zhang"' },
          { embed: noAI },
        )
      ).total,
      0,
    );
    other
      .prepare("UPDATE works SET review_status='excluded' WHERE id=?")
      .run(id);
    assert.ok(!publicationNames(db).includes("New Printed Author"));
  } finally {
    other?.close();
    db.close();
    if (previous === undefined) delete process.env.SQLITE_TMPDIR;
    else process.env.SQLITE_TMPDIR = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test("research query separates source names, research topics and publication dates without rewriting scientific terms", () => {
  for (const query of [
    "Cuilin Zhang",
    "Zhang, Cuilin",
    'author:"Cuilin Zhang"',
    "Cuilin Zhang's papers",
  ]) {
    const p = interpretResearchQuery(query, names);
    assert.deepEqual(p.authors[0].keys, ["cuilin zhang"]);
    assert.equal(p.topic, "");
  }
  const combined = interpretResearchQuery(
    "Find papers by Cuilin Zhang on gestational diabetes between 2010 and 2020",
    names,
  );
  assert.equal(combined.topic, "gestational diabetes");
  assert.equal(combined.yearFrom, 2010);
  assert.equal(combined.yearTo, 2020);
  assert.equal(
    interpretResearchQuery("Cuilin Zhang on diabetes since 2015", names)
      .yearFrom,
    2015,
  );
  assert.equal(
    interpretResearchQuery("papers after 2015", names).yearFrom,
    2016,
  );
  assert.equal(
    interpretResearchQuery("papers before 2015", names).yearTo,
    2014,
  );
  assert.equal(
    interpretResearchQuery("José García on p53 and CD4+ cells", names).topic,
    "p53 and CD4+ cells",
  );
  assert.equal(
    interpretResearchQuery("insulin signaling mediated by Akt", names).authors
      .length,
    0,
  );
  assert.equal(
    interpretResearchQuery("children born in 2007", names).yearFrom,
    null,
  );
  assert.equal(
    interpretResearchQuery("trials without placebo", names).topic,
    "trials without placebo",
  );
  assert.throws(
    () => interpretResearchQuery("papers year:2020-2010", names),
    /conflict/,
  );
  assert.throws(
    () => interpretResearchQuery("papers around 2007", names),
    /precise/,
  );
  assert.throws(
    () => interpretResearchQuery("Cuilin Zhang or Zhen Chen", names),
    /coauthored/,
  );
  assert.deepEqual(
    interpretResearchQuery("Zhang", names).clarification.choices,
    ["Aixia Zhang", "Cuilin Zhang"],
  );
  assert.equal(
    interpretResearchQuery("papers by No Such Person on diabetes", names)
      .authors[0].name,
    "No Such Person",
  );
});

test("omitted middle initials find coauthors without expanding first initials or changing identities", async () => {
  const db = openDb(":memory:");
  try {
    const joint = paper(db, "joint-middle", {
      authors: [{ name: "Riley K. Dawson" }, { name: "Harper L Larkin" }],
    });
    paper(db, "dawson-only", { authors: [{ name: "Riley Dawson" }] });
    paper(db, "larkin-only", { authors: [{ name: "Harper Larkin" }] });
    const alternate = paper(db, "different-middle", {
      authors: [{ name: "Riley S Dawson" }, { name: "Harper L. Larkin" }],
    });
    paper(db, "first-initial", {
      authors: [{ name: "R K Dawson" }, { name: "Harper L Larkin" }],
    });
    paper(db, "written-middle", {
      authors: [{ name: "Riley Other Dawson" }, { name: "Harper L Larkin" }],
    });
    const hidden = paper(db, "excluded-middle", {
      authors: [{ name: "Riley J Dawson" }, { name: "Harper L Larkin" }],
    });
    db.prepare("UPDATE works SET review_status='excluded' WHERE id=?").run(
      hidden,
    );
    const before = db
      .prepare("SELECT * FROM authorships ORDER BY work_id,position")
      .all();
    for (const query of [
      "Riley Dawson and Harper Larkin",
      "Dawson, Riley and Larkin, Harper",
      "papers by Riley Dawson and Harper Larkin",
      'author:"Riley Dawson"; author:"Harper Larkin"',
    ]) {
      const result = await researchSearch(db, { query }, { embed: noAI });
      assert.equal(result.mode, "metadata");
      assert.deepEqual(
        new Set(result.items.map((r) => r.workId)),
        new Set([joint, alternate]),
      );
      assert.ok(result.plan.warnings.some((w) => /middle initials/.test(w)));
    }
    const explicit = await researchSearch(
      db,
      {
        query: "Riley K Dawson and Harper L Larkin",
      },
      { embed: noAI },
    );
    assert.deepEqual(
      explicit.items.map((r) => r.workId),
      [joint],
    );
    assert.deepEqual(
      db.prepare("SELECT * FROM authorships ORDER BY work_id,position").all(),
      before,
    );
    assert.equal(db.prepare("SELECT count(*) n FROM ai_usage").get().n, 0);
    const missingShortForms = interpretResearchQuery(
      "Riley Dawson and Harper Larkin",
      ["Dawson, Riley K.", "Harper L. Larkin"],
    );
    assert.deepEqual(
      missingShortForms.authors.map((a) => a.name),
      ["Riley Dawson", "Harper Larkin"],
    );
    assert.deepEqual(
      missingShortForms.authors.map((a) => a.keys),
      [["dawson riley k"], ["harper l larkin"]],
    );
    assert.equal(missingShortForms.topic, "");
    assert.equal(
      interpretResearchQuery("Riley Dawson", ["R K Dawson"]).authors.length,
      0,
    );
    assert.equal(
      interpretResearchQuery("Riley Dawson", ["Riley Other Dawson"]).authors.length,
      0,
    );
  } finally {
    db.close();
  }
});

test("pure author search retrieves all 200+ entries, includes missing abstracts, paginates, and makes no AI call", async () => {
  const db = openDb(":memory:");
  try {
    for (let i = 0; i < 241; i++)
      paper(db, `zhang-${i}`, {
        abstract: i < 7 ? "" : "Gestational diabetes.",
      });
    paper(db, "unrelated", {
      authors: [{ name: "Aixia Zhang" }],
      abstract: "Cuilin Zhang appears only in the abstract.",
    });
    const excluded = paper(db, "excluded");
    db.prepare("UPDATE works SET review_status='excluded' WHERE id=?").run(
      excluded,
    );
    const ids = new Set();
    for (let offset = 0; offset < 241; offset += 30) {
      const result = await researchSearch(
        db,
        { query: "Cuilin Zhang", offset },
        { embed: noAI },
      );
      assert.equal(result.total, 241);
      assert.equal(result.mode, "metadata");
      result.items.forEach((r) => ids.add(r.workId));
    }
    assert.equal(ids.size, 241);
    assert.equal(db.prepare("SELECT count(*) n FROM ai_usage").get().n, 0);
    const absent = await researchSearch(
      db,
      { query: "papers by Missing Person on diabetes" },
      { embed: noAI },
    );
    assert.equal(absent.total, 0);
    const emptyList = await researchSearch(
      db,
      { query: "Cuilin Zhang", filters: { ids: [] } },
      { embed: noAI },
    );
    assert.equal(emptyList.total, 0);
  } finally {
    db.close();
  }
});

test("author matching uses publication metadata, preserves families and never imports private directory aliases", async () => {
  const db = openDb(":memory:");
  try {
    const journal = paper(db, "journal", { authors: [{ name: "C Zhang" }] });
    const preprint = paper(db, "preprint", { type: "preprint" });
    db.prepare("INSERT OR REPLACE INTO paper_families VALUES (?,?,?,?)").run(
      preprint,
      "family",
      journal,
      "fixture",
    );
    const hidden = paper(db, "hidden", {
      authors: [{ name: "Excluded Name" }],
    });
    db.prepare("UPDATE works SET review_status='excluded' WHERE id=?").run(
      hidden,
    );
    db.prepare(
      "INSERT INTO people(id,name,status,source_date) VALUES ('private','Private Directory Person','current','2026-01-01')",
    ).run();
    db.prepare(
      "INSERT INTO aliases VALUES ('private','Private Alias','private alias','private-fixture')",
    ).run();
    const result = await researchSearch(
      db,
      { query: "Cuilin Zhang" },
      { embed: noAI },
    );
    assert.equal(result.total, 1);
    assert.equal(result.items[0].workId, journal);
    const catalogue = publicationNames(db);
    assert.ok(!catalogue.includes("Private Alias"));
    assert.ok(!catalogue.includes("Excluded Name"));
    assert.equal(
      db
        .prepare("SELECT identity_status FROM authorships WHERE work_id=?")
        .get(preprint).identity_status,
      "unresolved",
    );
    const differentVersion = paper(db, "different-version", {
      authors: [{ name: "Zhen Chen" }],
    });
    db.prepare("INSERT OR REPLACE INTO paper_families VALUES (?,?,?,?)").run(
      differentVersion,
      "family",
      journal,
      "fixture",
    );
    const notCoauthors = await researchSearch(
      db,
      { query: "Cuilin Zhang and Zhen Chen" },
      { embed: noAI },
    );
    assert.equal(notCoauthors.total, 0);
  } finally {
    db.close();
  }
});

test("topic ranking scopes authors and years before vector distance, fuses keywords and reuses the query vector on later pages", async () => {
  const db = openDb(":memory:");
  try {
    for (let i = 0; i < 120; i++) paper(db, `target-${i}`);
    for (let i = 0; i < 35; i++)
      paper(db, `distractor-${i}`, { authors: [{ name: "Other Author" }] });
    const old = paper(db, "wrong-year", {
      year: 2001,
      published: "2001-01-01",
    });
    const titleOnly = paper(db, "title-only", {
      title: "Gestational diabetes",
      abstract: "",
    });
    for (const doc of nextAbstractDocuments(db, 128))
      upsertAbstractEmbedding(
        db,
        doc,
        vector(doc.title.startsWith("target-") ? 1 : 0),
      );
    for (const doc of nextAbstractDocuments(db, 128))
      upsertAbstractEmbedding(
        db,
        doc,
        vector(doc.title.startsWith("target-") ? 1 : 0),
      );
    let calls = 0;
    const embed = async (_db, topic) => {
      calls++;
      assert.equal(topic, "gestational diabetes");
      return vector(0);
    };
    const input = { query: "Cuilin Zhang on gestational diabetes since 2015" };
    const first = await researchSearch(db, input, { embed });
    assert.equal(first.candidateCount, 121);
    assert.equal(first.total, 100);
    assert.equal(first.capped, true);
    assert.equal(first.unindexedCount, 1);
    assert.ok(!first.items.some((r) => r.workId === old));
    assert.ok(
      first.items.every((r) =>
        db
          .prepare("SELECT authors FROM works WHERE id=?")
          .get(r.workId)
          .authors.includes("Cuilin Zhang"),
      ),
    );
    const second = await researchSearch(
      db,
      { ...input, offset: 30 },
      { embed },
    );
    const third = await researchSearch(db, { ...input, offset: 60 }, { embed });
    assert.equal(calls, 1);
    assert.ok(
      !second.items.some((r) => first.items.some((a) => a.workId === r.workId)),
    );
    assert.ok(
      [first, second, third].some((r) =>
        r.items.some((a) => a.workId === titleOnly),
      ),
    );
  } finally {
    db.close();
  }
});

test("topic search reports unavailable capability instead of silently substituting keywords; failed embeddings are not cached", async () => {
  const db = openDb(":memory:");
  try {
    paper(db, "target");
    await assert.rejects(
      researchSearch(db, { query: "diabetes" }, { embed: noAI }),
      /no compatible/,
    );
    upsertAbstractEmbedding(db, nextAbstractDocuments(db, 1)[0], vector());
    let calls = 0;
    const fail = async () => {
      calls++;
      throw new Error("provider unavailable");
    };
    for (let i = 0; i < 2; i++)
      await assert.rejects(
        researchSearch(db, { query: "diabetes" }, { embed: fail }),
        /provider unavailable/,
      );
    assert.equal(calls, 2);
    await assert.rejects(
      researchSearch(
        db,
        { query: "diabetes" },
        { embed: noAI, canUseAI: false },
      ),
      /AI access/,
    );
  } finally {
    db.close();
  }
});

test("DOI, PMID and ORCID resolve source identifiers; active filters intersect and coauthor queries require both names", async () => {
  const db = openDb(":memory:");
  try {
    const id = paper(db, "identified", {
      doi: "10.1234/paper",
      pmid: "12345678",
      oa: true,
      authors: [
        { name: "Cuilin Zhang", orcid: "0000-0002-1825-0097" },
        { name: "Zhen Chen" },
      ],
    });
    paper(db, "not-coauthored");
    db.prepare(
      "INSERT INTO identifiers VALUES ('doi','10.1234/UPPERCASE-ALIAS',?)",
    ).run(id);
    for (const query of [
      "https://doi.org/10.1234/paper",
      "doi:10.1234/uppercase-alias",
      "pmid:12345678",
      "12345678",
      "orcid:0000-0002-1825-0097",
      "Cuilin Zhang and Zhen Chen",
    ]) {
      const result = await researchSearch(db, { query }, { embed: noAI });
      assert.deepEqual(
        result.items.map((r) => r.workId),
        [id],
      );
    }
    paper(db, "wrong-orcid-owner", {
      authors: [
        { name: "Cuilin Zhang" },
        { name: "Other Person", orcid: "0000-0002-1825-0097" },
      ],
    });
    const sameAuthor = await researchSearch(
      db,
      { query: "Cuilin Zhang orcid:0000-0002-1825-0097" },
      { embed: noAI },
    );
    assert.deepEqual(
      sameAuthor.items.map((r) => r.workId),
      [id],
    );
    const noMatch = await researchSearch(
      db,
      { query: "Cuilin Zhang year:2020", filters: { year: "2019" } },
      { embed: noAI },
    );
    assert.equal(noMatch.total, 0);
    assert.throws(
      () => interpretResearchQuery("orcid:0000-0002-1825-0098"),
      /check digit/,
    );
    assert.equal(
      (
        await researchSearch(
          db,
          { query: "Cuilin Zhang", filters: { access: "open", ids: [id] } },
          { embed: noAI },
        )
      ).total,
      1,
    );
  } finally {
    db.close();
  }
});

test("new search endpoint allows public metadata search, protects AI and private people, and excludes withheld papers", async () => {
  const db = openDb(":memory:");
  try {
    const id = paper(db, "visible", {
      authors: [{ name: "Cuilin Zhang", affiliations: ["NICHD, NIH"] }],
    });
    const withheld = paper(db, "withheld", {
      authors: [{ name: "Withheld Name" }],
    });
    setSetting(db, "library_inclusion_policy", { enabled: true });
    const app = createApp(db, {
      accessToken: "reader",
      curatorToken: "curator",
      publicRead: true,
      publicAI: false,
      searchEmbedding: noAI,
    });
    const result = await request(app)
      .post("/nichd-pub/api/search")
      .send({ query: "Cuilin Zhang" })
      .expect(200);
    assert.deepEqual(
      result.body.items.map((r) => r.id),
      [id],
    );
    assert.equal(
      (
        await request(app)
          .post("/nichd-pub/api/search")
          .send({ query: 'author:"Withheld Name"' })
          .expect(200)
      ).body.total,
      0,
    );
    await request(app)
      .post("/nichd-pub/api/search")
      .send({ query: "diabetes" })
      .expect(403);
    await request(app).get("/nichd-pub/api/people").expect(403);
    await request(app)
      .post("/nichd-pub/api/works/" + withheld + "/review")
      .send({ status: "included" })
      .expect(403);
    await request(app)
      .post("/nichd-pub/api/search")
      .set("Origin", "https://untrusted.example")
      .send({ query: "Cuilin Zhang" })
      .expect(403);
  } finally {
    db.close();
  }
});

test("a paper excluded while the query is awaiting its embedding cannot leak through a stale candidate set", async () => {
  const db = openDb(":memory:");
  try {
    const id = paper(db, "soon-excluded");
    upsertAbstractEmbedding(db, nextAbstractDocuments(db, 1)[0], vector());
    const result = await researchSearch(
      db,
      { query: "diabetes" },
      {
        embed: async () => {
          db.prepare(
            "UPDATE works SET review_status='excluded' WHERE id=?",
          ).run(id);
          return vector();
        },
      },
    );
    assert.equal(result.total, 0);
  } finally {
    db.close();
  }
});

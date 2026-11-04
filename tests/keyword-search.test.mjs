import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { openDb, upsertWork, syncAuthorNames } from "../server/db.mjs";
import { createApp } from "../server/app.mjs";
import { ftsPhrase, keywordClause } from "../server/keyword-search.mjs";

test("Keyword text becomes one quoted prefix phrase that FTS5 cannot misread", () => {
  assert.equal(ftsPhrase("placental development"), '"placental development"*');
  assert.equal(ftsPhrase("  Cell-Trafficking  "), '"Cell Trafficking"*');
  assert.equal(
    ftsPhrase('placental OR neural NEAR("x") AND NOT y*'),
    '"placental OR neural NEAR x AND NOT y"*',
  );
  assert.equal(ftsPhrase("Müller 2024"), '"Müller 2024"*');
  assert.equal(ftsPhrase("%_\\"), null);
  assert.equal(ftsPhrase(""), null);
  const db = openDb(":memory:");
  try {
    assert.equal(keywordClause(db, "%").params.length, 6);
    assert.match(keywordClause(db, "%").sql, /^\(w\.title LIKE/);
    assert.equal(keywordClause(db, "placenta").params[0], '"placenta"*');
    assert.match(keywordClause(db, "placenta").sql, /passage_search MATCH \?/);
    // Complete index coverage leaves no LIKE fallback in the clause.
    assert.equal(keywordClause(db, "placenta").params.length, 2);
    upsertWork(db, { sourceId: "a", title: "Indexed", authors: [] }, "test");
    assert.equal(keywordClause(db, "placenta").params.length, 2);
    db.prepare("DELETE FROM passage_search").run();
    db.prepare("DELETE FROM passages").run();
    assert.equal(keywordClause(db, "placenta").params.length, 5);
  } finally {
    db.close();
  }
});

function seed(db) {
  const works = {};
  works.title = upsertWork(
    db,
    {
      sourceId: "title",
      title: "Placental development in human cells",
      abstract: "Methods for culturing trophoblasts.",
      published: "2025-03-01",
      authors: [{ name: "Jane Scientist" }],
    },
    "test",
  );
  works.abstract = upsertWork(
    db,
    {
      sourceId: "abstract",
      title: "Trophoblast culture",
      abstract:
        "We studied placental development and the developmental program of trophoblasts.",
      published: "2025-02-01",
      authors: [{ name: "Sam Other" }],
    },
    "test",
  );
  works.scattered = upsertWork(
    db,
    {
      sourceId: "scattered",
      title: "Development of a placental-like organoid",
      abstract: "Organoids were grown for ten days.",
      published: "2025-01-01",
      authors: [{ name: "Alex Solo" }],
    },
    "test",
  );
  works.author = upsertWork(
    db,
    {
      sourceId: "author",
      title: "Neural crest migration",
      abstract: "Migration of neural crest cells.",
      published: "2024-12-01",
      authors: [{ name: "Placental Researcher" }],
    },
    "test",
  );
  // A journal article whose linked preprint carries the matching abstract.
  works.pre = upsertWork(
    db,
    {
      doi: "10.1101/linked",
      title: "Preprint title",
      abstract: "Placental development was measured in the preprint abstract.",
      type: "preprint",
      published: "2023-01-01",
      authors: [{ name: "Casey Author" }],
      raw: { published: "10.1234/linked" },
    },
    "biorxiv",
  );
  works.journal = upsertWork(
    db,
    {
      doi: "10.1234/linked",
      title: "Journal title without the phrase",
      abstract: "Journal abstract about something else.",
      type: "article",
      journal: "Example journal",
      published: "2024-01-01",
      authors: [{ name: "Casey Author" }],
    },
    "pubmed",
  );
  return works;
}

test("Library keyword search uses the abstract index for title and abstract and keeps author and linked-version matching", async () => {
  const db = openDb(":memory:");
  try {
    const works = seed(db);
    const app = createApp(db, { accessToken: "" });
    const ids = async (q) =>
      (
        await request(app)
          .get("/nichd-pub/api/works?q=" + encodeURIComponent(q))
          .expect(200)
      ).body.items
        .map((p) => p.id)
        .sort();
    const expectFound = async (q, keys) =>
      assert.deepEqual(await ids(q), keys.map((k) => works[k].id).sort(), q);
    // Phrase in the title, in the abstract and in a linked version's abstract;
    // words apart in the title, or split across an author name, do not match.
    await expectFound("placental development", [
      "title",
      "abstract",
      "journal",
    ]);
    await expectFound("PLACENTAL", [
      "title",
      "abstract",
      "scattered",
      "author",
      "journal",
    ]);
    // Prefix on the last word only.
    await expectFound("placental dev", ["title", "abstract", "journal"]);
    // Author names match by word prefix through the author index, not by
    // substring: "lacental" no longer finds "Placental Researcher".
    await expectFound("lacental", []);
    await expectFound("Placental Res", ["author"]);
    await expectFound("researcher", ["author"]);
    await expectFound("casey author", ["journal"]);
    await expectFound("author casey", []);
    // Hyphens and operators are plain text.
    await expectFound("placental-like", ["scattered"]);
    await expectFound('placental OR neural NEAR("x")', []);
    await expectFound("trophoblasts", ["title", "abstract"]);
    await expectFound("nothing here at all", []);
    // Count and page agree.
    const page = (
      await request(app)
        .get("/nichd-pub/api/works?q=placental%20development&limit=2")
        .expect(200)
    ).body;
    assert.equal(page.total, 3);
    assert.equal(page.items.length, 2);
    // Unindexed manifestations still match through the LIKE fallback.
    db.prepare("DELETE FROM passage_search WHERE work_id=?").run(
      works.abstract.id,
    );
    db.prepare("DELETE FROM passages WHERE work_id=?").run(works.abstract.id);
    await expectFound("placental development", [
      "title",
      "abstract",
      "journal",
    ]);
    // Analytics shares the filter.
    const analytics = (
      await request(app)
        .get("/nichd-pub/api/analytics?q=placental%20development")
        .expect(200)
    ).body;
    assert.equal(analytics.papers, 3);
  } finally {
    db.close();
  }
});

test("The author-name index follows inserts, author updates, deletions and backfills missing rows", () => {
  const db = openDb(":memory:");
  try {
    const names = (q) =>
      db
        .prepare(
          "SELECT work_id,name FROM author_search WHERE author_search MATCH ? ORDER BY work_id,rowid",
        )
        .all(q);
    const w = upsertWork(
      db,
      {
        sourceId: "idx",
        title: "Indexed authors",
        authors: [
          { name: "Jane Scientist" },
          "Plain String Author",
          { name: "" },
        ],
      },
      "test",
    );
    assert.deepEqual(
      db
        .prepare(
          "SELECT position,name FROM author_names WHERE work_id=? ORDER BY position",
        )
        .all(w.id)
        .map((r) => [r.position, r.name]),
      [
        [0, "Jane Scientist"],
        [1, "Plain String Author"],
      ],
    );
    assert.equal(names('"jane sci"*').length, 1);
    assert.equal(names('"plain string"*')[0].work_id, w.id);
    db.prepare("UPDATE works SET authors=? WHERE id=?").run(
      JSON.stringify([{ name: "Renamed Person" }]),
      w.id,
    );
    assert.equal(names('"jane"*').length, 0);
    assert.equal(names('"renamed"*').length, 1);
    // A manual gap is repaired by the backfill that runs on every open.
    db.prepare("DELETE FROM author_names WHERE work_id=?").run(w.id);
    assert.equal(names('"renamed"*').length, 0);
    assert.equal(syncAuthorNames(db), 1);
    assert.equal(names('"renamed"*').length, 1);
    assert.equal(syncAuthorNames(db), 0);
    db.exec("PRAGMA foreign_keys=OFF");
    db.prepare("DELETE FROM works WHERE id=?").run(w.id);
    assert.equal(names('"renamed"*').length, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM author_names").get().n, 0);
  } finally {
    db.close();
  }
});

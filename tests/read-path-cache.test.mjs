import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { openDb, upsertWork } from "../server/db.mjs";
import { createApp } from "../server/app.mjs";
import { monthlyPublications } from "../server/publications.mjs";
import { processMetadataChanges } from "../server/metadata-projector.mjs";
import { authorFingerprint, indexAuthors } from "../server/knowledge.mjs";

test("Status is recomputed only after a database change and answers unchanged polls with 304", async () => {
  const db = openDb(":memory:");
  try {
    const first = upsertWork(
      db,
      {
        sourceId: "a",
        title: "Placental development",
        published: "2025-01-02",
        year: 2025,
        authors: [{ name: "Jane Scientist" }],
      },
      "test",
    );
    const app = createApp(db, { accessToken: "" });
    const initial = await request(app).get("/nichd-pub/api/status").expect(200);
    const etag = initial.headers.etag;
    assert.match(etag, /^"status:/);
    assert.equal(initial.headers["cache-control"], "no-store");
    assert.equal(initial.body.counts.papers, 1);
    assert.equal(initial.body.access.role, "curator");
    const unchanged = await request(app)
      .get("/nichd-pub/api/status")
      .set("If-None-Match", etag)
      .expect(304);
    assert.equal(unchanged.text, "");
    // A write through this connection changes the revision and the counts.
    upsertWork(
      db,
      {
        sourceId: "b",
        title: "Neural development",
        published: "2024-02-01",
        year: 2024,
        authors: [{ name: "Other Scientist" }],
      },
      "test",
    );
    const changed = await request(app)
      .get("/nichd-pub/api/status")
      .set("If-None-Match", etag)
      .expect(200);
    assert.notEqual(changed.headers.etag, etag);
    assert.equal(changed.body.counts.papers, 2);
    assert.deepEqual(changed.body.years, [2025, 2024]);
    // Curator writes through the API also invalidate.
    await request(app)
      .post(`/nichd-pub/api/works/${first.id}/review`)
      .send({ status: "excluded" })
      .expect(200);
    const afterReview = await request(app)
      .get("/nichd-pub/api/status")
      .set("If-None-Match", changed.headers.etag)
      .expect(200);
    assert.equal(afterReview.body.counts.papers, 1);
    assert.equal(afterReview.body.counts.excluded, 1);
  } finally {
    db.close();
  }
});

test("Status ETags differ by access role so a reader never receives a curator 304", async () => {
  const db = openDb(":memory:");
  try {
    const app = createApp(db, {
      accessToken: "fixture-reader",
      curatorToken: "fixture-curator",
    });
    const reader = await request(app)
      .get("/nichd-pub/api/status")
      .set("Authorization", "Bearer fixture-reader")
      .expect(200);
    const curator = await request(app)
      .get("/nichd-pub/api/status")
      .set("Authorization", "Bearer fixture-curator")
      .expect(200);
    assert.notEqual(reader.headers.etag, curator.headers.etag);
    await request(app)
      .get("/nichd-pub/api/status")
      .set("Authorization", "Bearer fixture-reader")
      .set("If-None-Match", curator.headers.etag)
      .expect(200);
    await request(app)
      .get("/nichd-pub/api/status")
      .set("Authorization", "Bearer fixture-curator")
      .set("If-None-Match", curator.headers.etag)
      .expect(304);
  } finally {
    db.close();
  }
});

function dirPaper(db, id, { published, createdAt, type = "article" }) {
  db.prepare(
    "INSERT INTO people(id,name,status,is_dir,role,source_date) VALUES (?,?,'current',1,'principal_investigator','2026-01-01')",
  ).run(id, `Example ${id}`);
  db.prepare("INSERT INTO aliases VALUES (?,?,?,'fixture')").run(
    id,
    `Example ${id}`,
    `example ${id}`.toLowerCase(),
  );
  const w = upsertWork(
    db,
    {
      sourceId: id,
      doi: `10.1234/${id}`,
      title: `Paper ${id}`,
      published,
      type,
      authors: [
        { name: `Example ${id}`, affiliations: ["NICHD, NIH"] },
        { name: "External Coauthor" },
      ],
    },
    "test",
  );
  db.prepare(
    "INSERT INTO identity_reviews VALUES (?,0,?,'verified','Fixture review',CURRENT_TIMESTAMP)",
  ).run(w.id, id);
  db.prepare("INSERT INTO identity_review_bindings VALUES (?,0,?)").run(
    w.id,
    authorFingerprint({ name: `Example ${id}`, affiliations: ["NICHD, NIH"] }),
  );
  db.prepare("UPDATE works SET created_at=? WHERE id=?").run(createdAt, w.id);
  indexAuthors(
    db,
    w.id,
    JSON.parse(
      db.prepare("SELECT authors FROM works WHERE id=?").get(w.id).authors,
    ),
  );
  processMetadataChanges(db, { limit: 100000 });
  return w;
}

test("Monthly report prefilters families in SQL without changing month, discovery-window or undated handling", () => {
  const db = openDb(":memory:");
  try {
    // Created 03:00 UTC on March 1 is still February 28 in New York.
    const lateFebruary = dirPaper(db, "feb", {
      published: "2026-01-10",
      createdAt: "2026-03-01 03:00:00",
    });
    const march = dirPaper(db, "mar", {
      published: "2026-03-20",
      createdAt: "2026-03-15T12:00:00Z",
    });
    const yearOnly = dirPaper(db, "year", {
      published: "2026",
      createdAt: "2026-03-10 12:00:00",
    });
    dirPaper(db, "april", {
      published: "2026-04-02",
      createdAt: "2026-04-02 12:00:00",
    });
    processMetadataChanges(db, { limit: 100 });
    const publication = monthlyPublications(db, {
      month: "2026-03",
      basis: "publication",
    });
    assert.deepEqual(
      publication.rows.map((r) => r.id),
      [march.id],
    );
    assert.equal(publication.counts.withoutPublicationMonth, 1);
    assert.equal(publication.rows[0].funding.nichdFunded, false);
    const discoveryMarch = monthlyPublications(db, {
      month: "2026-03",
      basis: "discovery",
    });
    assert.deepEqual(
      discoveryMarch.rows.map((r) => r.id).sort(),
      [march.id, yearOnly.id].sort(),
    );
    const discoveryFebruary = monthlyPublications(db, {
      month: "2026-02",
      basis: "discovery",
    });
    assert.deepEqual(
      discoveryFebruary.rows.map((r) => r.id),
      [lateFebruary.id],
    );
    // A repeated request is served from the revision cache with a fresh stamp.
    const again = monthlyPublications(db, {
      month: "2026-03",
      basis: "publication",
    });
    assert.deepEqual(
      { ...again, generatedAt: null },
      { ...publication, generatedAt: null },
    );
    // Any change invalidates it.
    db.prepare("UPDATE works SET title='Renamed' WHERE id=?").run(march.id);
    assert.equal(
      monthlyPublications(db, { month: "2026-03", basis: "publication" })
        .rows[0].title,
      "Renamed",
    );
  } finally {
    db.close();
  }
});

test("Analytics counts only authorships of the filtered works", async () => {
  const db = openDb(":memory:");
  try {
    dirPaper(db, "one", {
      published: "2025-05-01",
      createdAt: "2025-05-01 12:00:00",
    });
    dirPaper(db, "two", {
      published: "2024-05-01",
      createdAt: "2024-05-01 12:00:00",
    });
    processMetadataChanges(db, { limit: 100 });
    const app = createApp(db, { accessToken: "" });
    const all = await request(app).get("/nichd-pub/api/analytics").expect(200);
    assert.equal(all.body.papers, 2);
    assert.deepEqual(all.body.nodes.map((n) => n.label).sort(), [
      "Example one",
      "Example two",
    ]);
    const filtered = await request(app)
      .get("/nichd-pub/api/analytics?year=2025")
      .expect(200);
    assert.equal(filtered.body.papers, 1);
    assert.deepEqual(
      filtered.body.nodes.map((n) => n.label),
      ["Example one"],
    );
    assert.deepEqual(filtered.body.years, [{ year: 2025, count: 1 }]);
  } finally {
    db.close();
  }
});

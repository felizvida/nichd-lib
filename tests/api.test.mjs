import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { openDb, upsertWork } from "../server/db.mjs";
import { createApp } from "../server/app.mjs";

test("API filters, saved-ID selection, exports, and inclusion updates use the database", async () => {
  const db = openDb(":memory:");
  try {
    const a = upsertWork(
      db,
      {
        sourceId: "a",
        title: "Placental development",
        abstract: "Studying placental development in human cells.",
        published: "2025-01-02",
        year: 2025,
        doi: "10.1/placenta",
        authors: [{ name: "Jane Scientist" }],
        topics: ["Placenta"],
      },
      "test",
    );
    upsertWork(
      db,
      {
        sourceId: "b",
        title: "Neural development",
        published: "2024-02-01",
        year: 2024,
        authors: [{ name: "Other Scientist" }],
        topics: ["Brain"],
      },
      "test",
    );
    const app = createApp(db, { accessToken: "" });
    await request(app)
      .get("/nichd-pub/api/people")
      .set("Host", "untrusted.example")
      .expect(403);
    assert.equal(
      (await request(app).get("/nichd-pub/api/works?q=placental").expect(200))
        .body.total,
      1,
    );
    assert.equal(
      (await request(app).get("/nichd-pub/api/works?year=2024").expect(200))
        .body.items[0].title,
      "Neural development",
    );
    assert.equal(
      (
        await request(app)
          .get("/nichd-pub/api/works?ids=" + a.id)
          .expect(200)
      ).body.total,
      1,
    );
    await request(app)
      .post("/nichd-pub/api/works/" + a.id + "/review")
      .send({ status: "included" })
      .expect(200);
    assert.equal(
      (
        await request(app)
          .get("/nichd-pub/api/works?review=included")
          .expect(200)
      ).body.total,
      1,
    );
    const ris = await request(app)
      .get("/nichd-pub/api/export?ids=" + a.id)
      .expect(200);
    assert.match(ris.text, /TI  - Placental development/);
    const graph = (
      await request(app).get("/nichd-pub/api/analytics").expect(200)
    ).body;
    assert.equal(graph.papers, 2);
    assert.match(graph.method.network, /unresolved names are not merged/);
    await request(app)
      .post("/nichd-pub/api/works/" + a.id + "/review")
      .send({ status: "invented" })
      .expect(400);
    await request(app).get("/nichd-pub/api/works/missing").expect(404);
  } finally {
    db.close();
  }
});

test("Analytics merges stale author records that resolve to one verified person", async () => {
  const db = openDb(":memory:");
  try {
    const first = upsertWork(
      db,
      {
        sourceId: "person-node-a",
        title: "First verified paper",
        published: "2025-01-01",
        year: 2025,
        authors: [{ name: "Robin Rivera" }],
      },
      "test",
    );
    const second = upsertWork(
      db,
      {
        sourceId: "person-node-b",
        title: "Second verified paper",
        published: "2025-02-01",
        year: 2025,
        authors: [{ name: "Robin Rivera" }],
      },
      "test",
    );
    db.prepare(
      "INSERT INTO people(id,name,status,role,is_pi,is_dir,source_date) VALUES ('robin','Robin Rivera','current','principal_investigator',1,1,'2026-10-23')",
    ).run();
    db.prepare("INSERT INTO research_authors(id,name) VALUES (?,?)").run(
      "legacy-name:robin-rivera",
      "Robin Rivera",
    );
    db.prepare("INSERT INTO research_authors(id,name) VALUES (?,?)").run(
      "legacy-orcid:robin-rivera",
      "Robin Rivera",
    );
    const updateAuthorship = db.prepare(
      `UPDATE authorships SET
        author_id=?,person_id='robin',identity_status='verified',basis='fixture',role='pi'
      WHERE work_id=? AND position=0`,
    );
    updateAuthorship.run("legacy-name:robin-rivera", first.id);
    updateAuthorship.run("legacy-orcid:robin-rivera", second.id);

    const graph = (
      await request(createApp(db, { accessToken: "" }))
        .get("/nichd-pub/api/analytics")
        .expect(200)
    ).body;

    assert.deepEqual(graph.nodes, [
      {
        id: "person:robin",
        label: "Robin Rivera",
        role: "pi",
        count: 2,
        workIds: [second.id, first.id],
      },
    ]);
  } finally {
    db.close();
  }
});
test("Analytics focus returns one person's coauthor neighbourhood", async () => {
  const db = openDb(":memory:");
  try {
    const shared = upsertWork(
      db,
      {
        sourceId: "focus-a",
        title: "Shared paper",
        published: "2025-01-01",
        year: 2025,
        authors: [{ name: "Ann Lead" }, { name: "Bob Partner" }],
      },
      "test",
    );
    const other = upsertWork(
      db,
      {
        sourceId: "focus-b",
        title: "Unrelated paper",
        published: "2025-02-01",
        year: 2025,
        authors: [{ name: "Cy Other" }, { name: "Di Other" }],
      },
      "test",
    );
    const verify = db.prepare(
      `UPDATE authorships SET author_id=?,person_id=?,identity_status='verified',basis='fixture',role='pi'
      WHERE work_id=? AND position=?`,
    );
    for (const [pid, work, pos] of [
      ["ann", shared.id, 0],
      ["bob", shared.id, 1],
      ["cy", other.id, 0],
      ["di", other.id, 1],
    ]) {
      db.prepare(
        "INSERT INTO people(id,name,status,role,is_pi,is_dir,source_date) VALUES (?,?,'current','principal_investigator',1,1,'2026-10-23')",
      ).run(pid, pid);
      db.prepare("INSERT INTO research_authors(id,name) VALUES (?,?)").run(
        `person:${pid}`,
        pid,
      );
      verify.run(`person:${pid}`, pid, work, pos);
    }
    const app = createApp(db, { accessToken: "" });
    const all = (await request(app).get("/nichd-pub/api/analytics").expect(200))
      .body;
    assert.equal(all.nodes.length, 4);
    assert.equal(all.focus, undefined);
    assert.deepEqual(all.people.map((p) => p.id).sort(), [
      "person:ann",
      "person:bob",
      "person:cy",
      "person:di",
    ]);
    assert.deepEqual(Object.keys(all.people[0]).sort(), [
      "count",
      "id",
      "label",
      "role",
    ]);
    const ego = (
      await request(app)
        .get("/nichd-pub/api/analytics?focus=person:ann")
        .expect(200)
    ).body;
    assert.equal(ego.focus, "person:ann");
    assert.equal(ego.papers, 1);
    assert.deepEqual(
      ego.nodes.map((n) => n.id),
      ["person:ann", "person:bob"],
    );
    assert.equal(ego.edges.length, 1);
    assert.equal(ego.people, undefined);
    const missing = (
      await request(app)
        .get("/nichd-pub/api/analytics?focus=person:nobody")
        .expect(200)
    ).body;
    assert.deepEqual(missing.nodes, []);
    assert.equal(missing.focus, undefined);
  } finally {
    db.close();
  }
});
test("Coauthor graph totals equal the Library's author list", async () => {
  const db = openDb(":memory:");
  try {
    const work = (sourceId, authors, published) =>
      upsertWork(
        db,
        {
          sourceId,
          title: sourceId,
          published,
          year: 2025,
          authors: authors.map((name) => ({ name })),
        },
        "test",
      );
    const small = work("small", ["Pat Lead", "Bo Peer"], "2025-01-01");
    const consortium = work(
      "consortium",
      ["Pat Lead", "Bo Peer", ...Array.from({ length: 33 }, (_, i) => `Member ${i}`)],
      "2025-02-01",
    );
    const journal = work("journal", ["P. Lead", "Bo Peer"], "2025-03-01");
    const preprint = work("preprint", ["Pat Lead", "Bo Peer"], "2024-12-01");
    const legacy = work("legacy", ["Pat Lead"], "2025-04-01");
    const boSolo = work("bo-solo", ["Bo Peer"], "2026-01-01");
    db.prepare("UPDATE works SET year=2026 WHERE id=?").run(boSolo.id);
    db.prepare(
      "INSERT INTO people(id,name,status,role,is_pi,is_dir,source_date) VALUES ('pat','Pat Lead','current','principal_investigator',1,1,'2026-10-23')",
    ).run();
    for (const id of ["person:pat", "legacy-name:pat"])
      db.prepare("INSERT INTO research_authors(id,name) VALUES (?,?)").run(
        id,
        "Pat Lead",
      );
    const verify = db.prepare(
      `UPDATE authorships SET author_id=?,person_id='pat',identity_status='verified',basis='fixture',role='pi'
      WHERE work_id=? AND position=0`,
    );
    // The journal version's byline is unresolved; only its preprint is.
    for (const w of [small, consortium, preprint])
      verify.run("person:pat", w.id);
    verify.run("legacy-name:pat", legacy.id);
    db.prepare("INSERT INTO people(id,name,status,role,is_pi,is_dir,source_date) VALUES ('bo','Bo Peer','current','principal_investigator',1,1,'2026-10-23')").run();
    db.prepare("INSERT INTO research_authors(id,name) VALUES ('person:bo','Bo Peer')").run();
    for (const w of [small, consortium, journal, preprint])
      db.prepare("UPDATE authorships SET author_id='person:bo',person_id='bo',identity_status='verified',basis='fixture',role='pi' WHERE work_id=? AND position=1").run(w.id);
    db.prepare("UPDATE authorships SET author_id='person:bo',person_id='bo',identity_status='verified',basis='fixture',role='pi' WHERE work_id=? AND position=0").run(boSolo.id);
    db.prepare(
      "INSERT INTO paper_families VALUES (?,?,?,?) ON CONFLICT(work_id) DO UPDATE SET family_id=excluded.family_id,canonical_work_id=excluded.canonical_work_id",
    ).run(preprint.id, "family:journal", journal.id, "fixture");
    db.prepare(
      "INSERT INTO paper_families VALUES (?,?,?,?) ON CONFLICT(work_id) DO UPDATE SET family_id=excluded.family_id,canonical_work_id=excluded.canonical_work_id",
    ).run(journal.id, "family:journal", journal.id, "fixture");

    const app = createApp(db, { accessToken: "" });
    const graph = (await request(app).get("/nichd-pub/api/analytics").expect(200))
      .body;
    const pat = graph.nodes.find((n) => n.id === "person:pat");
    const library = (
      await request(app)
        .get("/nichd-pub/api/works?limit=100&author=person:pat")
        .expect(200)
    ).body;
    assert.equal(library.total, 4);
    assert.equal(pat.count, library.total);
    assert.deepEqual(
      [...pat.workIds].sort(),
      library.items.map((w) => w.id).sort(),
    );
    assert.equal(graph.method.consortiumOmitted, 1);
    assert.equal(graph.edges.length, 1);
    assert.equal(graph.edges[0].workIds.length, 3);
    assert.equal(new Set(graph.edges[0].workIds).size, 3);

    const ego = (
      await request(app)
        .get("/nichd-pub/api/analytics?focus=person:pat")
        .expect(200)
    ).body;
    assert.equal(ego.nodes[0].count, 4);
    const bo = ego.nodes.find(n => n.id === 'person:bo');
    assert.equal(bo.shared, 3);
    assert.equal(bo.count, 4);
    const boList = (await request(app).get('/nichd-pub/api/works?author=person:bo').expect(200)).body;
    assert.equal(bo.count, boList.total);
    const filtered = (await request(app).get('/nichd-pub/api/analytics?year=2025&focus=person:pat').expect(200)).body;
    assert.equal(filtered.nodes.find(n => n.id === 'person:bo').count, 3);
  } finally {
    db.close();
  }
});
test("Non-public API data and AI actions require the configured access token", async () => {
  const db = openDb(":memory:");
  try {
    const app = createApp(db, { accessToken: "test-only-access-token" });
    await request(app).get("/nichd-pub/api/people").expect(401);
    await request(app)
      .post("/nichd-pub/api/ai")
      .send({ task: "answer", question: "x" })
      .expect(401);
    await request(app)
      .get("/nichd-pub/api/status")
      .set("Authorization", "Bearer test-only-access-token")
      .expect(200);
    await request(app)
      .post("/nichd-pub/api/ai")
      .set("Authorization", "Bearer test-only-access-token")
      .set("Origin", "https://unrelated.example")
      .send({ task: "answer", question: "x" })
      .expect(403);
    const body = (
      await request(app)
        .get("/nichd-pub/api/status")
        .set("Authorization", "Bearer test-only-access-token")
    ).body;
    assert.equal(
      JSON.stringify(body).includes("test-only-access-token"),
      false,
    );
  } finally {
    db.close();
  }
});
test("Hosted reader and curator tokens separate reading from writes and AI spending", async () => {
  const db = openDb(":memory:");
  try {
    const app = createApp(db, {
      accessToken: "fixture-reader",
      curatorToken: "fixture-curator",
    });
    await request(app).get("/nichd-pub/api/people").expect(401);
    const reader = await request(app)
      .get("/nichd-pub/api/status")
      .set("Authorization", "Bearer fixture-reader")
      .expect(200);
    assert.equal(reader.body.access.role, "reader");
    assert.equal(reader.body.access.canUseAI, false);
    for (const path of ["/ai", "/semantic", "/works/missing/review"])
      await request(app)
        .post("/nichd-pub/api" + path)
        .set("Authorization", "Bearer fixture-reader")
        .send({})
        .expect(403);
    const curator = await request(app)
      .get("/nichd-pub/api/status")
      .set("Authorization", "Bearer fixture-curator")
      .expect(200);
    assert.equal(curator.body.access.canCurate, true);
    await request(app)
      .post("/nichd-pub/api/works/missing/review")
      .set("Authorization", "Bearer fixture-curator")
      .send({ status: "included" })
      .expect(404);
    assert.equal(
      JSON.stringify(curator.body).includes("fixture-curator"),
      false,
    );
    assert.equal(db.prepare("SELECT count(*) n FROM ai_usage").get().n, 0);
  } finally {
    db.close();
  }
});

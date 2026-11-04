import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { openDb, upsertWork, publicWork } from "../server/db.mjs";
import { createApp } from "../server/app.mjs";

test("Internal reading and AI can be open while curator edits stay protected", async () => {
  const db = openDb(":memory:");
  try {
    const app = createApp(db, {
      accessToken: "test-reader",
      curatorToken: "test-curator",
      publicRead: true,
      publicAI: true,
    });
    const status = await request(app).get("/nichd-pub/api/status").expect(200);
    assert.equal(status.body.access.role, "reader");
    assert.equal(status.body.access.canUseAI, true);
    assert.equal(status.body.access.canCurate, false);
    for (const route of [
      "people",
      "PEOPLE",
      "people/missing",
      "duplicate-candidates",
      "Duplicate-Candidates",
      "duplicate-candidates/left/right",
    ]) {
      await request(app)
        .get("/nichd-pub/api/" + route)
        .expect(403);
      await request(app)
        .get("/nichd-pub/api/" + route)
        .set("Authorization", "Bearer test-reader")
        .expect(403);
      await request(app)
        .get("/nichd-pub/api/" + route)
        .set("Authorization", "Bearer test-curator")
        .expect(route.includes("/") ? 404 : 200);
    }
    const before = await request(app)
      .get("/nichd-pub/api/analytics")
      .expect(200);
    upsertWork(
      db,
      {
        sourceId: "new-for-atlas",
        title: "New eligible atlas paper",
        published: "2026-10-22",
        authors: [
          { name: "Affiliated Researcher", affiliations: ["NICHD, NIH"] },
        ],
      },
      "test",
    );
    const after = await request(app)
      .get("/nichd-pub/api/analytics")
      .expect(200);
    assert.equal(after.body.papers, before.body.papers + 1);
    await request(app)
      .post("/nichd-pub/api/ai")
      .send({ task: "answer", question: "No indexed evidence exists here" })
      .expect(200);
    await request(app)
      .post("/nichd-pub/api/works/missing/review")
      .send({ status: "included" })
      .expect(403);
    await request(app).post("/nichd-pub/api/auth/curator").send({}).expect(403);
    await request(app)
      .post("/nichd-pub/api/auth/curator")
      .set("Authorization", "Bearer invalid-token")
      .send({})
      .expect(403);
    await request(app)
      .post("/nichd-pub/api/auth/curator")
      .set("Authorization", "Bearer test-curator")
      .send({})
      .expect(200);
    await request(app)
      .post("/nichd-pub/api/works/missing/review")
      .set("Authorization", "Bearer test-curator")
      .send({ status: "included" })
      .expect(404);
    await request(app)
      .post("/nichd-pub/api/ai")
      .set("Origin", "https://unrelated.example")
      .send({ question: "No source" })
      .expect(403);
    assert.equal(db.prepare("SELECT count(*) n FROM ai_usage").get().n, 0);
  } finally {
    db.close();
  }
});

test("Author emphasis distinguishes explicit affiliation from a directory-name candidate", () => {
  const db = openDb(":memory:");
  try {
    const { id } = upsertWork(
      db,
      {
        sourceId: "authors",
        title: "Synthetic author evidence",
        authors: [
          {
            name: "Affiliated Author",
            affiliations: [
              "National Institute of Child Health and Human Development, NIH",
            ],
          },
          { name: "Candidate Author", affiliations: ["Unrelated institution"] },
          {
            name: "Outside Author",
            affiliations: ["University; supported by an NICHD grant"],
          },
          {
            name: "Mixed Evidence Author",
            affiliations: [
              "Eunice Kennedy Shriver National Institute of Child Health and Human Development, National Institutes of Health, NIH grant # Z1A HD0009006, Bethesda, MD",
            ],
          },
          { name: "Unlinked Author" },
        ],
      },
      "test",
    );
    db.prepare(
      "INSERT INTO people(id,name,status,source_date) VALUES ('person','Candidate Author','current','2026-01-01')",
    ).run();
    db.prepare(
      "INSERT INTO matches(work_id,person_id,author_name,basis) VALUES (?,'person','Candidate Author','unique name candidate')",
    ).run(id);
    const paper = publicWork(
      db,
      db.prepare("SELECT * FROM works WHERE id=?").get(id),
    );
    assert.equal(paper.authors[0].nichdEvidence.kind, "affiliation");
    assert.equal(paper.authors[1].nichdEvidence.kind, "directory_candidate");
    assert.equal(paper.authors[2].nichdEvidence, null);
    assert.equal(paper.authors[3].nichdEvidence.kind, "affiliation");
    assert.equal(paper.authors[4].nichdEvidence, null);
    db.prepare("UPDATE matches SET status='rejected'").run();
    assert.equal(
      publicWork(db, db.prepare("SELECT * FROM works WHERE id=?").get(id))
        .authors[1].nichdEvidence,
      null,
    );
    assert.equal(
      JSON.parse(
        db.prepare("SELECT authors FROM works WHERE id=?").get(id).authors,
      )[0].nichdEvidence,
      undefined,
    );
  } finally {
    db.close();
  }
});

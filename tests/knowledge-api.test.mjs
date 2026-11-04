import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { openDb, upsertWork } from "../server/db.mjs";
import { createApp } from "../server/app.mjs";
import { authorFingerprint } from "../server/knowledge.mjs";
import { digest } from "../server/metadata-utils.mjs";
test("Curator-only duplicate comparison returns both exact manifestations and source rationale", async () => {
  const db = openDb(":memory:");
  try {
    const pre = upsertWork(
      db,
      {
        title: "Exact preprint version",
        abstract: "Original abstract retained verbatim.",
        type: "preprint",
        doi: "10.1101/compare",
        authors: [{ name: "Jane Researcher" }],
        raw: { published: "10.1234/compare" },
      },
      "biorxiv",
    );
    const final = upsertWork(
      db,
      {
        title: "Exact final version",
        abstract: "Revised abstract retained verbatim.",
        doi: "10.1234/compare",
        pmid: "12345",
        authors: [{ name: "Jane Researcher" }],
      },
      "pubmed",
    );
    db.prepare(
      "INSERT INTO duplicate_candidates(left_id,right_id,basis) VALUES (?,?,?)",
    ).run(pre.id, final.id, "Synthetic retained pair");
    db.prepare("INSERT INTO paper_metadata_fields VALUES (?,?,?,?,?)").run(
      pre.id,
      "publication_types",
      JSON.stringify({
        PublicationType: ["Retracted Publication", "Preprint"],
      }),
      "pubmed",
      null,
    );
    db.prepare("INSERT INTO paper_metadata_fields VALUES (?,?,?,?,?)").run(
      pre.id,
      "corrections",
      JSON.stringify({
        CommentsCorrections: { "@_RefType": "RetractionIn", PMID: "98765" },
      }),
      "pubmed",
      null,
    );
    const app = createApp(db, {
      accessToken: "reader",
      curatorToken: "curator",
      publicRead: true,
    });
    const route = `/nichd-pub/api/duplicate-candidates/${pre.id}/${final.id}`;
    await request(app).get(route).expect(403);
    const r = await request(app)
      .get(route)
      .set("Authorization", "Bearer curator")
      .expect(200);
    assert.deepEqual(
      r.body.versions.map((w) => w.id),
      [pre.id, final.id],
    );
    assert.equal(
      r.body.versions[0].abstract,
      "Original abstract retained verbatim.",
    );
    assert.equal(
      r.body.versions[1].abstract,
      "Revised abstract retained verbatim.",
    );
    assert.equal(r.body.versions[0].publicationKind, "retracted");
    assert.equal(r.body.versions[0].sourceRelations[0].pmid, "98765");
    assert.match(r.body.pair.blocker, /retracted/);
    assert.match(r.body.pair.reviewHint, /republication notice/);
    const reversed = await request(app)
      .get(`/nichd-pub/api/duplicate-candidates/${final.id}/${pre.id}`)
      .set("Authorization", "Bearer curator")
      .expect(200);
    assert.deepEqual(
      reversed.body.versions.map((w) => w.id),
      [final.id, pre.id],
    );
    await request(app)
      .get(`/nichd-pub/api/duplicate-candidates/${pre.id}/unknown`)
      .set("Authorization", "Bearer curator")
      .expect(404);
    await request(app)
      .post("/nichd-pub/api/paper-relationships/review")
      .send({
        fromId: pre.id,
        toId: final.id,
        decision: "verified",
        basis: "No reader writes permitted",
      })
      .expect(403);
    assert.equal(
      db.prepare("SELECT count(*) n FROM family_reviews").get().n,
      0,
    );
  } finally {
    db.close();
  }
});
test("Canonical listing, older-title search and saved version IDs return one preferred paper while version evidence remains available", async () => {
  const db = openDb(":memory:");
  try {
    const pre = upsertWork(
      db,
      {
        doi: "10.1101/abc",
        title: "An older archived preprint title",
        type: "preprint",
        raw: { published: "10.1234/final" },
      },
      "biorxiv",
    );
    const journal = upsertWork(
      db,
      {
        doi: "10.1234/final",
        title: "The renamed final journal paper",
        type: "article",
        journal: "Journal",
      },
      "test",
    );
    const app = createApp(db, { accessToken: "" });
    assert.equal(
      (await request(app).get("/nichd-pub/api/works")).body.total,
      1,
    );
    assert.equal(
      (await request(app).get("/nichd-pub/api/works?versions=all")).body.total,
      2,
    );
    assert.equal(
      (await request(app).get("/nichd-pub/api/works?q=older%20archived")).body
        .items[0].id,
      journal.id,
    );
    assert.equal(
      (await request(app).get("/nichd-pub/api/works?ids=" + pre.id)).body
        .items[0].id,
      journal.id,
    );
    assert.equal(
      (await request(app).get("/nichd-pub/api/works/" + pre.id)).body.versions
        .length,
      2,
    );
    // Excluding the preferred journal must not hide the retained preprint.
    const curatorApp = createApp(db, {
      accessToken: "reader",
      curatorToken: "curator",
      publicRead: true,
    });
    const reviewed = await request(curatorApp)
      .post(`/nichd-pub/api/works/${journal.id}/review`)
      .set("Authorization", "Bearer curator")
      .send({ status: "excluded" });
    assert.equal(reviewed.status, 200);
    const remaining = await request(curatorApp).get("/nichd-pub/api/works");
    assert.equal(remaining.body.total, 1);
    assert.equal(remaining.body.items[0].id, pre.id);
  } finally {
    db.close();
  }
});
test("Atlas does not present source vocabularies as institutional research categories", async () => {
  const db = openDb(":memory:");
  try {
    upsertWork(
      db,
      {
        title: "Indexed science",
        raw: {
          MedlineCitation: {
            MeshHeadingList: {
              MeshHeading: [
                { DescriptorName: { "#text": "Humans", "@_UI": "D006801" } },
                { DescriptorName: { "#text": "Pregnancy", "@_UI": "D011247" } },
                {
                  DescriptorName: {
                    "#text": "RNA Splicing",
                    "@_UI": "D012326",
                  },
                },
              ],
            },
            KeywordList: { Keyword: "Not a MeSH descriptor" },
          },
        },
      },
      "pubmed",
    );
    const r = (
      await request(createApp(db, { accessToken: "" })).get(
        "/nichd-pub/api/analytics",
      )
    ).body;
    assert.equal(r.papers, 1);
    assert.equal(r.topics, undefined);
    assert.equal(r.populationContext, undefined);
    assert.equal(r.termCoverage, undefined);
    assert.equal(r.method.topics, undefined);
  } finally {
    db.close();
  }
});
test("Identity and family edits require curator authorization and bind a review to the actual author, not a moving list position", async () => {
  const db = openDb(":memory:");
  try {
    db.prepare(
      "INSERT INTO people(id,name,status,role,source_date) VALUES ('person','Jane Doe','current','staff_scientist','2026-01-01')",
    ).run();
    const { id } = upsertWork(
      db,
      {
        title: "Reviewable author",
        sourceId: "review-paper",
        authors: [{ name: "Jane Doe", affiliations: ["NICHD"] }],
      },
      "test",
    );
    const app = createApp(db, {
      accessToken: "reader",
      curatorToken: "curator",
      publicRead: true,
      publicAI: true,
    });
    const route = `/nichd-pub/api/works/${id}/authors/0/identity`,
      body = {
        personId: "person",
        fingerprint: authorFingerprint(
          JSON.parse(
            db.prepare("SELECT authors FROM works WHERE id=?").get(id).authors,
          )[0],
        ),
        sourceHash: digest(
          JSON.parse(
            db.prepare("SELECT authors FROM works WHERE id=?").get(id).authors,
          )[0],
        ),
        decision: "verified",
        basis: "Synthetic ORCID/profile evidence reviewed by curator",
      };
    await request(app).post(route).send(body).expect(403);
    await request(app)
      .post(route)
      .set("Authorization", "Bearer curator")
      .send(body)
      .expect(200);
    assert.equal(
      (await request(app).get("/nichd-pub/api/works/" + id)).body.authors[0]
        .identity.role,
      "staff_scientist",
    );
    upsertWork(
      db,
      {
        title: "Reviewable author",
        sourceId: "review-paper",
        authors: [{ name: "Another Person" }],
      },
      "test",
    );
    assert.equal(
      (await request(app).get("/nichd-pub/api/works/" + id)).body.authors[0]
        .identity.status,
      "review_stale",
    );
    await request(app)
      .post("/nichd-pub/api/paper-relationships/review")
      .send({})
      .expect(403);
    await request(app)
      .get("/nichd-pub/api/analysis-files/papers.sqlite")
      .expect(403);
  } finally {
    db.close();
  }
});

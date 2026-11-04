import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { openDb, upsertWork, setSetting } from "../server/db.mjs";
import { createApp } from "../server/app.mjs";
import {
  processCollaboratorChanges,
  collaboratorMap,
  collaboratorPaperRows,
  collaboratorPending,
} from "../server/collaborator-index.mjs";
import { localCollaboratorMatcher } from "../server/collaborator-matcher.mjs";
import { collaboratorPaperEvidence } from "../server/collaborator-evidence.mjs";

const alpha = {
  id: "org:alpha",
  label: "Alpha University",
  kind: "university",
  country: "United States",
  city: "Baltimore",
  lat: 39,
  lng: -76,
};
const beta = {
  id: "country:GB",
  label: "United Kingdom",
  kind: "country",
  country: "United Kingdom",
  city: "",
  lat: 52,
  lng: 0,
};
const match = (label) =>
  label.includes("alpha")
    ? { status: "matched", node: alpha }
    : label.includes("beta")
      ? { status: "matched", node: beta }
      : { status: "ambiguous" };
const paper = (
  id,
  year = 2026,
  labels = ["Alpha University", "Beta Institute"],
) => ({
  sourceId: id,
  title: "Map paper " + id,
  doi: "10.1234/" + id,
  year,
  published: year + "-01-01",
  authors: [
    { name: "NIH Scientist", affiliations: ["NICHD, NIH"] },
    { name: "Outside Scientist", affiliations: labels },
    { name: "Second Outside Scientist", affiliations: labels },
  ],
});

test("map projection deduplicates papers, caches local matches, and updates only changed source records", () => {
  const db = openDb(":memory:");
  let calls = 0;
  try {
    setSetting(db, "library_inclusion_policy", { enabled: true });
    const a = upsertWork(db, paper("a"), "fixture"),
      b = upsertWork(db, paper("b"), "fixture");
    let result = processCollaboratorChanges(db, {
      matcher: (label) => {
        calls++;
        return match(label);
      },
    });
    assert.equal(result.processed, 2);
    assert.equal(calls, 2);
    let map = collaboratorMap(db);
    assert.equal(map.meta.mappedPapers, 2);
    assert.equal(map.nodes.length, 2);
    assert.equal(map.edges[0].papers, 2);
    assert.equal(
      collaboratorPaperRows(db, { node: "nichd", from: 2026, through: 2026 })
        .total,
      2,
    );
    result = processCollaboratorChanges(db);
    assert.equal(result.processed, 0);
    assert.equal(calls, 2);
    db.exec("UPDATE paper_families SET canonical_work_id=canonical_work_id");
    assert.equal(collaboratorPending(db), 0);
    upsertWork(db, paper("a", 2025, ["Alpha University"]), "fixture");
    assert.equal(collaboratorPending(db), 0);
    // Source merging deliberately retains richer old affiliations. An explicit
    // corrected author record exercises removal without weakening that policy.
    db.prepare("UPDATE works SET authors=? WHERE id=?").run(
      JSON.stringify(paper("a", 2025, ["Alpha University"]).authors),
      a.id,
    );
    processCollaboratorChanges(db);
    map = collaboratorMap(db);
    assert.equal(map.meta.mappedPapers, 2);
    assert.equal(map.edges[0].papers, 1);
    assert.equal(map.nodes.find((n) => n.id === alpha.id).years[2025], 1);
    assert.equal(
      collaboratorPaperRows(db, { node: beta.id, from: 2025, through: 2025 })
        .total,
      0,
    );
    db.prepare("UPDATE works SET review_status='excluded' WHERE id=?").run(
      b.id,
    );
    processCollaboratorChanges(db);
    map = collaboratorMap(db);
    assert.equal(map.edges.length, 0);
    assert.equal(map.nodes.length, 1);
    assert.equal(map.meta.mappedPapers, 1);
    assert.ok(
      db
        .prepare(
          "SELECT count(*) n FROM collaborator_author_lists WHERE work_id=?",
        )
        .get(a.id).n >= 2,
    );
    assert.ok(
      db
        .prepare(
          "SELECT count(*) n FROM collaborator_affiliation_observations WHERE affiliation_text='Beta Institute'",
        )
        .get().n > 0,
    );
    const evidence = collaboratorPaperEvidence(db, a.id, alpha.id);
    assert.ok(evidence.length > 0);
    assert.ok(evidence.every((e) => e.affiliation === "Alpha University"));
    assert.equal(collaboratorPaperEvidence(db, b.id, alpha.id), null);
    assert.equal(
      collaboratorPaperRows(db, { node: alpha.id, from: 2026, through: 2026 })
        .total,
      0,
    );
    const blocked = upsertWork(
      db,
      {
        ...paper("external"),
        authors: [
          { name: "External Only", affiliations: ["Alpha University"] },
        ],
      },
      "fixture",
    );
    assert.equal(
      db.prepare("SELECT review_status FROM works WHERE id=?").get(blocked.id)
        .review_status,
      "excluded",
    );
    assert.equal(collaboratorMap(db).meta.mappedPapers, 1);
    assert.equal(
      db
        .prepare("SELECT count(*) n FROM observations WHERE work_id=?")
        .get(a.id).n,
      2,
    );
  } finally {
    db.close();
  }
});

test("version reconciliation and exclusion cannot double-count or expose historical memberships", () => {
  const db = openDb(":memory:");
  try {
    const a = upsertWork(db, paper("preprint", 2024), "fixture"),
      b = upsertWork(
        db,
        paper("article", 2025, ["Alpha University"]),
        "fixture",
      );
    processCollaboratorChanges(db, { matcher: match });
    db.prepare(
      "UPDATE paper_families SET family_id=?,canonical_work_id=? WHERE work_id=?",
    ).run("family-test", b.id, a.id);
    processCollaboratorChanges(db);
    assert.equal(collaboratorMap(db).meta.mappedPapers, 1);
    assert.equal(
      collaboratorPaperRows(db, { node: beta.id, from: 1966, through: 2026 })
        .total,
      0,
    );
    assert.equal(
      collaboratorPaperRows(db, { node: alpha.id, from: 1966, through: 2026 })
        .rows[0].id,
      b.id,
    );
    db.prepare("UPDATE works SET review_status='excluded' WHERE id=?").run(
      b.id,
    );
    processCollaboratorChanges(db);
    assert.equal(collaboratorMap(db).meta.mappedPapers, 0);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    db.close();
  }
});

test("live map APIs preserve reader boundaries, indexed pagination, windows, and cheap unchanged responses", async () => {
  const db = openDb(":memory:");
  try {
    setSetting(db, "library_inclusion_policy", { enabled: true });
    for (let i = 0; i < 35; i++)
      upsertWork(db, paper("api-" + i, 2026, ["Alpha University"]), "fixture");
    const app = createApp(db, {
      accessToken: "reader-test",
      curatorToken: "curator-test",
      publicRead: true,
      collaboratorMatcher: match,
    });
    const first = await request(app)
      .get("/nichd-pub/api/collaborators/map")
      .expect(200);
    assert.equal(first.body.meta.mappedPapers, 35);
    assert.ok(first.headers.etag);
    await request(app)
      .get("/nichd-pub/api/collaborators/map")
      .set("If-None-Match", first.headers.etag)
      .expect(304);
    const url =
      "/nichd-pub/api/collaborators/papers?node=org%3Aalpha&from=2026&through=2026";
    const page1 = (await request(app).get(url).expect(200)).body,
      page2 = (
        await request(app)
          .get(url + "&offset=30")
          .expect(200)
      ).body;
    assert.equal(page1.total, 35);
    assert.equal(page1.items.length, 30);
    assert.equal(page2.items.length, 5);
    const why = await request(app)
      .get(
        `/nichd-pub/api/collaborators/papers/${page1.items[0].id}/evidence?node=org%3Aalpha`,
      )
      .expect(200);
    assert.ok(
      why.body.items.every((e) => e.affiliation === "Alpha University"),
    );
    await request(app)
      .get(
        `/nichd-pub/api/collaborators/papers/${page1.items[0].id}/evidence?node=country%3AGB`,
      )
      .expect(404);
    assert.ok(
      page2.items.every((p) => !page1.items.some((q) => p.id === q.id)),
    );
    assert.ok(
      page1.items.every(
        (p) => !("identityFingerprints" in p) && !("identitySourceHashes" in p),
      ),
    );
    await request(app).get(url.replace("from=2026", "from=2027")).expect(400);
    await request(app).get(url.replace("org%3Aalpha", "unknown")).expect(404);
    await request(app)
      .post("/nichd-pub/api/collaborators/map")
      .send({})
      .expect(403);
    await request(app).get("/nichd-pub/api/people").expect(403);
    upsertWork(db, paper("new-paper", 2026, ["Alpha University"]), "fixture");
    const updated = await request(app)
      .get("/nichd-pub/api/collaborators/map")
      .set("If-None-Match", first.headers.etag)
      .expect(200);
    assert.equal(updated.body.meta.mappedPapers, 36);
    assert.notEqual(updated.headers.etag, first.headers.etag);
    assert.equal((await request(app).get(url).expect(200)).body.total, 36);
  } finally {
    db.close();
  }
});

test("missing optional geographic reference is explicit and provides no inferred location", () => {
  const matcher = localCollaboratorMatcher(new URL("./absent-registry.sqlite", import.meta.url));
  assert.deepEqual(matcher("Example University"), { status: "reference_unavailable" });
  const db = openDb(":memory:");
  try {
    upsertWork(db, paper("missing-reference"), "fixture");
    const pending = collaboratorPending(db);
    const result = processCollaboratorChanges(db, { matcher });
    assert.equal(result.status, "reference_unavailable");
    assert.equal(result.processed, 0);
    assert.equal(collaboratorPending(db), pending);
    assert.equal(db.prepare("SELECT count(*) n FROM collaborator_affiliations").get().n, 0);
    assert.equal(processCollaboratorChanges(db, { matcher: match }).pending, 0);
    assert.equal(collaboratorMap(db).meta.mappedPapers, 1);
  } finally {
    db.close();
  }
});

test("geographic evidence reports the supplied reference version and joins only that organization version", () => {
  const db = openDb(":memory:");
  try {
    const { id } = upsertWork(db, paper("reference-version", 2026, ["Alpha University"]), "fixture");
    processCollaboratorChanges(db, { matcher: () => ({ status: "matched", node: alpha, organization: { id: "https://ror.org/example", label: "Alpha University", countryCode: "US", referenceVersion: "synthetic-v2" } }) });
    db.prepare("INSERT INTO collaborator_organizations VALUES (?,?,?,?,?,?)").run("https://ror.org/example", "other-version", "Different label", "US", "{}", "2026-01-01");
    const evidence = collaboratorPaperEvidence(db, id, alpha.id);
    assert.equal(evidence.length, 2);
    assert.ok(evidence.every(item => item.referenceVersion === "synthetic-v2" && item.organization.label === "Alpha University"));
  } finally {
    db.close();
  }
});

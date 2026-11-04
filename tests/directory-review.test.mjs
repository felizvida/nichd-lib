import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { openDb } from "../server/db.mjs";
import { createApp } from "../server/app.mjs";
import { directoryReviewFixture } from "./directory-review-fixture.mjs";
import {
  importDirectoryReviewBundle,
  directoryReviewQueue,
  recordDirectoryDecision,
} from "../server/directory-review.mjs";
const reviewed = (item) => ({
  fingerprint: item.fingerprint,
  decision: "same_person",
  targetPersonId: item.current.people[0].id,
  evidenceSource: "Synthetic independently checked NED profile",
  evidenceDate: "2026-10-30",
  rationale: "The documented name history connects these source records.",
  reviewedBy: "Fixture curator",
});
function setup(t) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const bundle = directoryReviewFixture(db);
  importDirectoryReviewBundle(db, bundle);
  return { db, bundle, item: directoryReviewQueue(db).items[0] };
}
const protectedState = (db) =>
  Object.fromEntries(
    [
      "people",
      "aliases",
      "directory_identity_links",
      "identity_reviews",
      "identity_review_bindings",
      "person_role_claims",
      "person_status_claims",
      "person_dir_alumni",
      "ai_usage",
      "ai_costs",
      "works",
    ].map((table) => [
      table,
      db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
    ]),
  );

test("review imports are idempotent and cannot replace a source plan's evidence", (t) => {
  const { db, bundle } = setup(t),
    before = protectedState(db);
  assert.deepEqual(importDirectoryReviewBundle(db, bundle), {
    imported: 0,
    replay: true,
  });
  const altered = structuredClone(bundle);
  altered.details[0].incoming.name = "Altered synthetic record";
  assert.throws(
    () => importDirectoryReviewBundle(db, altered),
    /different review evidence/,
  );
  assert.equal(directoryReviewQueue(db).counts.cases, 1);
  assert.deepEqual(protectedState(db), before);
  const inconsistent = structuredClone(bundle);
  inconsistent.details[0].sourceId = "appcost:other";
  assert.throws(
    () => importDirectoryReviewBundle(db, inconsistent),
    /inconsistent/,
  );
});
test("same/different/uncertain decisions retain context and history without identity or ledger changes", (t) => {
  const { db, item } = setup(t),
    before = protectedState(db);
  assert.deepEqual(recordDirectoryDecision(db, item.id, reviewed(item)), {
    recorded: true,
    identityChangesApplied: false,
  });
  assert.equal(directoryReviewQueue(db).total, 0);
  let next = directoryReviewQueue(db, { status: "all" }).items[0];
  assert.equal(next.history[0].targetName, "Elena Navarro");
  assert.equal(next.state, "same_person");
  recordDirectoryDecision(db, item.id, {
    ...reviewed(next),
    decision: "different_people",
    targetPersonId: null,
  });
  next = directoryReviewQueue(db, { status: "all" }).items[0];
  recordDirectoryDecision(db, item.id, {
    ...reviewed(next),
    decision: "uncertain",
    targetPersonId: null,
    evidenceSource: "",
    evidenceDate: null,
  });
  next = directoryReviewQueue(db).items[0];
  assert.equal(next.state, "uncertain");
  assert.equal(next.history.length, 3);
  assert.equal(
    JSON.parse(
      db
        .prepare("SELECT context_json FROM directory_review_decisions LIMIT 1")
        .get().context_json,
    ).people[0].name,
    "Elena Navarro",
  );
  assert.deepEqual(protectedState(db), before);
});
test("stale directory context and simultaneous curator submissions cannot overwrite decisions", (t) => {
  const { db, item } = setup(t);
  recordDirectoryDecision(db, item.id, reviewed(item));
  assert.throws(
    () => recordDirectoryDecision(db, item.id, reviewed(item)),
    (e) => e.status === 409,
  );
  const current = directoryReviewQueue(db, { status: "all" }).items[0];
  db.prepare("UPDATE people SET name=? WHERE id=?").run(
    "Elena Navarro Marquez",
    item.sourceId,
  );
  assert.equal(directoryReviewQueue(db).items[0].state, "stale");
  assert.throws(
    () => recordDirectoryDecision(db, item.id, reviewed(current)),
    (e) => e.status === 409,
  );
  const refreshed = directoryReviewQueue(db).items[0];
  recordDirectoryDecision(db, item.id, reviewed(refreshed));
  const history = directoryReviewQueue(db, { status: "all" }).items[0].history;
  assert.equal(history[0].targetName, "Elena Navarro Marquez");
  assert.equal(history[1].targetName, "Elena Navarro");
});
test("new source batches retire old forms and preserve earlier decisions", (t) => {
  const { db, bundle, item } = setup(t);
  recordDirectoryDecision(db, item.id, reviewed(item));
  const next = structuredClone(bundle);
  next.planId = "2".repeat(64);
  next.details[0].incoming.identityObservedAt = "2026-10-30T00:00:00Z";
  importDirectoryReviewBundle(db, next);
  const fresh = directoryReviewQueue(db).items[0];
  assert.equal(fresh.state, "pending");
  assert.equal(fresh.history.length, 1);
  assert.equal(fresh.history[0].active, 0);
  assert.throws(
    () => recordDirectoryDecision(db, item.id, reviewed(item)),
    (e) => e.status === 409,
  );
  assert.deepEqual(importDirectoryReviewBundle(db, bundle), {
    imported: 0,
    replay: true,
  });
  assert.equal(directoryReviewQueue(db).items[0].id, fresh.id);
});
test("evidence, observation date, explicit target and reviewer are required; pagination has no write effects", (t) => {
  const { db, item } = setup(t),
    base = reviewed(item);
  for (const edit of [
    { evidenceSource: "" },
    { evidenceDate: null },
    { evidenceDate: "2026-02-30" },
    { evidenceDate: "2099-01-01" },
    { targetPersonId: null },
    { reviewedBy: "" },
    { rationale: "names" },
  ])
    assert.throws(() =>
      recordDirectoryDecision(db, item.id, { ...base, ...edit }),
    );
  assert.throws(
    () =>
      recordDirectoryDecision(db, item.id, {
        ...base,
        targetPersonId: "unrelated-person",
      }),
    (e) => e.status === 400,
  );
  assert.equal(
    directoryReviewQueue(db, { limit: 1, offset: 1 }).items.length,
    0,
  );
  assert.equal(
    db.prepare("SELECT count(*) n FROM directory_review_decisions").get().n,
    0,
  );
});
test("every review read/write is curator-only, no-store, and cross-origin writes are rejected", async (t) => {
  const { db, item } = setup(t);
  const app = createApp(db, {
    accessToken: "fixture-reader",
    curatorToken: "fixture-curator",
    publicRead: true,
  });
  for (const token of [null, "fixture-reader", "wrong-token"]) {
    let get = request(app).get("/nichd-pub/api/directory-review"),
      post = request(app)
        .post(`/nichd-pub/api/directory-review/${item.id}/decision`)
        .send(reviewed(item));
    if (token) {
      get = get.set("Authorization", `Bearer ${token}`);
      post = post.set("Authorization", `Bearer ${token}`);
    }
    const denied = await get.expect(403);
    assert.ok(!JSON.stringify(denied.body).includes("Elena"));
    await post.expect(403);
  }
  const result = await request(app)
    .get("/nichd-pub/api/directory-review")
    .set("Authorization", "Bearer fixture-curator")
    .expect(200);
  assert.match(result.headers["cache-control"], /no-store/);
  assert.equal(result.body.total, 1);
  await request(app)
    .post(`/nichd-pub/api/directory-review/${item.id}/decision`)
    .set("Authorization", "Bearer fixture-curator")
    .set("Origin", "https://other.invalid")
    .send(reviewed(item))
    .expect(403);
  await request(app)
    .post(`/nichd-pub/api/directory-review/${item.id}/decision`)
    .set("Authorization", "Bearer fixture-curator")
    .send(reviewed(item))
    .expect(200);
  await request(app)
    .post(`/nichd-pub/api/directory-review/${item.id}/decision`)
    .set("Authorization", "Bearer fixture-curator")
    .send(reviewed(item))
    .expect(409);
});

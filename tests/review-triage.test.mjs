import test from "node:test";
import assert from "node:assert/strict";
import { openDb, upsertWork } from "../server/db.mjs";
import {
  buildReviewTriage,
  reviewTrack,
  reviewPriorityCounts,
} from "../server/review-triage.mjs";
import { identityResolutionQueue } from "../server/identity-workflow.mjs";
import { digest } from "../server/metadata-utils.mjs";
import request from "supertest";
import { createApp } from "../server/app.mjs";

test("triage separates source-level work, role information and identity exceptions; unknown outcomes stay exceptions", () => {
  assert.equal(
    reviewTrack({
      status: "needs_identity_review",
      reason: "author_count_conflict",
    }),
    "paper_metadata",
  );
  assert.equal(
    reviewTrack({
      status: "needs_identity_review",
      reason: "ambiguous_directory_name",
    }),
    "identity_exceptions",
  );
  assert.equal(
    reviewTrack({
      status: "needs_identity_review",
      reason: "directory_record_has_no_confirmed_username",
    }),
    "directory_confirmation",
  );
  assert.equal(
    reviewTrack({ status: "verified_role_unknown" }),
    "role_information",
  );
  assert.equal(
    reviewTrack({ status: "new_future_outcome" }),
    "unclassified_exception",
  );
});
test("priority view keeps evidence/roles separate, retains related versions and preserves the legacy All queue", () => {
  const db = openDb(":memory:");
  try {
    const authors = [
      { name: "Elena Navarro" },
      { name: "Maya Desai" },
      { name: "Noor Iqbal" },
    ];
    const main = upsertWork(
      db,
      {
        sourceId: "priority-main",
        title: "Synthetic priority journal article",
        year: 2026,
        authors,
      },
      "test",
    );
    const other = upsertWork(
      db,
      {
        sourceId: "priority-related",
        title: "Synthetic related manifestation",
        year: 2026,
        authors: [authors[0]],
        type: "preprint",
      },
      "test",
    );
    db.prepare(
      "UPDATE paper_families SET canonical_work_id=? WHERE work_id=?",
    ).run(main.id, other.id);
    const insert = db.prepare(
      `INSERT INTO author_resolution_cases(work_id,position,source_hash,directory_revision,status,reason,candidates_json,evidence_json,active,first_seen,updated_at) VALUES (?,?,?,0,?,?,'[]','{}',1,'2026-10-30','2026-10-30')`,
    );
    insert.run(
      main.id,
      0,
      digest(authors[0]),
      "needs_identity_review",
      "ambiguous_directory_name",
    );
    insert.run(
      main.id,
      1,
      digest(authors[1]),
      "verified_role_unknown",
      "directory_role_or_status_unavailable",
    );
    insert.run(
      main.id,
      2,
      digest(authors[2]),
      "needs_identity_review",
      "author_count_conflict",
    );
    insert.run(
      other.id,
      0,
      digest(authors[0]),
      "needs_identity_review",
      "ambiguous_directory_name",
    );
    const before = db.prepare("SELECT total_changes() n").get().n;
    assert.deepEqual(reviewPriorityCounts(db, 2025), {
      attention: 1,
      evidence: 2,
      roles: 1,
      total: 4,
    });
    assert.equal(identityResolutionQueue(db, { triage: "attention" }).total, 1);
    assert.equal(identityResolutionQueue(db, { triage: "evidence" }).total, 2);
    assert.equal(identityResolutionQueue(db, { triage: "roles" }).total, 1);
    assert.equal(identityResolutionQueue(db).total, 4);
    assert.throws(
      () => identityResolutionQueue(db, { triage: "guess" }),
      /priority/,
    );
    assert.equal(db.prepare("SELECT total_changes() n").get().n, before);
  } finally {
    db.close();
  }
});
test("triage accounts for every appearance, groups paper conflicts once and never writes or merges people", () => {
  const db = openDb(":memory:");
  try {
    const authors = [
      { name: "Elena Navarro" },
      { name: "Maya Desai" },
      { name: "Elena Navarro" },
    ];
    const work = upsertWork(
      db,
      {
        sourceId: "triage-fixture",
        title: "Synthetic source-level author alignment test",
        year: 2026,
        authors,
      },
      "test",
    );
    for (const [i, a] of authors.entries())
      db.prepare(
        `INSERT INTO author_resolution_cases(work_id,position,source_hash,directory_revision,status,reason,candidates_json,evidence_json,active,first_seen,updated_at)
      VALUES (?,?,?,0,'needs_identity_review','author_count_conflict','[]','{}',1,'2026-10-30','2026-10-30')`,
      ).run(work.id, i, digest(a));
    const before = db.prepare("SELECT total_changes() n").get().n;
    const result = buildReviewTriage(db);
    assert.equal(result.summary.authorAppearances, 3);
    assert.equal(result.summary.papers, 1);
    assert.equal(result.summary.tracks.paper_metadata.workPackets, 1);
    assert.equal(result.packets[0].items.length, 3);
    assert.equal(result.summary.identityChangesApplied, 0);
    assert.equal(db.prepare("SELECT total_changes() n").get().n, before);
    assert.equal(result.packets[0].ownerReviewCandidate, false);
    assert.equal(
      db.prepare("SELECT count(*) n FROM author_resolution_cases").get().n,
      3,
    );
  } finally {
    db.close();
  }
});
test("the paper-version counter matches the visible queue and retains excluded source pairs", async () => {
  const db = openDb(":memory:");
  try {
    const a = upsertWork(
      db,
      {
        sourceId: "visible-a",
        title: "Synthetic first version",
        year: 2026,
        authors: [],
      },
      "test",
    );
    const b = upsertWork(
      db,
      {
        sourceId: "visible-b",
        title: "Synthetic second version",
        year: 2026,
        authors: [],
      },
      "test",
    );
    const excluded = upsertWork(
      db,
      {
        sourceId: "excluded",
        title: "Synthetic excluded source version",
        year: 2026,
        authors: [],
      },
      "test",
    );
    db.prepare("UPDATE works SET review_status='excluded' WHERE id=?").run(
      excluded.id,
    );
    db.prepare(
      "INSERT INTO duplicate_candidates VALUES (?,?,'Synthetic comparison','review')",
    ).run(a.id, b.id);
    db.prepare(
      "INSERT INTO duplicate_candidates VALUES (?,?,'Retained excluded source','review')",
    ).run(a.id, excluded.id);
    const app = createApp(db, { accessToken: "" });
    const status = await request(app).get("/nichd-pub/api/status").expect(200);
    const queue = await request(app)
      .get("/nichd-pub/api/duplicate-candidates")
      .expect(200);
    assert.equal(status.body.counts.duplicateReview, 1);
    assert.equal(queue.body.length, 1);
    assert.equal(
      db
        .prepare(
          "SELECT count(*) n FROM duplicate_candidates WHERE status='review'",
        )
        .get().n,
      2,
    );
  } finally {
    db.close();
  }
});

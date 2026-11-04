import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { openDb } from "./db.mjs";
import { indexAuthors } from "./knowledge.mjs";

// Deliberate recovery of the 34 non-idempotent author lists from the first
// metadata repair. Abstracts, identifiers, status, source history and files stay.
const root = path.resolve(process.env.DATA_DIR || "data");
const original = JSON.parse(
  readFileSync(
    path.join(
      root,
      "operations/stored-metadata-2026-10-22T21-03-44.991Z-recovery.json",
    ),
    "utf8",
  ),
);
const repeated = JSON.parse(
  readFileSync(
    path.join(
      root,
      "operations/stored-metadata-2026-10-22T21-05-25.607Z-recovery.json",
    ),
    "utf8",
  ),
);
assert.equal(repeated.plan.plans.length, 34);
const db = openDb();
try {
  const old = new Map(original.before.map((b) => [b.work.id, b]));
  const rows = (table, id) =>
    db.prepare(`SELECT * FROM ${table} WHERE work_id=?`).all(id);
  const before = [];
  for (const p of repeated.plan.plans) {
    const w = db.prepare("SELECT * FROM works WHERE id=?").get(p.id);
    assert.equal(
      w.authors,
      p.values.authors,
      `Changed author list since recovery: ${p.id}`,
    );
    const baseline = old.get(p.id);
    assert.ok(baseline);
    const reviews = rows("identity_reviews", p.id);
    for (const r of reviews) {
      const preserved = baseline.reviews.some(
        (b) =>
          b.person_id === r.person_id &&
          b.decision === r.decision &&
          b.basis === r.basis &&
          b.reviewed_at === r.reviewed_at,
      );
      assert.ok(
        preserved ||
          (r.decision === "verified" &&
            r.reviewed_at >= "2026-10-22 21:03:44" &&
            r.basis.startsWith(
              "Evidence-based bulk review: the publication reports a per-author NICHD affiliation",
            )),
        `Unexpected review after repair: ${p.id}`,
      );
    }
    before.push({
      work: w,
      reviews,
      bindings: rows("identity_review_bindings", p.id),
      authorships: rows("authorships", p.id),
    });
  }
  const recovery = path.join(
    root,
    `operations/metadata-author-list-correction-${new Date().toISOString().replaceAll(":", "-")}.json`,
  );
  writeFileSync(
    recovery,
    JSON.stringify({ createdAt: new Date().toISOString(), before }),
    { mode: 0o600, flag: "wx" },
  );
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const p of repeated.plan.plans) {
      const b = old.get(p.id);
      db.prepare(
        "UPDATE works SET authors=?,type=?,updated_at=CURRENT_TIMESTAMP WHERE id=?",
      ).run(b.work.authors, b.work.type, p.id);
      db.prepare("DELETE FROM identity_reviews WHERE work_id=?").run(p.id);
      db.prepare("DELETE FROM identity_review_bindings WHERE work_id=?").run(
        p.id,
      );
      for (const r of b.reviews)
        db.prepare("INSERT INTO identity_reviews VALUES (?,?,?,?,?,?)").run(
          r.work_id,
          r.position,
          r.person_id,
          r.decision,
          r.basis,
          r.reviewed_at,
        );
      for (const r of b.bindings)
        db.prepare("INSERT INTO identity_review_bindings VALUES (?,?,?)").run(
          r.work_id,
          r.position,
          r.author_fingerprint,
        );
      indexAuthors(db, p.id, JSON.parse(b.work.authors));
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  console.log(
    JSON.stringify({
      restoredAuthorLists: before.length,
      recovery,
      abstractsIdentifiersStatusAndSourceFilesPreserved: true,
    }),
  );
} finally {
  db.close();
}

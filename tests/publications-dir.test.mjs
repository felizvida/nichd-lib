import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { openDb, upsertWork } from "../server/db.mjs";
import { authorFingerprint } from "../server/knowledge.mjs";
import { createApp } from "../server/app.mjs";
import { processMetadataChanges } from "../server/metadata-projector.mjs";
import { recordDirAlumni } from "../server/alumni.mjs";
import {
  monthlyPublications,
  publicationWindow,
  reportHTML,
  snapshotMonthlyDraft,
} from "../server/publications.mjs";

test("calendar years include boundary and partial dates, exclude preprints and keep DIR eligibility", () => {
  const window = publicationWindow({ period: "year", year: "2024" });
  assert.deepEqual([window.start, window.end, window.label], ["2024-01-01", "2025-01-01", "2024"]);
  for (const year of ["24", "2024-01", "9999", "abcd", ["2024"]])
    assert.throws(() => publicationWindow({ period: "year", year }), /valid/);
  const db = openDb(":memory:");
  try {
    const included = ["2024-01-01", "2024-02-29", "2024-12-31", "2024-10", "2024"].map((published, i) => {
      const w = paper(db, `year-${i}`, { published });
      db.prepare("UPDATE works SET published=? WHERE id=?").run(published, w.id);
      return w.id;
    });
    paper(db, "prior-year", { published: "2023-12-31" });
    paper(db, "next-year", { published: "2025-01-01" });
    paper(db, "year-preprint", { published: "2024-06-01", type: "preprint" });
    paper(db, "year-external", { published: "2024-06-01", isDir: 0 });
    const report = monthlyPublications(db, { period: "year", year: "2024" });
    assert.deepEqual(report.rows.map(w => w.id).sort(), included.sort());
    assert.equal(monthlyPublications(db, { period: "year", year: "2025" }).total, 1);
  } finally { db.close(); }
});

test("yearly discovery follows the Eastern calendar boundary", () => {
  const db = openDb(":memory:");
  try {
    const last = paper(db, "year-discovery-last");
    const next = paper(db, "year-discovery-next");
    db.prepare("UPDATE works SET created_at=? WHERE id=?").run("2027-01-01 04:59:59", last.id);
    db.prepare("UPDATE works SET created_at=? WHERE id=?").run("2027-01-01 05:00:00", next.id);
    assert.deepEqual(monthlyPublications(db, { period: "year", year: "2026", basis: "discovery" }).rows.map(w => w.id), [last.id]);
    assert.deepEqual(monthlyPublications(db, { period: "year", year: "2027", basis: "discovery" }).rows.map(w => w.id), [next.id]);
  } finally { db.close(); }
});

test("weeks span Monday–Sunday across months and years, without invented days", () => {
  assert.deepEqual([publicationWindow({ period: "week", week: "2027-01-01" }).start, publicationWindow({ period: "week", week: "2027-01-01" }).end], ["2026-12-28", "2027-01-04"]);
  assert.throws(() => publicationWindow({ period: "week", week: "2026-02-30" }), /valid/);
  const db = openDb(":memory:");
  try {
    const monday = paper(db, "monday", { published: "2026-10-26" });
    const sunday = paper(db, "sunday", { published: "2026-11-01" });
    paper(db, "before", { published: "2026-10-25" });
    paper(db, "after", { published: "2026-11-02" });
    const imprecise = paper(db, "month-only", { published: "2026-10" });
    db.prepare("UPDATE works SET published='2026-10' WHERE id=?").run(imprecise.id);
    paper(db, "preprint", { type: "preprint", published: "2026-10-28" });
    const disguised = paper(db, "preprint-venue", { published: "2026-10-28" });
    db.prepare("UPDATE works SET journal='medRxiv' WHERE id=?").run(disguised.id);
    const metadata = paper(db, "metadata-preprint", { published: "2026-10-28" });
    db.prepare("INSERT INTO paper_metadata_fields(work_id,field,value_json,source) VALUES (?,'publication_types',?, 'test')").run(metadata.id, JSON.stringify(["Preprint"]));
    const report = monthlyPublications(db, { period: "week", week: "2026-10-31" });
    assert.equal(report.week, "2026-10-26");
    assert.deepEqual(report.rows.map((w) => w.id).sort(), [monday.id, sunday.id].sort());
    assert.ok(monthlyPublications(db, { month: "2026-10" }).rows.some((w) => w.id === imprecise.id));
  } finally { db.close(); }
});

test("discovery weeks use Eastern time and the first non-preprint manifestation", () => {
  const db = openDb(":memory:");
  try {
    const pre = paper(db, "early-pre", { type: "preprint", published: "2026-01-01" });
    const journal = paper(db, "later-journal", { published: "2026-10-28" });
    for (const w of [pre, journal]) db.prepare("INSERT OR REPLACE INTO paper_families VALUES (?, 'test-linked', ?, 'Fixture reviewed version')").run(w.id, journal.id);
    db.prepare("UPDATE works SET created_at=? WHERE id=?").run("2026-01-02 12:00:00", pre.id);
    db.prepare("UPDATE works SET created_at=? WHERE id=?").run("2026-11-02 04:30:00", journal.id); // Sunday 23:30 EST, after DST ends.
    assert.equal(monthlyPublications(db, { period: "week", week: "2026-10-26", basis: "discovery" }).rows[0].id, journal.id);
    assert.equal(monthlyPublications(db, { period: "week", week: "2026-11-02", basis: "discovery" }).total, 0);
  } finally { db.close(); }
});

function paper(
  db,
  id,
  {
    status = "current",
    isDir = 1,
    history = false,
    decision = "verified",
    stale = false,
    affiliated = true,
    role = "other",
    published = "2026-09-15",
    type = "article",
  } = {},
) {
  const author = {
    name: `Example ${id}`,
    affiliations: affiliated ? ["NICHD, NIH"] : [],
  };
  db.prepare(
    "INSERT INTO people(id,name,status,is_dir,role,source_date) VALUES (?,?,?,?,?,'2026-01-01')",
  ).run(id, author.name, status, isDir, role);
  db.prepare("INSERT INTO aliases VALUES (?,?,?,'fixture')").run(
    id,
    author.name,
    author.name.toLowerCase(),
  );
  if (history)
    db.prepare(
      "INSERT INTO person_dir_history VALUES (?,'reviewed fixture','2026-01-01','Positive historical DIR evidence')",
    ).run(id);
  const w = upsertWork(
    db,
    {
      sourceId: id,
      doi: `10.1234/${id}`,
      title: `Paper ${id}`,
      published,
      type,
      authors: [author, { name: "External Coauthor" }],
    },
    "test",
  );
  if (decision) {
    db.prepare(
      "INSERT INTO identity_reviews VALUES (?,0,?,?, 'Fixture review',CURRENT_TIMESTAMP)",
    ).run(w.id, id, decision);
    db.prepare("INSERT INTO identity_review_bindings VALUES (?,0,?)").run(
      w.id,
      stale ? "old fingerprint" : authorFingerprint(author),
    );
  }
  processMetadataChanges(db, { limit: 100000 });
  return w;
}

test("Monthly lists require verified current DIR or recorded DIR-alum authors, regardless of legacy cohort", async () => {
  const db = openDb(":memory:");
  try {
    const current = paper(db, "current"); // Membership, not a PI/scientist-role guess.
    const alum = paper(db, "alum", {
      status: "alumni",
      isDir: 0,
      history: true,
      affiliated: false,
    });
    const flagAlum = paper(db, "flag-alum", { status: "alumni" });
    paper(db, "der", { isDir: 0, role: "principal_investigator" });
    paper(db, "other-alum", { status: "alumni", isDir: 0 });
    paper(db, "transferred", { isDir: 0, history: true });
    paper(db, "unknown-status", { status: "unknown", history: true });
    paper(db, "candidate", { decision: null });
    paper(db, "stale", { stale: true });
    paper(db, "rejected", { decision: "rejected" });
    const manual = paper(db, "manual-nondir", { isDir: 0 });
    db.prepare("UPDATE works SET review_status='included' WHERE id=?").run(
      manual.id,
    );
    const expected = [current.id, alum.id, flagAlum.id].sort();
    for (const basis of ["publication", "discovery"]) {
      db.exec("UPDATE works SET created_at='2026-09-16 12:00:00'");
      for (const cohort of ["supported", "all", "review", "included"]) {
        const report = monthlyPublications(db, {
          month: "2026-09",
          basis,
          cohort,
        });
        assert.equal(report.scope, "dir");
        assert.deepEqual(
          report.rows.map((w) => w.id).sort(),
          ["review", "included"].includes(cohort) ? [] : expected,
        );
        assert.equal(report.counts.all, 3);
        assert.equal(report.counts.supported, 3);
        assert.equal(report.counts.review, 0);
        assert.ok(
          report.rows.every(
            (w) => w.dirAuthors.length === 1 && w.authors.length === 2,
          ),
        );
      }
    }
    const report = monthlyPublications(db, { month: "2026-09" });
    assert.equal(
      report.rows.find((w) => w.id === alum.id).authors[0].identity.role,
      "dir_alumni",
    );
    const app = createApp(db, { publicRead: true, curatorToken: "fixture" });
    // Recent publications has a narrower scope than the main Library.
    for (const work of [current, alum, flagAlum, manual]) {
      const detail = await request(app).get(`/nichd-pub/api/works/${work.id}`);
      assert.equal(detail.status, 200);
    }
    const library = await request(app).get("/nichd-pub/api/works?limit=100");
    assert.equal(library.status, 200);
    assert.equal(library.body.total, 11);
    assert.ok(library.body.items.some((w) => w.id === manual.id));
    const json = await request(app).get(
      "/nichd-pub/api/publications?month=2026-09&cohort=all&limit=1",
    );
    assert.equal(json.status, 200);
    assert.equal(json.body.total, 3);
    assert.equal(json.body.rows.length, 1);
    for (const format of ["html", "csv"]) {
      const response = await request(app).get(
        `/nichd-pub/api/publications/export?month=2026-09&cohort=all&format=${format}`,
      );
      assert.equal(response.status, 200);
      for (const id of ["current", "alum", "flag-alum"])
        assert.ok(response.text.includes(`Paper ${id}`));
      for (const id of [
        "der",
        "other-alum",
        "candidate",
        "stale",
        "rejected",
        "manual-nondir",
      ])
        assert.ok(!response.text.includes(`Paper ${id}`));
    }
    assert.equal(db.prepare("SELECT count(*) n FROM works").get().n, 11);
  } finally {
    db.close();
  }
});

test("A different linked version cannot supply a missing DIR author for the displayed version", () => {
  const db = openDb(":memory:");
  try {
    const pre = paper(db, "pre", { type: "preprint", published: "2026-01-01" });
    const journal = paper(db, "journal", { isDir: 0 });
    db.prepare(
      "INSERT OR REPLACE INTO paper_families VALUES (?, 'linked', ?, 'Fixture reviewed version')",
    ).run(pre.id, journal.id);
    db.prepare(
      "INSERT OR REPLACE INTO paper_families VALUES (?, 'linked', ?, 'Fixture reviewed version')",
    ).run(journal.id, journal.id);
    assert.equal(monthlyPublications(db, { month: "2026-01" }).total, 0);
    assert.equal(monthlyPublications(db, { month: "2026-09" }).total, 0);
    db.prepare("UPDATE works SET published='2026-01-15' WHERE id=?").run(
      journal.id,
    );
    const sameMonth = monthlyPublications(db, { month: "2026-01" });
    assert.equal(sameMonth.total, 0);
  } finally {
    db.close();
  }
});

test("a verified active DIR transferee qualifies through the permanent flag, while history alone does not", () => {
  const db = openDb(":memory:");
  try {
    const moved = paper(db, "active-move", {
      isDir: 0,
      history: true,
      status: "current",
    });
    paper(db, "history-only", { isDir: 0, history: true, status: "current" });
    recordDirAlumni(
      db,
      "active-move",
      "Verified NIH transfer",
      "2026-10-26",
      "Current non-DIR NIH unit and positive earlier SD chain",
    );
    processMetadataChanges(db, { limit: 100000 });
    const report = monthlyPublications(db, { month: "2026-09" });
    assert.deepEqual(
      report.rows.map((r) => r.id),
      [moved.id],
    );
    assert.equal(report.rows[0].authors[0].identity.dirAlum, true);
    assert.equal(report.rows[0].authors[0].identity.directoryStatus, "current");
  } finally {
    db.close();
  }
});

test("New snapshots are DIR-only; retained editions keep their original contents and title", () => {
  const db = openDb(":memory:");
  try {
    paper(db, "dir");
    paper(db, "outside", { isDir: 0 });
    const legacy = JSON.stringify({
      month: "2026-09",
      rows: [],
      generatedAt: "2026-01-01",
      total: 0,
    });
    db.prepare(
      "INSERT INTO publication_drafts VALUES ('legacy','2026-09','publication','2026-01-01',?,'legacy')",
    ).run(legacy);
    const draft = snapshotMonthlyDraft(db, "2026-09");
    const content = JSON.parse(
      db
        .prepare("SELECT content_json FROM publication_drafts WHERE id=?")
        .get(draft.id).content_json,
    );
    assert.equal(content.total, 1);
    assert.equal(content.scope, "dir");
    assert.match(reportHTML(content), /NICHD DIR publications/);
    assert.equal(
      db
        .prepare(
          "SELECT content_json FROM publication_drafts WHERE id='legacy'",
        )
        .get().content_json,
      legacy,
    );
    assert.match(reportHTML(JSON.parse(legacy)), /<h1>NICHD publications —/);
  } finally {
    db.close();
  }
});

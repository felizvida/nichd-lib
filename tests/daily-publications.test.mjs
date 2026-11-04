import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { openDb, upsertWork, setSetting, getSetting } from "../server/db.mjs";
import { createApp } from "../server/app.mjs";
import {
  localDay,
  monthlyPublications,
  snapshotMonthlyDraft,
  reportHTML,
  reportCSV,
} from "../server/publications.mjs";
import {
  dailyQueries,
  refreshDue,
  acquireRefreshLease,
  runDailyRefresh,
} from "../server/daily.mjs";
import { archiveWork } from "../server/archive.mjs";
import { archiveAvailable } from "../server/harvest.mjs";
const row = (id, date = "2026-09-15", extra = {}) => ({
  sourceId: id,
  doi: `10.1234/${id}`,
  title: `Paper ${id}`,
  published: date,
  journal: "Test journal",
  authors: [
    {
      name: "Example Person",
      orcid: "0000-0001-2345-6789",
      affiliations: ["NICHD, NIH, Bethesda"],
    },
  ],
  ...extra,
});
function publicationDb(name = "Example Person") {
  const db = openDb(":memory:");
  db.prepare(
    "INSERT INTO people(id,name,status,is_dir,source_date) VALUES ('dir',?,'current',1,'2026-01-01')",
  ).run(name);
  db.prepare("INSERT INTO aliases VALUES ('dir',?,?, 'fixture')").run(
    name,
    name.toLowerCase(),
  );
  db.exec(
    "INSERT INTO person_identity_keys VALUES ('dir','orcid','0000-0001-2345-6789','fixture','2026-01-01')",
  );
  return db;
}
test("6 a.m. Eastern follows both standard time and daylight time, not a fixed UTC hour", () => {
  assert.equal(localDay("2026-10-01T02:30:00Z"), "2026-09-30");
  assert.equal(refreshDue("2026-10-31T09:59:00Z", null), false);
  assert.equal(refreshDue("2026-10-31T10:00:00Z", null), true);
  assert.equal(refreshDue("2026-11-01T10:00:00Z", null), false);
  assert.equal(refreshDue("2026-11-01T11:00:00Z", null), true);
  assert.equal(refreshDue("2026-03-08T10:00:00Z", "2026-03-08"), false);
});
test("Daily queries combine entry/update dates with recent-publication overlap and catch up after downtime", () => {
  const q = dailyQueries("2026-10-21", "2026-09-01");
  assert.equal(q.from, "2026-08-31");
  assert.match(q.queries.europepmc, /UPDATE_DATE/);
  assert.match(q.queries.europepmc, /FIRST_IDATE/);
  assert.match(q.queries.pubmed, /\[edat\]/);
  assert.match(q.queries.pubmed, /\[mdat\]/);
  assert.ok(
    !q.queries.europepmc.includes('AFF:"Child Health and Human Development"'),
  );
  assert.equal(q.queries.biorxiv, "2026-08-31/2026-10-21");
});
test("Lease prevents overlapping refreshes and is reclaimable after expiry", () => {
  const db = openDb(":memory:");
  try {
    assert.equal(acquireRefreshLease(db, "a", 1000), true);
    assert.equal(acquireRefreshLease(db, "b", 1001), false);
    assert.equal(acquireRefreshLease(db, "b", 901001), true);
  } finally {
    db.close();
  }
});
test("Daily refresh is repeat-safe, retains abstracts, creates a monthly draft, and never archives or invokes AI", async () => {
  const db = openDb(":memory:");
  try {
    setSetting(db, "archive-policy", { paused: true });
    db.prepare(
      "INSERT INTO people(id,name,status,role,source_date) VALUES (?,?,?,?,?)",
    ).run(
      "p",
      "Example Middle Person",
      "current",
      "principal_investigator",
      "2026-10-13",
    );
    db.prepare("INSERT INTO aliases VALUES (?,?,?,?)").run(
      "p",
      "Example Middle Person",
      "example middle person",
      "fixture",
    );
    let calls = 0;
    const options = {
      now: new Date("2026-10-21T12:00:00Z"),
      enforceStorage: false,
      sleep: async () => {},
      pageFetcher: async (t) => {
        calls++;
        return {
          records: [row(t.source)],
          scanned: 1,
          expected: 1,
          cursor: "1",
          complete: true,
        };
      },
    };
    const first = await runDailyRefresh(db, options);
    assert.equal(first.status, "complete");
    assert.equal(first.newRecords, 3);
    assert.equal(first.roleReviews.reviewed, 3);
    assert.equal(first.publicationNameGaps.counts.activeVersions, 3);
    assert.equal(first.publicationNameGaps.candidates, undefined);
    assert.equal(first.publicationNameGaps.recentFromYear, 2025);
    assert.equal(first.recentCanonicalAuthorCoverage.fromYear, 2025);
    assert.equal(first.recentCanonicalAuthorCoverage.works, 3);
    assert.equal(first.recentCanonicalAuthorCoverage.candidates, undefined);
    assert.equal(
      db.prepare("SELECT count(*) n FROM authorships WHERE role='pi'").get().n,
      3,
    );
    assert.equal(first.monthlyDraft.month, "2026-09");
    assert.equal(calls, 3);
    assert.equal(
      (await runDailyRefresh(db, options)).status,
      "already_complete",
    );
    assert.equal(calls, 3);
    assert.equal(db.prepare("SELECT count(*) n FROM files").get().n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM ai_usage").get().n, 0);
  } finally {
    db.close();
  }
});
test("Failed daily pages retain their cursor and retry without replaying completed sources", async () => {
  const db = openDb(":memory:");
  try {
    let fail = true;
    const calls = [];
    const options = {
      now: new Date("2026-10-21T12:00:00Z"),
      enforceStorage: false,
      sleep: async () => {},
      pageFetcher: async (t) => {
        calls.push(t.source + ":" + t.cursor);
        if (t.source === "biorxiv" && t.cursor === "1" && fail)
          throw Error("test network failure");
        return {
          records: [row(t.source + (t.cursor || "0"))],
          scanned: 1,
          expected: t.source === "biorxiv" ? 2 : 1,
          cursor: t.cursor === "1" ? "2" : "1",
          complete: t.source !== "biorxiv" || t.cursor === "1",
        };
      },
    };
    assert.equal(
      (await runDailyRefresh(db, options)).status,
      "partial_failure",
    );
    assert.equal(
      db
        .prepare("SELECT cursor FROM update_sources WHERE source='biorxiv'")
        .get().cursor,
      "1",
    );
    assert.equal(
      db.prepare("SELECT count(*) n FROM publication_drafts").get().n,
      0,
    );
    fail = false;
    assert.equal((await runDailyRefresh(db, options)).status, "complete");
    assert.equal(calls.filter((c) => c.startsWith("pubmed")).length, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM works").get().n, 4);
  } finally {
    db.close();
  }
});
test("Postprocessing failures record their stage, clear the lease and retry completed harvests without replay", async () => {
  const db = openDb(":memory:");
  let calls = 0;
  const options = {
    now: new Date("2026-10-27T12:00:00Z"),
    enforceStorage: false,
    sleep: async () => {},
    pageFetcher: async () => {
      calls++;
      return {
        records: [],
        scanned: 0,
        expected: 0,
        cursor: "done",
        complete: true,
      };
    },
  };
  try {
    setSetting(db, "identity-resolution-policy", { enabled: true });
    for (const failureStage of [
      "identity_maintenance:inventory",
      "coverage_audit",
    ]) {
      await assert.rejects(
        runDailyRefresh(db, {
          ...options,
          onStage: (stage) => {
            if (stage === failureStage)
              throw Object.assign(
                Error(
                  "disk full https://provider.test/?api_key=secret token=secret",
                ),
                { code: "ERR_SQLITE_ERROR", errcode: 13 },
              );
          },
        }),
        /disk full/,
      );
      const run = db.prepare("SELECT * FROM update_runs").get();
      assert.equal(run.status, "failed");
      assert.ok(run.finished_at);
      const failure = JSON.parse(run.error);
      assert.equal(failure.stage, failureStage);
      assert.equal(failure.sqliteCode, 13);
      assert.ok(!run.error.includes("secret"));
      assert.equal(getSetting(db, "daily-refresh").stage, failureStage);
      assert.equal(
        db.prepare("SELECT count(*) n FROM update_lease").get().n,
        0,
      );
      assert.equal(
        db
          .prepare(
            "SELECT count(*) n FROM update_sources WHERE status='complete'",
          )
          .get().n,
        3,
      );
      assert.equal(calls, 3);
    }
    assert.equal((await runDailyRefresh(db, options)).status, "complete");
    assert.equal(calls, 3);
    assert.equal(getSetting(db, "daily-refresh").status, "complete");
    assert.equal(
      db.prepare("SELECT status FROM update_runs").get().status,
      "complete",
    );
  } finally {
    db.close();
  }
});
test("DIR publication and discovery months differ, unknown month stays unknown, and unsupported institutions are withheld", () => {
  const db = publicationDb();
  try {
    const known = upsertWork(db, row("known"), "test");
    db.prepare(
      "UPDATE works SET created_at='2026-10-01 02:30:00' WHERE id=?",
    ).run(known.id);
    upsertWork(
      db,
      row("foreign", "2026-09-11", {
        authors: [
          {
            name: "Other Person",
            affiliations: [
              "Child Health and Human Development Program, McGill University, Canada",
            ],
          },
        ],
      }),
      "test",
    );
    upsertWork(db, row("unknown", "2026"), "test");
    assert.equal(monthlyPublications(db, { month: "2026-09" }).total, 1);
    const review = monthlyPublications(db, {
      month: "2026-09",
      cohort: "review",
    });
    assert.equal(review.total, 0);
    assert.equal(
      monthlyPublications(db, { month: "2026-09", basis: "discovery" }).total,
      1,
    );
    assert.equal(
      monthlyPublications(db, { month: "2026-09" }).counts
        .withoutPublicationMonth,
      1,
    );
    assert.throws(() => monthlyPublications(db, { month: "2026-13" }), /valid/);
  } finally {
    db.close();
  }
});
test("Verified DIR authors with mixed institution and grant text qualify without accepting funding-only evidence", () => {
  const db = publicationDb("Veronica Gomez-Lobo");
  try {
    upsertWork(
      db,
      row("mixed-affiliation", "2026-08-24", {
        authors: [
          {
            name: "Veronica Gomez-Lobo",
            orcid: "0000-0001-2345-6789",
            affiliations: [
              "Eunice Kennedy Shriver National Institute of Child Health and Human Development, National Institutes of Health, NIH grant # Z1A HD0009006, Bethesda, MD",
            ],
          },
        ],
      }),
      "test",
    );
    upsertWork(
      db,
      row("funding-only", "2026-08-25", {
        authors: [
          {
            name: "Outside Author",
            affiliations: [
              "University of Example; supported by NICHD grant HD12345",
            ],
          },
        ],
      }),
      "test",
    );
    const supported = monthlyPublications(db, { month: "2026-08" });
    const review = monthlyPublications(db, {
      month: "2026-08",
      cohort: "review",
    });
    assert.equal(supported.total, 1);
    assert.match(supported.rows[0].title, /mixed-affiliation/);
    assert.equal(supported.rows[0].nichdAuthors[0], "Veronica Gomez-Lobo");
    assert.equal(review.total, 0);
  } finally {
    db.close();
  }
});
test("A paper appears once per monthly list, with its later journal version labeled rather than a new distinct paper", () => {
  const db = publicationDb();
  try {
    const pre = upsertWork(
      db,
      row("pre", "2026-01-04", {
        type: "preprint",
        raw: { published: "10.1234/final" },
      }),
      "biorxiv",
    );
    upsertWork(db, row("final", "2026-09-04"), "pubmed");
    const jan = monthlyPublications(db, { month: "2026-01" }),
      sep = monthlyPublications(db, { month: "2026-09" });
    assert.equal(jan.total, 0);
    assert.equal(sep.total, 1);
    assert.ok(sep.rows[0].versions.some((v) => v.id === pre.id));
    assert.equal(sep.rows[0].stage, "later_version");
    assert.equal(
      sep.rows[0].versions.find((v) => v.id === pre.id).doi,
      "10.1234/pre",
    );
    assert.match(
      reportHTML(sep),
      /Earlier: <a href="https:\/\/doi.org\/10.1234\/pre"/,
    );
    assert.equal(sep.rows[0].authors[0].nichdEvidence.kind, "affiliation");
    upsertWork(db, row("final", "2026-10-01"), "europepmc");
    assert.equal(monthlyPublications(db, { month: "2026-10" }).total, 0);
  } finally {
    db.close();
  }
});
test("Monthly snapshots are immutable and changed drafts become separate revisions", () => {
  const db = publicationDb();
  try {
    upsertWork(db, row("one"), "test");
    const a = snapshotMonthlyDraft(db, "2026-09");
    const original = db
      .prepare("SELECT content_json FROM publication_drafts WHERE id=?")
      .get(a.id).content_json;
    assert.equal(snapshotMonthlyDraft(db, "2026-09").id, a.id);
    upsertWork(db, row("two"), "test");
    const b = snapshotMonthlyDraft(db, "2026-09");
    assert.notEqual(a.id, b.id);
    assert.equal(
      db
        .prepare("SELECT content_json FROM publication_drafts WHERE id=?")
        .get(a.id).content_json,
      original,
    );
  } finally {
    db.close();
  }
});
test("Newsletter exports escape source HTML and spreadsheet formulas", () => {
  const db = publicationDb();
  try {
    upsertWork(db, row("one", "2026-09-12", { title: "=1+1" }), "test");
    const report = monthlyPublications(db, { month: "2026-09" });
    report.rows[0].authors[0].name = "<script>alert(1)</script>";
    assert.ok(!reportHTML(report).includes("<script>"));
    assert.match(reportHTML(report), /&lt;script&gt;/);
    assert.match(reportCSV(report), /'=1\+1/);
  } finally {
    db.close();
  }
});
test("Newsletter is minimal, role-colored, explicit about empty sections and links all earlier versions", () => {
  const report = {
    month: "2026-09",
    generatedAt: "2026-10-22T22:00:00Z",
    basis: "publication",
    cohort: "supported",
    note: "Unnecessary narrative",
    rows: [
      {
        id: "final",
        title: "The final article",
        journal: "Journal",
        published: "2026-09-04",
        stage: "later_version",
        doi: "10.1234/final",
        evidence: "Unnecessary evidence",
        authors: [
          ...[
            "pi",
            "staff_scientist",
            "trainee",
            "special_volunteer",
            "alumni",
          ].map((role) => ({
            name: role,
            identity: { status: "verified", role },
          })),
          {
            name: "Unverified person",
            identity: { status: "candidate", role: "pi" },
          },
        ],
        versions: [
          {
            id: "pre1",
            published: "2026-01-04",
            type: "preprint",
            doi: "10.1234/pre1",
          },
          {
            id: "pre2",
            published: "2026-02-04",
            type: "preprint",
            pmid: "12345",
          },
          { id: "final", published: "2026-09-04", doi: "10.1234/final" },
          { id: "future", published: "2026-10-04", doi: "10.1234/future" },
        ],
      },
    ],
  };
  const output = reportHTML(report);
  assert.match(output, /<h1>NICHD publications — 2026-09<\/h1>/);
  assert.match(output, /<title>NICHD publications 2026-09<\/title>/);
  assert.doesNotMatch(output, /NICHD DIR/);
  assert.match(output, /Generated 2026-10-22T22:00:00Z/);
  assert.equal(output.match(/None this month\./g).length, 2);
  for (const role of [
    "pi",
    "staff_scientist",
    "trainee",
    "special_volunteer",
    "alumni",
  ])
    assert.match(output, new RegExp(`class="nichd-role-${role}"`));
  assert.match(output, /https:\/\/doi.org\/10.1234\/pre1/);
  assert.match(output, /https:\/\/pubmed.ncbi.nlm.nih.gov\/12345\//);
  assert.doesNotMatch(
    output,
    /Unnecessary|NICHD reported|cohort|Draft|future|>Unverified person<\/span>/,
  );
  assert.equal((output.match(/class="nichd-role-pi"/g) || []).length, 1);
  assert.equal(
    (reportHTML({ ...report, rows: [] }).match(/None this month\./g) || [])
      .length,
    3,
  );
});
test("Monthly reading/exports are public internally, while saving immutable drafts is curator-only", async () => {
  const db = publicationDb();
  try {
    upsertWork(db, row("one"), "test");
    const app = createApp(db, {
      accessToken: "reader",
      curatorToken: "curator",
      publicRead: true,
    });
    assert.equal(
      (await request(app).get("/nichd-pub/api/publications?month=2026-09")).body
        .total,
      1,
    );
    assert.equal(
      (await request(app).get("/nichd-pub/api/publications?month=bad")).status,
      400,
    );
    assert.equal(
      (
        await request(app).get(
          "/nichd-pub/api/publications/export?month=2026-09&format=csv",
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await request(app)
          .post("/nichd-pub/api/publications/snapshot")
          .send({ month: "2026-09" })
      ).status,
      403,
    );
    const saved = await request(app)
      .post("/nichd-pub/api/publications/snapshot")
      .set("Authorization", "Bearer curator")
      .send({ month: "2026-09" });
    assert.equal(saved.status, 200);
    for (const path of [
      "/nichd-pub/api/publications/export?month=2026-09&format=html",
      `/nichd-pub/api/publications/drafts/${saved.body.id}`,
    ]) {
      const response = await request(app).get(path);
      assert.equal(response.status, 200);
      assert.match(response.text, /<h1>NICHD DIR publications — 2026-09<\/h1>/);
      assert.match(
        response.text,
        /<title>NICHD DIR publications 2026-09<\/title>/,
      );
    }
  } finally {
    db.close();
  }
});
test("Owner's full-text pause is enforced before any new archive request", async () => {
  const db = openDb(":memory:");
  try {
    const work = upsertWork(
      db,
      row("one", "2026-09-01", { oa: true, pmcid: "PMC123" }),
      "test",
    );
    setSetting(db, "archive-policy", { paused: true });
    await assert.rejects(archiveWork(db, work.id), /paused by owner/);
    assert.equal((await archiveAvailable(db)).paused, true);
    assert.equal(db.prepare("SELECT count(*) n FROM files").get().n, 0);
  } finally {
    db.close();
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import {
  openDb,
  upsertWork,
  publicWork,
  publicWorks,
  normalizeName,
} from "../server/db.mjs";
import { indexFunding } from "../server/funding.mjs";
import { isNichdAffiliation } from "../server/metadata-utils.mjs";

// The former per-paper presentation, kept here as the reference the batched
// page presenter must reproduce exactly.
function legacyPublicWork(db, row) {
  const { authors, topics, ...rest } = row;
  const identities = db
    .prepare(
      "SELECT position,identity_json FROM metadata_author_facts WHERE work_id=?",
    )
    .all(row.id);
  const candidates = db
    .prepare(
      "SELECT author_name,person_id FROM matches WHERE work_id=? AND status!='rejected'",
    )
    .all(row.id);
  const fundingRows = db
    .prepare(
      "SELECT source,source_id,award_id,evidence FROM paper_funding_evidence WHERE work_id=? ORDER BY source,award_id",
    )
    .all(row.id);
  return {
    ...rest,
    authors: JSON.parse(authors).map((a, position) => ({
      name: a.name,
      position,
      affiliated: (a.affiliations || []).some(isNichdAffiliation),
      candidate: candidates.some(
        (m) => normalizeName(m.author_name) === normalizeName(a.name),
      ),
      identityStatus:
        identities.find((f) => f.position === position) &&
        JSON.parse(
          identities.find((f) => f.position === position).identity_json,
        ).status,
    })),
    topics: JSON.parse(topics),
    funding: { nichdFunded: fundingRows.length > 0, evidence: fundingRows },
    files: db
      .prepare(
        "SELECT id,media_type,license,version,downloaded_at FROM files WHERE work_id=?",
      )
      .all(row.id),
    sources: db
      .prepare("SELECT DISTINCT source FROM observations WHERE work_id=?")
      .all(row.id)
      .map((x) => x.source),
    paperId:
      db
        .prepare("SELECT family_id FROM paper_families WHERE work_id=?")
        .get(row.id)?.family_id || `paper:${row.id}`,
    versions: db
      .prepare(
        "SELECT w.id,w.title,w.type,w.journal,w.published,w.doi,EXISTS(SELECT 1 FROM files x WHERE x.work_id=w.id) has_local FROM paper_families f JOIN works w ON w.id=f.work_id WHERE f.family_id=(SELECT family_id FROM paper_families WHERE work_id=?) AND w.review_status!='excluded' ORDER BY CASE WHEN w.id=f.canonical_work_id THEN 0 ELSE 1 END,w.published DESC",
      )
      .all(row.id),
  };
}

function seed(db) {
  db.prepare(
    "INSERT INTO people(id,name,status,role,source_date) VALUES (?,?,?,?,?)",
  ).run("p1", "Jane Doe", "current", "principal_investigator", "2026-10-13");
  db.prepare("INSERT INTO aliases VALUES (?,?,?,?)").run(
    "p1",
    "Jane Doe",
    normalizeName("Jane Doe"),
    "synthetic",
  );
  const pre = upsertWork(
    db,
    {
      doi: "10.1101/example",
      title: "Original title",
      type: "preprint",
      published: "2020-01-01",
      authors: [{ name: "Jane Doe" }, { name: "Sam Other" }],
      raw: { published: "10.1234/journal", category: "cell biology" },
    },
    "biorxiv",
  );
  const journal = upsertWork(
    db,
    {
      doi: "10.1234/journal",
      title: "Revised title",
      type: "article",
      journal: "Example journal",
      published: "2021-01-01",
      abstract: "Studying placental development in human cells.",
      authors: [
        { name: "Jane Doe", affiliations: ["NICHD, NIH, Bethesda"] },
        { name: "Sam Other" },
      ],
      topics: ["Placenta"],
    },
    "pubmed",
  );
  // A second source for the same journal article yields a second observation.
  upsertWork(
    db,
    {
      doi: "10.1234/journal",
      title: "Revised title",
      journal: "Example journal",
      published: "2021-01-01",
      authors: [{ name: "Jane Doe" }, { name: "Sam Other" }],
    },
    "europepmc",
  );
  const single = upsertWork(
    db,
    {
      sourceId: "solo",
      title: "Standalone paper",
      published: "2022-05-01",
      authors: [{ name: "Alex Solo" }],
    },
    "test",
  );
  db.prepare("INSERT INTO files VALUES (?,?,?,?,?,?,?,?,?)").run(
    "file-pre",
    pre.id,
    "fulltext/pre.xml",
    "b".repeat(64),
    "application/xml",
    "https://example.org/pre",
    "cc-by",
    "1",
    "2026-01-01T00:00:00Z",
  );
  db.prepare("INSERT INTO files VALUES (?,?,?,?,?,?,?,?,?)").run(
    "file-pre-2",
    pre.id,
    "fulltext/pre-2.xml",
    "a".repeat(64),
    "application/xml",
    "https://example.org/pre-2",
    "cc-by",
    "2",
    "2026-01-02T00:00:00Z",
  );
  indexFunding(db, journal.id, "pubmed", "1", [
    { funder: "NICHD", awardId: "R01 HD000001", evidence: "R01 HD000001" },
    { funder: "NICHD", awardId: "F32 HD000002", evidence: "F32 HD000002" },
  ]);
  return { pre, journal, single };
}

test("The page presenter reproduces the per-paper presentation for every paper in one pass", () => {
  const db = openDb(":memory:");
  try {
    const { pre, journal, single } = seed(db);
    const rows = db
      .prepare("SELECT * FROM works ORDER BY published DESC")
      .all();
    assert.equal(rows.length, 3);
    const page = publicWorks(db, rows);
    assert.deepEqual(
      page.map((p) => p.id),
      rows.map((r) => r.id),
    );
    for (const [index, row] of rows.entries()) {
      // Driver rows have a null prototype; compare the serialized shape.
      const plain = (value) => JSON.parse(JSON.stringify(value));
      const expected = plain(legacyPublicWork(db, row)),
        actual = plain(page[index]);
      assert.deepEqual(actual.files, expected.files);
      assert.deepEqual(actual.sources, expected.sources);
      assert.deepEqual(actual.versions, expected.versions);
      assert.deepEqual(actual.funding, expected.funding);
      assert.deepEqual(actual.topics, expected.topics);
      assert.equal(actual.paperId, expected.paperId);
      assert.deepEqual(
        actual.authors.map((a) => ({
          name: a.name,
          position: a.position,
          affiliated: a.nichdEvidence?.kind === "affiliation",
          candidate: a.nichdEvidence?.kind === "directory_candidate",
          identityStatus: a.identity.status,
        })),
        expected.authors.map((a) => ({
          ...a,
          candidate:
            a.candidate && !a.affiliated && a.identityStatus !== "verified",
        })),
      );
      assert.deepEqual(actual, plain(publicWork(db, row)));
      assert.equal("authors" in actual && Array.isArray(actual.authors), true);
      assert.equal(typeof actual.title, "string");
    }
    const journalPage = page.find((p) => p.id === journal.id);
    assert.equal(journalPage.sources.length, 2);
    assert.equal(journalPage.versions.length, 2);
    assert.equal(journalPage.versions[0].id, journal.id);
    assert.equal(journalPage.versions[1].has_local, 1);
    assert.equal(journalPage.funding.evidence.length, 2);
    assert.equal(journalPage.funding.evidence[0].award_id, "F32 HD000002");
    assert.equal(journalPage.authors[0].nichdEvidence.kind, "affiliation");
    const prePage = page.find((p) => p.id === pre.id);
    assert.equal(prePage.files.length, 2);
    assert.equal(prePage.paperId, journalPage.paperId);
    const solo = page.find((p) => p.id === single.id);
    assert.deepEqual(
      solo.versions.map((v) => v.id),
      [single.id],
    );
    assert.deepEqual(solo.files, []);
    assert.equal(solo.funding.nichdFunded, false);
    assert.equal(solo.authors[0].identity.status, "unresolved");
  } finally {
    db.close();
  }
});

test("The page presenter keeps request order, repeats and gaps without mixing papers", () => {
  const db = openDb(":memory:");
  try {
    const { pre, journal, single } = seed(db);
    const get = db.prepare("SELECT * FROM works WHERE id=?");
    const page = publicWorks(db, [
      get.get(single.id),
      null,
      get.get(journal.id),
      get.get(single.id),
      undefined,
      get.get(pre.id),
    ]);
    assert.deepEqual(
      page.map((p) => p.id),
      [single.id, journal.id, single.id, pre.id],
    );
    assert.deepEqual(page[0], page[2]);
    assert.deepEqual(page[0].sources, ["test"]);
    assert.deepEqual(page[3].sources, ["biorxiv"]);
    assert.deepEqual(publicWorks(db, []), []);
    assert.equal(publicWork(db, null), null);
  } finally {
    db.close();
  }
});

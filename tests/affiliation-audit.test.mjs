import test from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../server/db.mjs";
import { indexAuthors } from "../server/knowledge.mjs";
import {
  applyAffiliationAudit,
  buildAffiliationAudit,
} from "../server/audit-affiliations.mjs";

const nichd =
  "National Institute of Child Health and Human Development, National Institutes of Health, Bethesda, Maryland";

function addWork(db, id, authors, status = "candidate") {
  db.prepare(
    "INSERT INTO works(id,title,authors,review_status) VALUES (?,?,?,?)",
  ).run(id, id, JSON.stringify(authors), status);
  db.prepare("INSERT INTO paper_families VALUES (?,?,?,?)").run(
    id,
    `family:${id}`,
    id,
    "fixture",
  );
  indexAuthors(db, id, authors);
}

test("affiliation audit excludes only complete, affirmative non-NICHD evidence", () => {
  const db = openDb(":memory:");
  try {
    addWork(db, "foreign", [
      { name: "Outside Author", affiliations: ["Other University"] },
    ]);
    addWork(db, "nichd", [
      { name: "NICHD Author", affiliations: [nichd] },
      { name: "Collaborator", affiliations: ["Other University"] },
    ]);
    addWork(db, "partial", [
      { name: "Known Author", affiliations: ["Other University"] },
      { name: "Unknown Author", affiliations: [] },
    ]);
    addWork(db, "included", [
      { name: "Curated Author", affiliations: ["Other University"] },
    ], "included");

    const audit = buildAffiliationAudit(db);
    assert.equal(audit.summary.scannedManifestations, 4);
    assert.equal(audit.summary.excludeManifestations, 1);
    assert.equal(audit.summary.retainManifestations, 2);
    assert.equal(audit.summary.unresolvedManifestations, 1);
    assert.equal(
      audit.decisions.find((item) => item.members[0].workId === "foreign")
        .decision,
      "exclude",
    );

    assert.deepEqual(applyAffiliationAudit(db, audit), {
      excluded: 1,
      prunedSemanticDocuments: 0,
    });
    assert.equal(
      db.prepare("SELECT review_status FROM works WHERE id='foreign'").get()
        .review_status,
      "excluded",
    );
    assert.equal(
      db.prepare("SELECT review_status FROM works WHERE id='partial'").get()
        .review_status,
      "candidate",
    );
    assert.equal(
      db
        .prepare(
          "SELECT count(*) n FROM exceptions WHERE kind='non_nichd_affiliation'",
        )
        .get().n,
      1,
    );
  } finally {
    db.close();
  }
});

test("family support protects every manifestation from exclusion", () => {
  const db = openDb(":memory:");
  try {
    addWork(db, "version-a", [
      { name: "Outside Author", affiliations: ["Other University"] },
    ]);
    addWork(db, "version-b", [
      { name: "NICHD Author", affiliations: [nichd] },
    ]);
    db.prepare(
      "UPDATE paper_families SET family_id='family:shared',canonical_work_id='version-b' WHERE work_id IN ('version-a','version-b')",
    ).run();

    const audit = buildAffiliationAudit(db);
    assert.equal(audit.summary.scannedFamilies, 1);
    assert.equal(audit.summary.retainManifestations, 2);
    assert.equal(audit.summary.excludeManifestations, 0);
  } finally {
    db.close();
  }
});

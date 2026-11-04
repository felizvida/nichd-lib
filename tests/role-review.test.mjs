import test from "node:test";
import assert from "node:assert/strict";
import { openDb, setSetting } from "../server/db.mjs";
import { indexAuthors } from "../server/knowledge.mjs";
import { CLUSTER_LABELS } from "../server/role-clusters.mjs";
import {
  buildCorroboratedIdentityRepair,
  applyCorroboratedIdentityRepair,
  authorResolutionCoverage,
} from "../server/coauthor-metadata.mjs";
import {
  applyRoleReviewPlan,
  buildRoleReviewPlan,
  roleCoverage,
} from "../server/review-role-identities.mjs";

const nichd =
  "National Institute of Child Health and Human Development, National Institutes of Health, Bethesda, Maryland";

test("identity reviews cover every current cluster and preserve unrelated coauthor rows", () => {
  const db = openDb(":memory:");
  try {
    setSetting(db, "directory", { asOf: "2026-10-13" });
    setSetting(db, "directory-role-clusters", { asOf: "2026-10-26" });
    const authors = [];
    for (const [i, group] of Object.keys(CLUSTER_LABELS).entries()) {
      const id = `person-${i}`,
        name = `Expanded Researcher ${String.fromCharCode(65 + i)}son`;
      db.prepare(
        "INSERT INTO people(id,name,status,role,source_date) VALUES (?,?,'current','staff','2026-10-26')",
      ).run(id, name);
      db.prepare("INSERT INTO aliases VALUES (?,?,?,'fixture')").run(
        id,
        name,
        name.toLowerCase(),
      );
      db.prepare(
        "INSERT INTO person_research_role_groups VALUES (?,?,'fixture','2026-10-26','Reviewed cluster')",
      ).run(id, group);
      authors.push({ name, affiliations: [nichd] });
    }
    authors.push({
      name: "External Coauthor",
      affiliations: ["Another university"],
    });
    db.prepare(
      "INSERT INTO works(id,title,authors,review_status) VALUES ('clusters','Clusters',?,'candidate')",
    ).run(JSON.stringify(authors));
    indexAuthors(db, "clusters", authors);
    // A source-independent historical coauthor row must not be reindexed as a
    // side effect of resolving another author on the same paper.
    db.prepare(
      "UPDATE authorships SET basis='Retained coauthor evidence' WHERE work_id='clusters' AND position=?",
    ).run(authors.length - 1);
    const other = db
      .prepare(
        "SELECT * FROM authorships WHERE work_id='clusters' AND position=?",
      )
      .get(authors.length - 1);
    const plan = buildRoleReviewPlan(db);
    assert.equal(plan.plan.length, Object.keys(CLUSTER_LABELS).length);
    assert.equal(plan.directoryAsOf, "2026-10-26");
    assert.deepEqual(
      new Set(plan.plan.map((row) => row.role)),
      new Set(Object.keys(CLUSTER_LABELS)),
    );
    applyRoleReviewPlan(db, plan);
    assert.deepEqual(
      db
        .prepare(
          "SELECT * FROM authorships WHERE work_id='clusters' AND position=?",
        )
        .get(authors.length - 1),
      other,
    );
    assert.equal(buildRoleReviewPlan(db).plan.length, 0);
  } finally {
    db.close();
  }
});

test("a role identity plan is rejected when source affiliation changes", () => {
  const db = openDb(":memory:");
  try {
    db.exec(
      "INSERT INTO people(id,name,status,role,source_date) VALUES ('p','Alex Researcher','current','staff_scientist','2026-10-26'); INSERT INTO aliases VALUES ('p','Alex Researcher','alex researcher','fixture')",
    );
    const authors = [{ name: "Alex Researcher", affiliations: [nichd] }];
    db.prepare("INSERT INTO works(id,title,authors) VALUES ('w','Work',?)").run(
      JSON.stringify(authors),
    );
    indexAuthors(db, "w", authors);
    const plan = buildRoleReviewPlan(db);
    assert.equal(plan.plan.length, 1);
    authors[0].affiliations = ["Other university"];
    db.prepare("UPDATE works SET authors=? WHERE id='w'").run(
      JSON.stringify(authors),
    );
    assert.throws(
      () => applyRoleReviewPlan(db, plan),
      /stale_role_identity_plan/,
    );
    assert.equal(
      db.prepare("SELECT count(*) n FROM identity_reviews").get().n,
      0,
    );
  } finally {
    db.close();
  }
});

test("known conflicting ORCIDs and repeated NICHD author names remain unresolved", () => {
  const db = openDb(":memory:");
  try {
    db.exec(
      "INSERT INTO people(id,name,status,role,source_date) VALUES ('p','Alex Researcher','current','staff_scientist','2026-10-26'); INSERT INTO aliases VALUES ('p','Alex Researcher','alex researcher','fixture'); INSERT INTO person_identity_keys VALUES ('p','orcid','0000-0002-1825-0097','fixture','2026-10-26')",
    );
    for (const [id, authors] of [
      [
        "conflict",
        [
          {
            name: "Alex Researcher",
            orcid: "0000-0001-5109-3700",
            affiliations: [nichd],
          },
        ],
      ],
      [
        "repeat",
        [
          { name: "Alex Researcher", affiliations: [nichd] },
          { name: "Alex Researcher", affiliations: [nichd] },
        ],
      ],
    ]) {
      db.prepare("INSERT INTO works(id,title,authors) VALUES (?,?,?)").run(
        id,
        id,
        JSON.stringify(authors),
      );
      indexAuthors(db, id, authors);
    }
    const plan = buildRoleReviewPlan(db);
    assert.equal(plan.plan.length, 0);
    assert.equal(plan.counts.conflictingIdentity, 1);
    assert.equal(plan.counts.repeatedPersonOnWork, 2);
  } finally {
    db.close();
  }
});

test("Explicit cached special-volunteer title gains a role through the existing whole-corpus evidence rule", () => {
  const db = openDb(":memory:");
  try {
    db.prepare(
      "INSERT INTO people(id,name,status,role,source_date) VALUES ('sv','Vera Volunteer','current','other','2026-10-13')",
    ).run();
    db.prepare(
      "INSERT INTO aliases VALUES ('sv','Vera Volunteer','vera volunteer','fixture')",
    ).run();
    db.prepare(
      "INSERT INTO person_role_claims VALUES ('sv','other','Special Volunteer (Senior Investigator)','fixture','2026-10-13',NULL,NULL)",
    ).run();
    for (const [id, author] of [
      ["supported", { name: "Vera Volunteer", affiliations: [nichd] }],
      ["name-only", { name: "Vera Volunteer" }],
      ["initials", { name: "V Volunteer", affiliations: [nichd] }],
    ]) {
      db.prepare(
        "INSERT INTO works(id,title,authors,review_status) VALUES (?,?,?,'candidate')",
      ).run(id, id, JSON.stringify([author]));
      indexAuthors(db, id, [author]);
    }
    const plan = buildCorroboratedIdentityRepair(db);
    assert.equal(plan.candidateWorks, 1);
    assert.equal(plan.roles.plan[0].role, "special_volunteer");
    applyCorroboratedIdentityRepair(db, plan);
    assert.equal(
      db.prepare("SELECT role FROM authorships WHERE work_id='supported'").get()
        .role,
      "special_volunteer",
    );
    assert.equal(authorResolutionCoverage(db).knownRole, 1);
    assert.equal(buildCorroboratedIdentityRepair(db).candidateWorks, 0);
    assert.equal(
      db.prepare("SELECT role FROM people WHERE id='sv'").get().role,
      "other",
    );
  } finally {
    db.close();
  }
});

test("database-wide role review requires per-author affiliation, one full-name match, and a recognized role", () => {
  const db = openDb(":memory:");
  try {
    setSetting(db, "directory", { asOf: "2026-10-13" });
    db.prepare("INSERT INTO people VALUES (?,?,?,?,?,?,?,?,?,?)").run(
      "person:pi",
      "Pat Investigator",
      "pat",
      "current",
      "principal_investigator",
      1,
      1,
      null,
      "2026-10-13",
      "2026-10-13",
    );
    db.prepare("INSERT INTO people VALUES (?,?,?,?,?,?,?,?,?,?)").run(
      "person:unknown",
      "Uma Unknown",
      "uma",
      "current",
      "staff",
      0,
      1,
      null,
      "2026-10-13",
      "2026-10-13",
    );
    for (const [personId, name] of [
      ["person:pi", "Pat Investigator"],
      ["person:unknown", "Uma Unknown"],
    ])
      db.prepare("INSERT INTO aliases VALUES (?,?,?,?)").run(
        personId,
        name,
        name.toLowerCase(),
        "fixture",
      );
    const authors = [
      { name: "Pat Investigator", affiliations: [nichd] },
      { name: "Uma Unknown", affiliations: [nichd] },
      { name: "Outside Author", affiliations: ["Other university"] },
      { name: "P Investigator", affiliations: [nichd] },
    ];
    db.prepare(
      "INSERT INTO works(id,title,authors,review_status) VALUES (?,?,?,'candidate')",
    ).run("work", "Role review", JSON.stringify(authors));
    indexAuthors(db, "work", authors);

    const plan = buildRoleReviewPlan(db);
    assert.equal(plan.counts.eligible, 1);
    assert.equal(plan.counts.unrecognizedRole, 1);
    assert.equal(plan.counts.incompleteNames, 1);
    assert.deepEqual(
      plan.plan.map((x) => [x.authorName, x.role]),
      [["Pat Investigator", "pi"]],
    );
    assert.match(plan.plan[0].basis, /not the role at publication/);

    assert.deepEqual(applyRoleReviewPlan(db, plan), {
      reviewed: 1,
      touchedWorks: 1,
    });
    const coverage = roleCoverage(db);
    assert.equal(coverage.roleOccurrences, 1);
    assert.equal(coverage.rolePapers, 1);
    assert.equal(coverage.affiliationOccurrences, 3);
    assert.equal(coverage.unresolvedAffiliationOccurrences, 2);
    assert.equal(buildRoleReviewPlan(db).counts.alreadyVerified, 1);
  } finally {
    db.close();
  }
});

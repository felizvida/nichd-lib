import test from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../server/db.mjs";
import {
  compatibleFullName,
  directoryNameMatcher,
  compatibleDirectoryName,
  cachedDirectoryNameMatcher,
  printedAuthorParts,
} from "../server/author-names.mjs";
import {
  buildRoleReviewPlan,
  applyRoleReviewPlan,
} from "../server/review-role-identities.mjs";

test("spaced trailing degrees are credentials while surname-first author initials stay restrictive", () => {
  for (const name of [
    "Yun-Bo Shi, PH. D.",
    "Yun-Bo Shi, Ph.D.",
    "Yun-Bo Shi, M. D.",
  ])
    assert.equal(compatibleDirectoryName("Yun-Bo Shi", name), true, name);
  assert.equal(printedAuthorParts("Shi, YB").surname, "shi");
  assert.deepEqual(printedAuthorParts("Shi, YB").given, ["y", "b"]);
  assert.equal(compatibleDirectoryName("Shi, YB", "Yun-Bo Shi, PH. D."), false);
  assert.equal(
    compatibleDirectoryName("Yun-Bo Shi", "Yun-Bo Wu, PH. D."),
    false,
  );
});

test("directory comparison handles omitted middle names and explicit hyphens without accepting contradictory names", () => {
  for (const [a, b] of [
    ["Laverne G Mensah", "Laverne Elspeth Gibson Mensah"],
    ["Ella X Examplefield", "Ella Xena Lea Examplefield"],
    ["Audrey J Breckenridge", "Audrey Jane Tufts Breckenridge"],
    ["Laura J S Lopes", "Laura Joana Silva Lopes"],
    ["Jia-Hua Hu", "Jiahua Hu"],
    ["Alex Gomez-Lopez", "Alex GomezLopez"],
  ])
    assert.equal(compatibleDirectoryName(a, b), true, `${a} / ${b}`);
  for (const [a, b] of [
    ["Riley S Dawson", "Riley K Dawson"],
    ["Dave Clark", "David Johannes Clark"],
    ["David James Clark", "David Johannes Clark"],
    ["John Brian Alan Smith", "John Alan Brian Smith"],
    ["L G Mensah", "Laverne Elspeth Gibson Mensah"],
    ["Jia-Hua Hu", "Jia-Hua Wu"],
  ])
    assert.equal(compatibleDirectoryName(a, b), false, `${a} / ${b}`);
  assert.equal(
    compatibleFullName("Laverne G Mensah", "Laverne Elspeth Gibson Mensah"),
    false,
    "citation-list comparison remains strict",
  );
});

test("directory matcher preserves full-roster collision guards and invalidates cached names on updates", () => {
  const db = openDb(":memory:");
  try {
    db.exec(
      "INSERT INTO people(id,name,status,source_date) VALUES ('p','Ella Xena Lea Examplefield','current','2026-10-26');INSERT INTO aliases VALUES ('p','Ella Xena Lea Examplefield','ella xena lea examplefield','fixture')",
    );
    assert.deepEqual(cachedDirectoryNameMatcher(db)("Ella X Examplefield"), [
      { person_id: "p" },
    ]);
    db.exec(
      "INSERT INTO directory_name_guards VALUES ('q','Ella Xenia Examplefield','Ella Xenia Examplefield','full-roster','2026-10-26','namesake')",
    );
    assert.equal(cachedDirectoryNameMatcher(db)("Ella X Examplefield").length, 2);
    assert.deepEqual(cachedDirectoryNameMatcher(db)("Ella Xena Examplefield"), [
      { person_id: "p" },
    ]);
    db.exec("UPDATE people SET name='Ella Y Examplefield' WHERE id='p'");
    assert.deepEqual(cachedDirectoryNameMatcher(db)("Ella Xena Examplefield"), []);
  } finally {
    db.close();
  }
});

test("full-roster alternatives block subset-only uniqueness without importing another person", () => {
  const db = openDb(":memory:");
  try {
    db.exec(
      "INSERT INTO people(id,name,status,role,source_date) VALUES ('p','Wesley Kieran Exampleford','current','staff_scientist','2026-10-26'); INSERT INTO aliases VALUES ('p','Wesley Kieran Exampleford','wesley kieran exampleford','fixture'); INSERT INTO directory_name_guards VALUES ('outside','Wesley K Exampleford','Wesley Kendall Exampleford','full-roster','2026-10-26','Potential namesake outside the library subset')",
    );
    assert.equal(directoryNameMatcher(db)("Wesley K Exampleford").length, 2);
    assert.deepEqual(directoryNameMatcher(db)("Wesley Kieran Exampleford"), [
      { person_id: "p" },
    ]);
    assert.equal(db.prepare("SELECT count(*) n FROM people").get().n, 1);
  } finally {
    db.close();
  }
});

test("expanded first/surname matching accepts middle initials but rejects conflicts and initials-only names", () => {
  assert.equal(compatibleFullName("Parker J Benson", "Parker James Benson"), true);
  assert.equal(compatibleFullName("Parker Benson", "Parker James Benson"), true);
  assert.equal(
    compatibleFullName("Parker A Benson", "Parker James Benson"),
    false,
  );
  assert.equal(compatibleFullName("P J Benson", "Parker James Benson"), false);
  assert.equal(compatibleFullName("Benson PJ", "Parker James Benson"), false);
});

test("middle-initial review repairs all supported occurrences while preserving ambiguous people and conflicting reviews", () => {
  const db = openDb(":memory:");
  try {
    db.prepare(
      "INSERT INTO people(id,name,status,role,source_date) VALUES (?,?,?,?,?)",
    ).run(
      "p",
      "Parker James Benson",
      "current",
      "senior_investigator",
      "2026-10-13",
    );
    for (const name of ["Parker James Benson", "Parker Benson"])
      db.prepare("INSERT INTO aliases VALUES (?,?,?,?)").run(
        "p",
        name,
        name.toLowerCase(),
        "fixture",
      );
    const authors = [
      { name: "Parker J Benson", affiliations: ["NICHD, NIH"] },
      { name: "Parker A Benson", affiliations: ["NICHD, NIH"] },
      { name: "Parker J Benson", affiliations: ["Other University"] },
    ];
    db.prepare("INSERT INTO works(id,title,authors) VALUES (?,?,?)").run(
      "w",
      "Fixture",
      JSON.stringify(authors),
    );
    assert.deepEqual(directoryNameMatcher(db)("Parker A Benson"), []);
    let plan = buildRoleReviewPlan(db);
    assert.equal(plan.plan.length, 1);
    assert.equal(plan.plan[0].personId, "p");
    applyRoleReviewPlan(db, plan);
    assert.equal(
      db
        .prepare("SELECT role FROM authorships WHERE work_id=? AND position=0")
        .get("w").role,
      "pi",
    );
    assert.equal(buildRoleReviewPlan(db).plan.length, 0);
    db.prepare(
      "INSERT INTO people(id,name,status,role,source_date) VALUES (?,?,?,?,?)",
    ).run(
      "q",
      "Parker John Benson",
      "current",
      "senior_investigator",
      "2026-10-13",
    );
    db.prepare("INSERT INTO aliases VALUES (?,?,?,?)").run(
      "q",
      "Parker John Benson",
      "parker john benson",
      "fixture",
    );
    assert.equal(directoryNameMatcher(db)("Parker J Benson").length, 2);
    plan = buildRoleReviewPlan(db);
    assert.equal(plan.counts.ambiguousDirectoryMatch, 1);
    assert.equal(plan.plan.length, 0);
  } finally {
    db.close();
  }
});

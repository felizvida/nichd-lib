import test from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../server/db.mjs";
import { authorFingerprint, indexAuthors } from "../server/knowledge.mjs";
import {
  buildInitialIdentityPlan,
  applyInitialIdentityPlan,
  alignIdentityMetadata,
} from "../server/review-initial-identities.mjs";
const aff = "National Institute of Child Health and Human Development, NIH";
const orcid = "0000-0002-1825-0097";
function fixture() {
  const db = openDb(":memory:");
  db.exec(
    "INSERT INTO people(id,name,status,role,is_pi,source_date) VALUES ('p','Alex Researcher','current','principal_investigator',1,'2026-10-26');INSERT INTO aliases VALUES ('p','Alex Researcher','alex researcher','fixture'); INSERT INTO person_research_role_groups VALUES ('p','pi','fixture','2026-10-26','PI')",
  );
  const add = (id, authors, doi = "10.1234/" + id) => {
    db.prepare(
      "INSERT INTO works(id,title,doi,authors,review_status) VALUES (?,'Exact title',?,?,'candidate')",
    ).run(id, doi, JSON.stringify(authors));
    indexAuthors(db, id, authors);
  };
  for (const id of ["a", "b"]) {
    const author = { name: "Alex Researcher", orcid, affiliations: [aff] };
    add(id, [author]);
    db.prepare(
      "INSERT INTO identity_reviews VALUES (?,0,'p','verified','Expanded-name and individual NICHD affiliation review','2026-10-26')",
    ).run(id);
    db.prepare("INSERT INTO identity_review_bindings VALUES (?,0,?)").run(
      id,
      authorFingerprint(author),
    );
    indexAuthors(db, id, [author]);
  }
  return { db, add };
}
test("two independent reviewed papers resolve initials and preserve source and unrelated coauthors", () => {
  const { db, add } = fixture();
  try {
    const authors = [
      { name: "A Researcher", orcid, affiliations: [aff] },
      { name: "External Author", affiliations: ["University"] },
    ];
    add("target", authors);
    const before = db
      .prepare(
        "SELECT * FROM authorships WHERE work_id='target' AND position=1",
      )
      .get();
    const source = db
      .prepare("SELECT authors FROM works WHERE id='target'")
      .get();
    const plan = buildInitialIdentityPlan(db);
    assert.equal(plan.plan.length, 1);
    assert.equal(plan.plan[0].role, "pi");
    applyInitialIdentityPlan(db, plan);
    assert.deepEqual(
      db
        .prepare(
          "SELECT * FROM authorships WHERE work_id='target' AND position=1",
        )
        .get(),
      before,
    );
    assert.deepEqual(
      db.prepare("SELECT authors FROM works WHERE id='target'").get(),
      source,
    );
    assert.equal(buildInitialIdentityPlan(db).plan.length, 0);
  } finally {
    db.close();
  }
});
test("one paper twice, ORCID conflicts, stale bindings and rejected targets cannot teach or overwrite identity", () => {
  for (const variant of ["duplicate-doi", "stale", "conflict", "rejected"]) {
    const { db, add } = fixture();
    try {
      add("target", [{ name: "A Researcher", orcid, affiliations: [aff] }]);
      if (variant === "duplicate-doi")
        db.exec("UPDATE works SET doi='10.1234/a' WHERE id='b'");
      if (variant === "stale")
        db.exec(
          "UPDATE identity_review_bindings SET author_fingerprint='stale' WHERE work_id='b'",
        );
      if (variant === "conflict")
        db.exec(
          "INSERT INTO person_identity_keys VALUES ('p','orcid','0000-0001-5109-3700','fixture','2026-10-26')",
        );
      if (variant === "rejected")
        db.exec(
          "INSERT INTO identity_reviews VALUES ('target',0,NULL,'rejected','Do not link','2026-10-26')",
        );
      assert.equal(buildInitialIdentityPlan(db).plan.length, 0, variant);
    } finally {
      db.close();
    }
  }
});
test("same DOI full metadata corroborates initials, with stale plan and ambiguity guards", () => {
  const { db, add } = fixture();
  try {
    add("target", [{ name: "A Researcher", affiliations: [aff] }]);
    const fact = {
      workId: "target",
      metadata: {
        source: "europepmc-author-metadata",
        doi: "10.1234/target",
        title: "Exact title",
        authors: [{ name: "Alex Researcher", affiliations: [aff] }],
      },
    };
    const plan = buildInitialIdentityPlan(db, { metadata: [fact] });
    assert.equal(plan.plan.length, 1);
    assert.throws(
      () => applyInitialIdentityPlan(db, plan),
      /stale_initial_identity_plan/,
    );
    const work = db.prepare("SELECT * FROM works WHERE id='target'").get();
    assert.throws(
      () =>
        alignIdentityMetadata(work, { ...fact.metadata, doi: "10.1234/other" }),
      /metadata_doi_conflict/,
    );
    db.exec(
      "INSERT INTO directory_name_guards VALUES ('other','Alex Researcher','Alex Researcher','full directory','2026-10-26','collision')",
    );
    assert.equal(
      buildInitialIdentityPlan(db, { metadata: [fact] }).plan.length,
      0,
    );
  } finally {
    db.close();
  }
});
test("repeated same person in one paper is withheld and bare initials never suffice", () => {
  const { db, add } = fixture();
  try {
    add("repeat", [
      { name: "A Researcher", orcid, affiliations: [aff] },
      { name: "Alex Researcher", orcid, affiliations: [aff] },
    ]);
    add("bare", [{ name: "A Researcher", affiliations: [aff] }]);
    assert.equal(buildInitialIdentityPlan(db).plan.length, 0);
  } finally {
    db.close();
  }
});

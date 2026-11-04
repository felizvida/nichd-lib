import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openDb, digest } from "../server/db.mjs";
import {
  indexAuthors,
  authorFingerprint,
  roleCategory,
} from "../server/knowledge.mjs";
import { directoryCluster } from "../server/role-clusters.mjs";
import { refreshRoleClusters } from "../server/refresh-role-clusters.mjs";

test("DIR clusters distinguish functional roles, appointments and uncertain titles", () => {
  for (const [role_type, role_title, is_pi, expected] of [
    ["other", "Program Director", 1, "dir_other"],
    ["senior_investigator", "Senior Investigator", 1, "pi"],
    ["staff", "Staff Clinician", 0, "staff_scientist"],
    ["other", "Special Volunteer (Clinical Fellow)", 0, "special_volunteer"],
    ["other", "Scientist Emeritus", 0, "special_volunteer"],
    ["other", "Volunteer", 0, "special_volunteer"],
    ["other", "Clinical Fellow", 0, "trainee"],
    ["fellow", "Fellowship Program Analyst", 0, "administrative_staff"],
    ["other", "Lab Manager", 0, "research_support_staff"],
    ["other", "Space Management Specialist", 0, "administrative_staff"],
    ["contractor", "Contract Worker (Other)", 0, "contractor"],
    ["other", "Division of Molecular Biology", 0, "dir_other"],
    ["other", "Other", 0, "dir_other"],
  ]) {
    const row = { role_type, role_title, is_pi, is_dir_person: 1 };
    assert.equal(directoryCluster(row), expected, role_title);
    assert.equal(directoryCluster({ ...row, is_dir_person: 0 }), "unknown");
  }
  assert.equal(
    directoryCluster(
      { is_dir_person: 1, role_type: "other" },
      "research_support_staff",
    ),
    "research_support_staff",
  );
  assert.equal(
    roleCategory({ status: "alumni" }, null, { group_key: "pi" }),
    "alumni",
  );
  assert.equal(
    roleCategory({ status: "unresolved" }, null, { group_key: "dir_other" }),
    "unknown",
  );
});

test("division clusters use current position evidence and preserve role/identity uncertainty", () => {
  for (const division of ["der", "dea", "ncmrr"])
    assert.equal(
      directoryCluster({
        [`is_${division}_person`]: 1,
        is_dir_person: 0,
        role_title: "Senior Investigator",
        is_pi: 1,
      }),
      division,
    );
  assert.equal(
    directoryCluster({ is_der_person: 1, is_dea_person: 1 }),
    "unknown",
  );
  assert.equal(
    directoryCluster({ is_dir_person: 1, is_der_person: 1 }),
    "unknown",
  );
  assert.equal(
    directoryCluster({
      is_dir_person: 0,
      ned_ic:
        "NICHD (National Institute of Child Health and Human Development)",
    }),
    "nichd_other",
  );
  for (const ic of [null, "NCI", "OD (NICHD liaison)", "not NICHD"])
    assert.equal(
      directoryCluster({
        is_dir_person: 0,
        ned_ic: ic,
        role_title: "Director, Division of Extramural Research",
      }),
      "unknown",
    );
  assert.equal(
    directoryCluster({
      is_dir_person: 1,
      research_role_cluster: "pi",
      role_title: "Staff Scientist",
    }),
    "pi",
  );
  assert.equal(
    roleCategory({ status: "alumni" }, null, { group_key: "der" }),
    "alumni",
  );
  assert.equal(
    roleCategory({ status: "unresolved" }, null, { group_key: "dea" }),
    "unknown",
  );
});

test("role-only refresh preserves source, identities, reviews, excluded work and dry-run state", () => {
  const sourcePath = path.join(
    mkdtempSync(path.join(tmpdir(), "role-source-")),
    "source.sqlite",
  );
  const source = new DatabaseSync(sourcePath);
  source.exec(`
    CREATE TABLE local_directory_snapshot(local_directory_snapshot_id INTEGER,snapshot_label TEXT,as_of_date TEXT);
    INSERT INTO local_directory_snapshot VALUES(1,'fixture','2026-10-26');
    CREATE TABLE person(person_id INTEGER,active_flag INTEGER);
    INSERT INTO person VALUES(1,1),(2,1),(3,1),(4,1);
    CREATE TABLE local_directory_person(local_directory_snapshot_id INTEGER,person_id INTEGER,nih_username TEXT,role_type TEXT,role_title TEXT,is_pi INTEGER,is_dir_person INTEGER,active_in_ned INTEGER);
    INSERT INTO local_directory_person VALUES(1,1,'stable','other','Other',0,1,1),
      (1,2,'der','senior_investigator','Senior Investigator',1,0,1),
      (1,3,'new-username','other','Other',0,1,1),(1,4,'absent','other','Other',0,1,1);
    CREATE TABLE person_annotation(person_id INTEGER,annotation_type TEXT,annotation_value TEXT,valid_from TEXT,valid_to TEXT);
    INSERT INTO person_annotation VALUES(1,'research_role_group','research_support_staff','2026-10-26',NULL);
    ALTER TABLE local_directory_person ADD COLUMN is_der_person INTEGER DEFAULT 0;
    UPDATE local_directory_person SET is_der_person=1 WHERE person_id=2;
  `);
  source.close();
  const sourceHash = digest(readFileSync(sourcePath)),
    db = openDb(":memory:");
  try {
    for (const [id, username] of [
      ["appcost:1", "stable"],
      ["appcost:2", "der"],
      ["appcost:3", "original-username"],
    ])
      db.prepare(
        "INSERT INTO people(id,name,username,status,role,is_dir,source_date) VALUES (?,?,?,'current','other',1,'2026-01-01')",
      ).run(id, id, username);
    for (const [id, status] of [
      ["visible", "candidate"],
      ["excluded", "excluded"],
    ]) {
      const authors = [{ name: "Existing Author" }];
      db.prepare(
        "INSERT INTO works(id,title,authors,review_status) VALUES (?,?,?,?)",
      ).run(id, id, JSON.stringify(authors), status);
      db.prepare(
        "INSERT INTO identity_reviews VALUES (?,0,'appcost:1','verified','Prior review',CURRENT_TIMESTAMP)",
      ).run(id);
      db.prepare("INSERT INTO identity_review_bindings VALUES (?,0,?)").run(
        id,
        authorFingerprint(authors[0]),
      );
      indexAuthors(db, id, authors);
    }
    const identities = () =>
      JSON.stringify([
        db.prepare("SELECT * FROM identity_reviews").all(),
        db.prepare("SELECT * FROM identity_review_bindings").all(),
        db
          .prepare(
            "SELECT work_id,position,author_id,person_id,identity_status,basis FROM authorships",
          )
          .all(),
        db.prepare("SELECT id,authors,review_status FROM works").all(),
      ]);
    const before = identities();
    const preview = refreshRoleClusters(db, sourcePath);
    assert.equal(preview.matchedPeople, 2);
    assert.equal(
      db.prepare("SELECT count(*) n FROM person_research_role_groups").get().n,
      0,
    );
    const audit = refreshRoleClusters(db, sourcePath, { apply: true });
    assert.deepEqual(audit.identityConflicts, ["appcost:3"]);
    assert.equal(audit.newAuthorIdentities, 0);
    assert.equal(identities(), before);
    assert.equal(
      db.prepare("SELECT role FROM authorships WHERE work_id='visible'").get()
        .role,
      "research_support_staff",
    );
    assert.equal(
      db.prepare("SELECT role FROM authorships WHERE work_id='excluded'").get()
        .role,
      "unknown",
    );
    assert.equal(
      db
        .prepare(
          "SELECT group_key FROM person_research_role_groups WHERE person_id='appcost:2'",
        )
        .get().group_key,
      "der",
    );
    assert.equal(
      refreshRoleClusters(db, sourcePath, { apply: true })
        .updatedAuthorshipRoles,
      0,
    );
    assert.equal(digest(readFileSync(sourcePath)), sourceHash);
  } finally {
    db.close();
  }
});

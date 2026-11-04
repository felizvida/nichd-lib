import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openDb, digest } from "../server/db.mjs";
import { importAppcost } from "../server/import-appcost.mjs";

test("AppCost import preserves former/unresolved status and never writes its source database", () => {
  const folder = mkdtempSync(path.join(tmpdir(), "nichd-import-test-")),
    filename = path.join(folder, "source.sqlite");
  const source = new DatabaseSync(filename);
  source.exec(`
    CREATE TABLE local_directory_snapshot(local_directory_snapshot_id INTEGER,snapshot_label TEXT,as_of_date TEXT);
    INSERT INTO local_directory_snapshot VALUES(1,'fixture','2026-01-01');
    CREATE TABLE person(person_id INTEGER,active_flag INTEGER,last_ned_ic TEXT);
    INSERT INTO person VALUES(1,1,'NICHD'),(2,0,'NICHD'),(3,0,'NICHD'),(4,1,'NCI');
    CREATE TABLE local_directory_person(local_directory_snapshot_id INTEGER,person_id INTEGER,display_name TEXT,nih_username TEXT,role_type TEXT,is_pi INTEGER,is_dir_person INTEGER,current_lab_id INTEGER,ned_ic TEXT,active_in_ned INTEGER,last_seen_in_ned TEXT);
    INSERT INTO local_directory_person VALUES(1,1,'Current Scientist','current','staff',0,1,NULL,'NICHD (Institute)',1,'2025-12-01'),(1,2,'Former Scientist','former','staff',0,1,NULL,'NICHD',0,'2025-01-01'),(1,3,'Unresolved Scientist','unresolved','staff',0,1,NULL,'NICHD',0,'2024-01-01'),(1,4,'Other Scientist','other','staff',0,0,NULL,'NCI',1,'2026-01-01');
    CREATE TABLE person_ned_snapshot(person_id INTEGER,ic TEXT);
    INSERT INTO person VALUES(5,NULL,'NICHD');
    INSERT INTO local_directory_person VALUES(1,5,'Unknown Status','unknown','staff',0,1,NULL,'NICHD',NULL,'2024-01-01');
    CREATE TABLE person_annotation(person_id INTEGER,annotation_type TEXT,annotation_value TEXT,valid_to TEXT);
    INSERT INTO person_annotation VALUES(2,'nih_status','left_nih',NULL);
    CREATE TABLE person_alias(person_id INTEGER,alias_type TEXT,alias_value TEXT);
    CREATE TABLE lab(lab_id INTEGER,lab_name TEXT,pi_person_id INTEGER);
    CREATE TABLE lab_membership(lab_membership_id INTEGER,person_id INTEGER,lab_id INTEGER,valid_from TEXT,valid_to TEXT,attribution_method TEXT,confidence REAL);
    CREATE TABLE affinity_group(affinity_group_id INTEGER,group_name TEXT,group_slug TEXT,source_url TEXT,observed_date TEXT);
    INSERT INTO affinity_group VALUES(1,'Fixture Group','FG','https://example.org/group','2026-01-01');
    CREATE TABLE person_affinity_group(person_affinity_group_id INTEGER,person_id INTEGER,affinity_group_id INTEGER,observed_name TEXT,membership_role TEXT,review_status TEXT,match_method TEXT,match_confidence REAL,observed_date TEXT,source_system TEXT);
    INSERT INTO person_affinity_group VALUES(1,1,1,'Current Scientist','member','confirmed','fixture',1.0,'2026-01-01','fixture'),(2,NULL,1,'Unresolved Person','member','needs_review',NULL,NULL,'2026-01-01','fixture');
  `);
  source.close();
  const before = digest(readFileSync(filename)),
    db = openDb(":memory:");
  try {
    assert.equal(importAppcost(db, filename).imported, 4);
    importAppcost(db, filename);
    assert.equal(db.prepare("SELECT count(*) n FROM people").get().n, 4);
    assert.equal(
      db.prepare("SELECT count(*) n FROM affinity_groups").get().n,
      1,
    );
    assert.equal(
      db.prepare("SELECT count(*) n FROM affinity_memberships").get().n,
      2,
    );
    assert.equal(
      db
        .prepare(
          "SELECT person_id FROM affinity_memberships WHERE review_status='needs_review'",
        )
        .get().person_id,
      null,
    );
    assert.equal(
      db.prepare("SELECT status FROM people WHERE id='appcost:2'").get().status,
      "alumni",
    );
    assert.equal(
      db.prepare("SELECT status FROM people WHERE id='appcost:5'").get().status,
      "unresolved",
    );
    const alumniEvidence = db
      .prepare("SELECT * FROM person_status_claims WHERE person_id='appcost:3'")
      .get();
    assert.match(alumniEvidence.basis, /User-authorized policy/);
    assert.equal(alumniEvidence.effective_from, null);
    assert.equal(alumniEvidence.effective_to, null);
    assert.equal(
      db.prepare("SELECT status FROM people WHERE id='appcost:3'").get().status,
      "alumni",
    );
    assert.equal(
      db.prepare("SELECT last_seen FROM people WHERE id='appcost:1'").get()
        .last_seen,
      "2025-12-01",
    );
    assert.equal(digest(readFileSync(filename)), before);
    const bridged = openDb(":memory:");
    try {
      bridged
        .prepare(
          "INSERT INTO people(id,name,username,status,role,is_dir,source_date,last_seen) VALUES ('ned:current','Current Scientist','current','current',NULL,0,'2026-02-01','2026-02-01')",
        )
        .run();
      bridged
        .prepare(
          "INSERT INTO aliases VALUES ('ned:current','Current Scientist','current scientist','NIH NED observed profile')",
        )
        .run();
      bridged
        .prepare(
          "INSERT INTO person_research_role_groups VALUES ('ned:current','unknown','NIH NED observed profile','2026-02-01','Current role not established')",
        )
        .run();
      assert.equal(importAppcost(bridged, filename).imported, 4);
      assert.equal(bridged.prepare("SELECT count(*) n FROM people").get().n, 4);
      assert.equal(
        bridged.prepare("SELECT 1 FROM people WHERE id='appcost:1'").get(),
        undefined,
      );
      assert.equal(
        bridged
          .prepare(
            "SELECT person_id FROM directory_identity_links WHERE source_key='appcost:1'",
          )
          .get().person_id,
        "ned:current",
      );
      assert.equal(
        bridged
          .prepare(
            "SELECT person_id FROM affinity_memberships WHERE id='appcost-affinity-membership:1'",
          )
          .get().person_id,
        "ned:current",
      );
      assert.equal(
        bridged
          .prepare("SELECT last_seen FROM people WHERE id='ned:current'")
          .get().last_seen,
        "2026-02-01",
      );
      assert.equal(
        bridged
          .prepare("SELECT source_date FROM people WHERE id='ned:current'")
          .get().source_date,
        "2026-02-01",
      );
      importAppcost(bridged, filename);
      assert.equal(bridged.prepare("SELECT count(*) n FROM people").get().n, 4);
      bridged
        .prepare(
          "UPDATE people SET username='different' WHERE id='ned:current'",
        )
        .run();
      assert.throws(() => importAppcost(bridged, filename), /username changed/);
      assert.equal(digest(readFileSync(filename)), before);
    } finally {
      bridged.close();
    }
  } finally {
    db.close();
  }
});

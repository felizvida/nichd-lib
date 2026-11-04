import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openDb } from "../server/db.mjs";
import { createApp } from "../server/app.mjs";
import {
  roleCategory,
  identifyAuthor,
  authorFingerprint,
  indexAuthors,
} from "../server/knowledge.mjs";
import {
  recordDirHistory,
  HAS_DIR_HISTORY_SQL,
  DIR_ALUM_SQL,
  recordDirAlumni,
  observeDirDeparture,
  nonDirReportingEvidence,
} from "../server/alumni.mjs";
import { refreshRoleClusters } from "../server/refresh-role-clusters.mjs";
import { importSeed } from "../server/directory-seed.mjs";
import { reportHTML } from "../server/publications.mjs";

test("newsletter export keeps DIR and other alumni colors distinct", () => {
  const report = reportHTML({
    month: "2026-10",
    generatedAt: "2026-10-26",
    rows: [
      {
        stage: "publication",
        title: "Fixture",
        authors: [
          {
            name: "DIR Former",
            identity: { status: "verified", role: "dir_alumni" },
          },
          {
            name: "Other Former",
            identity: { status: "verified", role: "alumni" },
          },
        ],
      },
    ],
  });
  assert.match(report, /nichd-role-dir_alumni" style="color:#6d28d9/);
  assert.match(report, /nichd-role-alumni" style="color:#5d6574/);
});

test("departure flag survives return to DIR and keeps current role, IC, and employment status", async () => {
  const db = openDb(":memory:"),
    copy = openDb(":memory:");
  try {
    db.exec(
      "INSERT INTO people(id,name,status,is_dir,role,source_date) VALUES('p','Transferred Researcher','current',0,'staff_scientist','2026-10-26')",
    );
    recordDirHistory(
      db,
      "p",
      "Past NED SD chain",
      "2026-04-29",
      "Verified prior DIR membership",
    );
    const row = {
      ned_ic:
        "NIAMS (National Inst of Arthritis and Musculoskeletal and Skin Diseases)",
      active_flag: 1,
      active_in_ned: 1,
      is_dir_person: 0,
    };
    assert.equal(
      observeDirDeparture(db, "p", row, "current", "2026-10-26"),
      true,
    );
    assert.equal(
      db.prepare("SELECT status FROM people WHERE id='p'").get().status,
      "current",
    );
    assert.equal(
      db.prepare(`SELECT ${DIR_ALUM_SQL} flag FROM people p`).get().flag,
      1,
    );
    assert.equal(
      roleCategory({ status: "current", dir_alum: 1 }, null, {
        group_key: "der",
      }),
      "der",
    );
    assert.equal(
      roleCategory({ status: "current", dir_alum: 1 }, null, {
        group_key: "unknown",
      }),
      "dir_alumni",
    );
    db.exec(
      "UPDATE people SET is_dir=1,role='principal_investigator' WHERE id='p'",
    );
    observeDirDeparture(
      db,
      "p",
      {
        ...row,
        ned_ic:
          "NICHD (National Institute of Child Health and Human Development)",
        is_dir_person: 1,
      },
      "current",
      "2026-10-27",
    );
    assert.equal(
      db.prepare(`SELECT ${DIR_ALUM_SQL} flag FROM people p`).get().flag,
      1,
    );
    assert.equal(
      roleCategory({ status: "current", dir_alum: 1, is_dir: 1 }, null, {
        group_key: "pi",
      }),
      "pi",
    );
    const app = createApp(db, {
        publicRead: true,
        accessToken: "reader",
        curatorToken: "curator",
      }),
      status = (await request(app).get("/nichd-pub/api/status")).body;
    assert.equal(status.counts.current, 1);
    assert.equal(status.counts.alumni, 0);
    assert.equal(status.counts.dirAlumni, 1);
    const p = (
      await request(app)
        .get("/nichd-pub/api/people?status=dir_alumni")
        .set("Authorization", "Bearer curator")
        .expect(200)
    ).body[0];
    assert.equal(p.status, "current");
    assert.equal(p.dir_alum, 1);
    assert.match(p.current_ic, /^NICHD/);
    importSeed(copy, {
      directory: { asOf: "2026-10-27" },
      tables: Object.fromEntries(
        [
          "people",
          "person_dir_history",
          "person_dir_alumni",
          "person_affiliation_observations",
        ].map((t) => [
          t,
          db.prepare(`SELECT * FROM ${t}`).all().map(Object.values),
        ]),
      ),
    });
    assert.equal(
      copy.prepare(`SELECT ${DIR_ALUM_SQL} flag FROM people p`).get().flag,
      1,
    );
  } finally {
    db.close();
    copy.close();
  }
});

test("a DIR branch move or missing current membership does not create an alumni flag", () => {
  const db = openDb(":memory:");
  try {
    db.exec(
      "INSERT INTO people(id,name,status,is_dir,source_date)VALUES('p','Current DIR','current',1,'2026-10-26'),('never','Never DIR','current',0,'2026-10-26')",
    );
    recordDirHistory(db, "p", "NED", "2026-01-01", "Past DIR");
    const row = {
      ned_ic: "NICHD",
      active_flag: 1,
      active_in_ned: 1,
      is_dir_person: 1,
    };
    assert.equal(
      observeDirDeparture(db, "p", row, "current", "2026-10-26"),
      false,
    );
    assert.equal(
      observeDirDeparture(
        db,
        "p",
        { ...row, is_dir_person: 0 },
        "current",
        "2026-10-26",
      ),
      false,
    );
    assert.equal(
      observeDirDeparture(
        db,
        "never",
        { ...row, ned_ic: "NIAID", is_dir_person: 0 },
        "current",
        "2026-10-26",
      ),
      false,
    );
    assert.equal(
      db.prepare("SELECT count(*) n FROM person_dir_alumni").get().n,
      0,
    );
    assert.throws(
      () =>
        recordDirAlumni(db, "never", "Operator", "2026-10-26", "No past DIR"),
      /positive prior DIR/,
    );
  } finally {
    db.close();
  }
});

test("NICHD reporting exits use director positions, reject ambiguity, and exclude SD branch transfers", () => {
  const source = new DatabaseSync(":memory:");
  try {
    source.exec(
      "CREATE TABLE directory_position_observation(position_key TEXT,observed_date TEXT,officeholder_person_id INTEGER);INSERT INTO directory_position_observation VALUES ('nichd_scientific_director','2026-10-26',1),('nichd_institute_director','2026-10-26',2);CREATE TABLE supervision_edge(supervision_edge_id INTEGER,manager_person_id INTEGER,member_person_id INTEGER,relationship_type TEXT,source_system TEXT,valid_from TEXT,valid_to TEXT);INSERT INTO supervision_edge VALUES(1,1,3,'supervisory','ned_snapshot','2026-10-26',NULL),(2,2,4,'supervisory','ned_snapshot','2026-10-26',NULL),(3,1,5,'supervisory','ned_snapshot','2026-10-26',NULL),(4,2,5,'supervisory','ned_snapshot','2026-10-26',NULL)",
    );
    const paths = nonDirReportingEvidence(source, "2026-10-26", [3, 4, 5, 6]);
    assert.equal(paths.has(3), false);
    assert.equal(paths.has(4), true);
    assert.equal(paths.has(5), false);
    assert.equal(paths.has(6), false);
    source.exec(
      "UPDATE directory_position_observation SET officeholder_person_id=1 WHERE position_key='nichd_institute_director'",
    );
    assert.equal(nonDirReportingEvidence(source, "2026-10-26", [4]).size, 0);
  } finally {
    source.close();
  }
});

test("DIR alumni require positive affiliation history; current roles and unresolved status stay independent", () => {
  assert.equal(roleCategory({ status: "alumni", is_dir: 1 }), "dir_alumni");
  assert.equal(
    roleCategory({ status: "alumni", is_dir: 0, has_dir_history: 1 }),
    "dir_alumni",
  );
  assert.equal(roleCategory({ status: "alumni", is_dir: 0 }), "alumni");
  assert.equal(
    roleCategory({ status: "current", has_dir_history: 1 }, null, {
      group_key: "der",
    }),
    "der",
  );
  assert.equal(
    roleCategory({ status: "unresolved", has_dir_history: 1 }),
    "unknown",
  );
});

test("owner-confirmed historical DIR survives an absent current flag, exports and curator filters", async () => {
  const db = openDb(":memory:"),
    copy = openDb(":memory:");
  try {
    db.exec(
      "INSERT INTO people(id,name,status,role,is_dir,source_date) VALUES ('p','Former Scientist','alumni','principal_investigator',0,'2026-10-26'),('other','Other Former','alumni','other',0,'2026-10-26')",
    );
    recordDirHistory(
      db,
      "p",
      "Owner correction",
      "2026-10-26",
      "Former DIR clinical PI; departure date unknown",
    );
    const authors = [{ name: "Former Scientist" }];
    db.prepare(
      "INSERT INTO works(id,title,authors) VALUES ('w','Historical work',?)",
    ).run(JSON.stringify(authors));
    db.exec(
      "INSERT INTO identity_reviews VALUES ('w',0,'p','verified','Retained identity','2026-10-26')",
    );
    db.prepare("INSERT INTO identity_review_bindings VALUES ('w',0,?)").run(
      authorFingerprint(authors[0]),
    );
    indexAuthors(db, "w", authors);
    assert.equal(identifyAuthor(db, "w", 0, authors[0]).role, "dir_alumni");
    assert.equal(
      db.prepare("SELECT is_dir FROM people WHERE id='p'").get().is_dir,
      0,
    );
    importSeed(copy, {
      directory: { asOf: "2026-10-26" },
      tables: {
        people: db.prepare("SELECT * FROM people").all().map(Object.values),
        person_dir_history: db
          .prepare("SELECT * FROM person_dir_history")
          .all()
          .map(Object.values),
      },
    });
    assert.equal(
      copy
        .prepare(
          `SELECT ${HAS_DIR_HISTORY_SQL} flag FROM people p WHERE id='p'`,
        )
        .get().flag,
      1,
    );
    const app = createApp(db, {
      accessToken: "reader",
      curatorToken: "curator",
      publicRead: true,
    });
    const status = (await request(app).get("/nichd-pub/api/status")).body;
    assert.equal(status.counts.alumni, 2);
    assert.equal(status.counts.dirAlumni, 1);
    assert.equal(status.counts.otherAlumni, 1);
    for (const [group, id] of [
      ["dir_alumni", "p"],
      ["other_alumni", "other"],
    ]) {
      const rows = (
        await request(app)
          .get("/nichd-pub/api/people?status=" + group)
          .set("Authorization", "Bearer curator")
          .expect(200)
      ).body;
      assert.deepEqual(
        rows.map((p) => p.id),
        [id],
      );
    }
    await request(app)
      .get("/nichd-pub/api/people?status=dir_alumni")
      .expect(403);
  } finally {
    db.close();
    copy.close();
  }
});

test("a role refresh retains DIR history when the latest source is inactive and has cleared the DIR flag", () => {
  const filename = path.join(
      mkdtempSync(path.join(tmpdir(), "alumni-source-")),
      "source.sqlite",
    ),
    s = new DatabaseSync(filename);
  s.exec(
    "CREATE TABLE local_directory_snapshot(local_directory_snapshot_id INTEGER,snapshot_label TEXT,as_of_date TEXT);INSERT INTO local_directory_snapshot VALUES(1,'fixture','2026-10-26');CREATE TABLE person(person_id INTEGER,active_flag INTEGER);INSERT INTO person VALUES(1,0);CREATE TABLE local_directory_person(local_directory_snapshot_id INTEGER,person_id INTEGER,nih_username TEXT,role_type TEXT,role_title TEXT,is_pi INTEGER,is_dir_person INTEGER,active_in_ned INTEGER);INSERT INTO local_directory_person VALUES(1,1,'stable','other','Last known',0,0,0);CREATE TABLE person_annotation(person_id INTEGER,annotation_type TEXT,annotation_value TEXT,valid_from TEXT,valid_to TEXT)",
  );
  s.close();
  const db = openDb(":memory:");
  try {
    db.exec(
      "INSERT INTO people(id,name,username,status,is_dir,source_date)VALUES('appcost:1','Former Person','stable','current',1,'2026-01-01')",
    );
    refreshRoleClusters(db, filename, { apply: true });
    const p = db
      .prepare(
        `SELECT p.*,${HAS_DIR_HISTORY_SQL} has_dir_history FROM people p`,
      )
      .get();
    assert.equal(p.status, "alumni");
    assert.equal(p.is_dir, 0);
    assert.equal(roleCategory(p), "dir_alumni");
    assert.equal(
      db.prepare("SELECT as_of FROM person_dir_history").get().as_of,
      "2026-01-01",
    );
  } finally {
    db.close();
  }
});

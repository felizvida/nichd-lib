import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { exportAppcostSnapshot, publishDirectoryPackage } from "../server/directory-appcost-export.mjs";
import { validateDirectoryPackage } from "../server/directory-contract.mjs";

function fixture(t) {
  const db = new DatabaseSync(":memory:"); t.after(() => db.close());
  db.exec(`CREATE TABLE local_directory_snapshot(local_directory_snapshot_id INTEGER,as_of_date TEXT,source_system TEXT,built_at TEXT);
    INSERT INTO local_directory_snapshot VALUES(1,'2026-10-26','ned_snapshot','2026-10-26 20:13:42');
    CREATE TABLE local_directory_person(local_directory_snapshot_id INTEGER,person_id INTEGER,display_name TEXT,nih_username TEXT,
      role_type TEXT,role_title TEXT,last_seen_in_ned TEXT,ned_ic TEXT,active_in_ned INTEGER,is_pi INTEGER,
      is_dir_person INTEGER,is_der_person INTEGER,is_dea_person INTEGER,is_ncmrr_person INTEGER,research_role_cluster TEXT,
      current_lab_id INTEGER,current_lab_name TEXT,current_pi_person_id INTEGER,primary_email TEXT,local_directory_person_id INTEGER);
    INSERT INTO local_directory_person VALUES(1,1,'Alex Example','Example','fellow','Fellow','2026-10-25','NICHD',1,0,1,0,0,0,'trainee',10,'Example lab',2,'do-not-export@example.test',1);
    INSERT INTO local_directory_person VALUES(1,2,'Pat Example','PI','investigator','PI',NULL,'Other institute',0,1,0,0,0,0,'unknown',NULL,NULL,NULL,'secret@example.test',2);
    INSERT INTO local_directory_person VALUES(1,3,'External Example','external','other','Other',NULL,'Other institute',0,0,0,0,0,0,'unknown',NULL,NULL,NULL,NULL,3);
    CREATE TABLE local_directory_alias(local_directory_snapshot_id INTEGER,local_directory_person_id INTEGER,alias_type TEXT,alias_value TEXT);
    CREATE TABLE person_ned_snapshot(person_id INTEGER,observed_date TEXT,ic TEXT);`);
  return db;
}
const options = { exportedAt: "2026-11-01T00:00:00Z" };

test("adapter exports materialized NICHD scope plus referenced PI, without contact data", t => {
  const db = fixture(t), before = db.prepare('SELECT total_changes() n').get().n;
  const doc = exportAppcostSnapshot(db, options);
  assert.equal(validateDirectoryPackage(doc).schemaVersion, '1.2');
  assert.deepEqual(doc.counts, {people:2,labs:1,memberships:1,guards:3});
  assert.ok(doc.data.guards.some(g=>g.sourceId==='appcost:3'));
  assert.equal(doc.data.people[0].username, 'example');
  assert.equal(doc.data.people[0].nedObservedAt, '2026-10-25T00:00:00Z');
  assert.equal(doc.data.people[0].facts.role.observedAt, '2026-10-26T00:00:00Z');
  assert.equal(doc.data.people[1].facts.status.state, 'unknown');
  assert.equal(doc.data.people[1].nedObservedAt, null);
  assert.doesNotMatch(JSON.stringify(doc), /do-not-export|secret@example|primary_email/);
  assert.equal(db.prepare('SELECT total_changes() n').get().n, before);
  db.exec("UPDATE local_directory_person SET nih_username='Example.Name' WHERE person_id=1");
  assert.equal(exportAppcostSnapshot(db, options).data.people[0].username, 'example.name');
});

test("adapter rejects renamed required columns and accepts additive source changes", t => {
  const db = fixture(t);
  db.exec('ALTER TABLE local_directory_person ADD COLUMN future_feature TEXT');
  assert.equal(exportAppcostSnapshot(db, options).counts.people, 2);
  db.exec("UPDATE local_directory_person SET is_dir_person='yes' WHERE person_id=1");
  assert.throws(() => exportAppcostSnapshot(db, options), /flag semantics/);
  db.exec("UPDATE local_directory_person SET is_dir_person=1 WHERE person_id=1");
  db.exec('ALTER TABLE local_directory_person RENAME COLUMN role_title TO renamed_title');
  assert.throws(() => exportAppcostSnapshot(db, options), /schema/);
});

test("unknown materialized role groups stay unrecognized; missing labs do not become clears", t => {
  const db = fixture(t);
  db.exec("UPDATE local_directory_person SET research_role_cluster='future_category',current_lab_id=NULL WHERE person_id=1");
  const doc = exportAppcostSnapshot(db, options);
  assert.equal(doc.data.people[0].facts.roleGroup.value, 'future_category');
  assert.equal(doc.data.people[0].facts.labId.state, 'unknown');
});

test("historical NICHD people qualify only through observations at or before cutoff", t => {
  const db = fixture(t);
  db.exec("INSERT INTO person_ned_snapshot VALUES(3,'2026-10-27','NICHD')");
  assert.equal(exportAppcostSnapshot(db, options).counts.people, 2);
  db.exec("INSERT INTO person_ned_snapshot VALUES(3,'2026-10-20','NICHD')");
  assert.equal(exportAppcostSnapshot(db, options).counts.people, 3);
});

test("adapter rejects incomplete context and future NED observations", t => {
  const db = fixture(t);
  db.exec('UPDATE local_directory_person SET current_pi_person_id=999 WHERE person_id=1');
  assert.throws(() => exportAppcostSnapshot(db, options), /PI reference/);
  db.exec("UPDATE local_directory_person SET current_pi_person_id=2,last_seen_in_ned='2026-10-27' WHERE person_id=1");
  assert.throws(() => exportAppcostSnapshot(db, options), /future/);
});

test("package publication is private and atomic, refuses overwrite/symlink, cleans staging files", t => {
  const db = fixture(t), doc = exportAppcostSnapshot(db, options);
  const folder = mkdtempSync(path.join(tmpdir(), 'directory-publication-'));
  t.after(() => rmSync(folder, {recursive:true,force:true}));
  const file = path.join(folder, 'directory.json');
  publishDirectoryPackage(file, doc);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const before = readFileSync(file);
  assert.throws(() => publishDirectoryPackage(file, doc));
  assert.deepEqual(readFileSync(file), before);
  symlinkSync(file, path.join(folder, 'alias.json'));
  assert.throws(() => publishDirectoryPackage(path.join(folder, 'alias.json'), doc));
  assert.deepEqual(readdirSync(folder).sort(), ['alias.json','directory.json']);
});

test("nameless outside records retain alias ambiguity without fabricating a canonical identity",t=>{
  const db=fixture(t);
  db.exec("UPDATE local_directory_person SET display_name='' WHERE person_id=3;INSERT INTO local_directory_alias VALUES(1,3,'name','Outside Alias');INSERT INTO local_directory_alias VALUES(1,3,'email','secret@example.test')");
  const doc=exportAppcostSnapshot(db,options),guard=doc.data.guards.find(g=>g.sourceId==='appcost:3');
  assert.equal(guard.name,'Outside Alias');assert.equal(guard.canonicalConfirmed,false);
  assert.doesNotMatch(JSON.stringify(doc),/secret@example/);
});

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { z } from "zod";
import { tmpdir } from "node:os";
import path from "node:path";
import { openDb } from "../server/db.mjs";
import { directorySchema, packageChecksum, validateDirectoryPackage } from "../server/directory-contract.mjs";
import { previewDirectoryFile } from "../server/directory-preview.mjs";
import { CLUSTER_RULE } from "../server/role-clusters.mjs";

const date = "2026-10-30T12:00:00Z";
const fact = (value, state = "known", observedAt = date) => ({ state, value, observedAt, source: "Synthetic directory" });
function fixture() {
  return seal({ format: "nichd-directory", schemaVersion: "1.0", roleMappingVersion: CLUSTER_RULE,
    producer: { name: "appcost", version: "fixture-1" },
    snapshot: { id: "synthetic-1", observedAt: date, exportedAt: "2026-10-31T00:00:00Z", scope: "nichd-current-and-historical", complete: true },
    counts: { people: 1, labs: 0, memberships: 0 },
    data: { people: [{ sourceId: "appcost:1", name: "Alex Example", username: "example", identityObservedAt: date,
      facts: { role: fact("staff_scientist"), status: fact("current") } }], labs: [], memberships: [] },
  });
}
function seal(doc) { doc.checksum = packageChecksum(doc); return doc; }
function database(t) {
  const folder = mkdtempSync(path.join(tmpdir(), "directory-contract-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const filename = path.join(folder, "library.sqlite");
  const db = openDb(filename);
  db.prepare("INSERT INTO people VALUES (?,?,?,?,?,?,?,?,?,?)").run("appcost:1", "Alex Example", "example", "current", "fellow", 0, 1, null, "2026-10-29", null);
  db.prepare("INSERT INTO people VALUES (?,?,?,?,?,?,?,?,?,?)").run("appcost:2", "Unrelated Person", "unrelated", "current", "fellow", 0, 1, null, "2026-10-29", null);
  db.close();
  return filename;
}

test("contract accepts additive minor fields and ignores object key ordering in checksum", () => {
  const doc = fixture(); doc.schemaVersion = "1.2"; doc.optionalFeature = { extra: true };
  doc.data.people[0].optionalField = "future";
  seal(doc);
  assert.equal(validateDirectoryPackage(doc).schemaVersion, "1.2");
  assert.equal(packageChecksum(Object.fromEntries(Object.entries(doc).reverse())), doc.checksum);
});

test("contract rejects incompatible versions, missing/renamed fields and incomplete exports", () => {
  for (const edit of [d => { d.schemaVersion = "2.0"; }, d => { delete d.data.people[0].name; },
    d => { d.roleMappingVersion = "new-meaning"; }, d => { d.snapshot.complete = false; }]) {
    const doc = fixture(); edit(doc); seal(doc);
    assert.throws(() => validateDirectoryPackage(doc));
  }
});

test("contract catches corruption, duplicate identities, wrong counts, dangling links and dates", () => {
  const corrupt = fixture(); corrupt.data.people[0].name = "Corrupted";
  assert.throws(() => validateDirectoryPackage(corrupt), /checksum/);
  for (const edit of [d => { d.counts.people = 2; },
    d => { d.data.people.push({ ...d.data.people[0], sourceId: "appcost:2" }); d.counts.people++; },
    d => { d.data.people[0].facts.labId = fact("missing-lab"); },
    d => { d.data.people[0].facts.role.observedAt = "2026-11-01T00:00:00Z"; }]) {
    const doc = fixture(); edit(doc); seal(doc);
    assert.throws(() => validateDirectoryPackage(doc));
  }
});

test("preview is repeatable, does not write, and does not infer departure from absence", t => {
  const filename = database(t), bytes = readFileSync(filename);
  const first = previewDirectoryFile(filename, fixture()), second = previewDirectoryFile(filename, fixture());
  assert.deepEqual(first, second);
  assert.equal(first.applySupported, false);
  assert.equal(first.counts.existingPeopleNotResolvedFromPackage, 1);
  assert.ok(first.changes.some(c => c.field === "role" && c.disposition === "review_required"));
  assert.ok(!first.changes.some(c => c.personId === "appcost:2"));
  assert.deepEqual(readFileSync(filename), bytes);
});

test("preview retains newer claims; unknown, absent and cleared values have distinct outcomes", t => {
  const filename = database(t), db = openDb(filename);
  db.prepare("INSERT INTO person_role_claims VALUES (?,?,?,?,?,?,?)").run("appcost:1", "fellow", "Fellow", "reviewed", "2026-10-31", null, null);
  db.close();
  const doc = fixture();
  doc.data.people[0].facts.title = fact(null, "unknown");
  doc.data.people[0].facts.labId = fact(null, "cleared"); seal(doc);
  const plan = previewDirectoryFile(filename, doc);
  assert.equal(plan.changes.find(c => c.field === "role").disposition, "retain_newer_existing");
  assert.equal(plan.changes.find(c => c.field === "title").disposition, "retain_existing_unknown_source");
  assert.equal(plan.changes.find(c => c.field === "labId").state, "cleared");
  assert.ok(!plan.changes.some(c => c.field === "division"));
});

test("conflicting usernames and incompatible names are held; unfamiliar groups remain unclassified", t => {
  const filename = database(t);
  for (const edit of [d => { d.data.people[0].username = "someoneelse"; }, d => { d.data.people[0].name = "Different Person"; }]) {
    const doc = fixture(); edit(doc); seal(doc);
    assert.equal(previewDirectoryFile(filename, doc).conflicts.length, 1);
  }
  const doc = fixture(); doc.data.people[0].facts.roleGroup = fact("future_role"); seal(doc);
  assert.equal(previewDirectoryFile(filename, doc).changes.find(c => c.field === "roleGroup").disposition, "unrecognized_role_group");
});

test("plan binding changes when either package or retained library decisions change", t => {
  const filename = database(t), doc = fixture(), first = previewDirectoryFile(filename, doc);
  doc.snapshot.id = "synthetic-2"; seal(doc);
  assert.notEqual(previewDirectoryFile(filename, doc).planId, first.planId);
  const db = openDb(filename);
  db.prepare("INSERT INTO person_dir_alumni VALUES (?,?,?,?)").run("appcost:1", "reviewed", date, "Synthetic decision");
  db.close();
  assert.notEqual(previewDirectoryFile(filename, fixture()).planId, first.planId);
});

test("cross-system binding requires a real NED observation date, not snapshot time", t => {
  const filename = database(t), db = openDb(filename);
  db.prepare("INSERT INTO people VALUES (?,?,?,?,?,?,?,?,?,?)").run('ned:independent', 'Pat Example', 'pat', 'current', 'fellow', 0, 1, null, '2026-10-20', null);
  db.close();
  const doc = fixture();
  Object.assign(doc.data.people[0], {sourceId:'appcost:9',name:'Pat Example',username:'pat'});
  seal(doc);
  assert.equal(previewDirectoryFile(filename, doc).conflicts.length, 1);
  doc.data.people[0].nedObservedAt = '2026-10-25T00:00:00Z'; seal(doc);
  const preview = previewDirectoryFile(filename, doc);
  assert.equal(preview.conflicts.length, 0);
  assert.ok(preview.changes.some(c => c.personId === 'ned:independent'));
});

test("published schema and producer fixture match the executable contract", () => {
  const schema = JSON.parse(readFileSync(new URL('../contracts/nichd-directory-v1.schema.json', import.meta.url)));
  assert.deepEqual(schema, z.toJSONSchema(directorySchema));
  const example = JSON.parse(readFileSync(new URL('./fixtures/directory-package-v1.json', import.meta.url)));
  assert.equal(validateDirectoryPackage(example).snapshot.id, 'synthetic-only');
  const guarded = JSON.parse(readFileSync(new URL('./fixtures/directory-package-v1.2.json', import.meta.url)));
  assert.equal(validateDirectoryPackage(guarded).counts.guards, 2);
});

test("CLI emits only aggregate preview results and never echoes invalid private input", t => {
  const filename = database(t), input = path.join(path.dirname(filename), 'package.json');
  writeFileSync(input, JSON.stringify(fixture()));
  const run = (...args) => spawnSync(process.execPath, ['server/directory-sync.mjs', ...args], {encoding:'utf8'});
  const result = run('preview', input, filename);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(output).sort(), ['applySupported','counts','planId','previewOnly']);
  assert.doesNotMatch(result.stdout, /Alex Example|appcost:1|staff_scientist/);
  writeFileSync(input, '{"private":"DO_NOT_ECHO_PRIVATE_INPUT" broken');
  const failed = run('validate', input);
  assert.equal(failed.status, 1);
  assert.doesNotMatch(failed.stdout + failed.stderr, /DO_NOT_ECHO_PRIVATE_INPUT/);
  assert.equal(run('apply', input, filename).status, 1);
  const future = fixture(); future.schemaVersion='2.0';seal(future);
  writeFileSync(input,JSON.stringify(future));
  assert.equal(JSON.parse(run('validate',input).stderr).error,'FORMAT_UNSUPPORTED');
  assert.equal(JSON.parse(run('export',filename,path.join(path.dirname(filename),'never-created.json')).stderr).error,'SOURCE_SCHEMA_UNSUPPORTED');
});

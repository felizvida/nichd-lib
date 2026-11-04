import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openDb, upsertWork } from "../server/db.mjs";
import { processMetadataChanges } from "../server/metadata-projector.mjs";
import { packageChecksum } from "../server/directory-contract.mjs";
import { applyDirectoryMerge, directoryMergePlanFile } from "../server/directory-merge.mjs";
import { CLUSTER_RULE } from "../server/role-clusters.mjs";
import { resolveAffiliatedDirectoryName } from "../server/directory-resolution.mjs";

const date = '2026-10-26T00:00:00Z';
const fact = value => ({state:'known',value,observedAt:date,source:'Synthetic snapshot'});
function fixture(t) {
  const folder = mkdtempSync(path.join(tmpdir(), 'directory-merge-'));
  t.after(() => rmSync(folder,{recursive:true,force:true}));
  const filename=path.join(folder,'library.sqlite'), backup=path.join(folder,'backup.sqlite');
  const db=openDb(filename);
  db.prepare('INSERT INTO people VALUES (?,?,?,?,?,?,?,?,?,?)').run('appcost:1','Alex Example','example','current','fellow',0,1,null,'2026-10-20',null);
  db.prepare('INSERT INTO person_role_claims VALUES (?,?,?,?,?,?,?)').run('appcost:1','fellow','Fellow','AppCost directory snapshot','2026-10-20',null,null);
  db.prepare('INSERT INTO person_research_role_groups VALUES (?,?,?,?,?)').run('appcost:1','trainee','AppCost DIR role clusters','2026-10-20','Materialized snapshot');
  db.prepare('INSERT INTO person_dir_history VALUES (?,?,?,?)').run('appcost:1','recorded','2026-10-20','Recorded DIR');
  db.prepare('INSERT INTO person_dir_alumni VALUES (?,?,?,?)').run('appcost:1','reviewed','2026-10-20','Permanent flag');
  db.close();
  const doc={format:'nichd-directory',schemaVersion:'1.1',roleMappingVersion:CLUSTER_RULE,producer:{name:'appcost',version:'fixture'},snapshot:{id:'merge-fixture',observedAt:date,exportedAt:'2026-11-01T00:00:00Z',scope:'nichd-current-and-historical',complete:true},counts:{people:1,labs:0,memberships:0},data:{people:[{sourceId:'appcost:1',name:'Alex Example',username:'example',identityObservedAt:date,nedObservedAt:date,facts:{role:fact('staff_scientist'),title:fact('Staff scientist'),roleGroup:fact('staff_scientist'),division:fact('DIR'),status:fact('current')}}],labs:[],memberships:[]}};
  doc.checksum=packageChecksum(doc);
  return {folder,filename,backup,doc};
}
const approve = plan => ({planId:plan.planId,operationIds:plan.operations.map(o=>o.id),reviewedBy:'Synthetic curator',reviewedAt:'2026-11-01T00:00:00Z'});
function withGuards(doc) {
  doc.snapshot.guardCoverage='complete-appcost-snapshot';
  doc.data.guards=doc.data.people.flatMap(p=>[p.name,...(p.aliases||[])].map(name=>({sourceId:p.sourceId,name,canonicalName:p.name,username:p.username,observedAt:date,nedObservedAt:p.nedObservedAt||null})));
  doc.counts.guards=doc.data.guards.length;doc.checksum=packageChecksum(doc);return doc;
}

test('selected merge backs up first, preserves history/alumni and replays without new writes',async t=>{
  const f=fixture(t), plan=directoryMergePlanFile(f.filename,f.doc), approval=approve(plan);
  assert.equal(plan.operations.length,1);
  const result=await applyDirectoryMerge(f.filename,f.doc,approval,f.backup);
  assert.equal(result.applied,true);
  assert.equal(statSync(f.backup).mode & 0o777,0o600);
  const before=new DatabaseSync(f.backup,{readOnly:true});
  assert.equal(before.prepare('SELECT role FROM people').get().role,'fellow');before.close();
  const db=new DatabaseSync(f.filename,{readOnly:true});
  assert.equal(db.prepare('SELECT role FROM people').get().role,'staff_scientist');
  assert.equal(db.prepare('SELECT count(*) n FROM person_role_claims').get().n,2);
  assert.equal(db.prepare('SELECT count(*) n FROM person_dir_alumni').get().n,1);
  assert.equal(db.prepare('SELECT count(*) n FROM directory_sync_runs').get().n,1);db.close();
  assert.equal((await applyDirectoryMerge(f.filename,f.doc,approval,path.join(f.folder,'unused.sqlite'))).replay,true);
  assert.equal(existsSync(path.join(f.folder,'unused.sqlite')),false);
});

test('stale plans, unknown selections and absent review fail before backup/writes',async t=>{
  const f=fixture(t), plan=directoryMergePlanFile(f.filename,f.doc);
  await assert.rejects(applyDirectoryMerge(f.filename,f.doc,{},f.backup),/reviewed/);
  await assert.rejects(applyDirectoryMerge(f.filename,f.doc,{...approve(plan),operationIds:['fake']},f.backup),/Unknown/);
  const db=openDb(f.filename);db.prepare("UPDATE people SET role='other'").run();db.close();
  await assert.rejects(applyDirectoryMerge(f.filename,f.doc,approve(plan),f.backup),/Stale/);
  assert.equal(existsSync(f.backup),false);
});

test('curator/NED claims, newer evidence and equal-date disagreement hold classifications',t=>{
  for(const variant of ['curator','newer','equal']) {
    const f=fixture(t),db=openDb(f.filename);
    if(variant==='curator') db.prepare('UPDATE person_role_claims SET source=?').run('Curator verified role');
    else db.prepare('UPDATE person_role_claims SET as_of=?').run(variant==='newer'?'2026-10-30':date);
    db.close();
    const plan=directoryMergePlanFile(f.filename,f.doc);
    assert.equal(plan.operations.filter(o=>o.kind==='classification').length,0,variant);
    assert.ok(plan.held.length>0);
  }
});

test('backup failure leaves records and receipt schema unchanged',async t=>{
  const f=fixture(t),plan=directoryMergePlanFile(f.filename,f.doc);
  await assert.rejects(applyDirectoryMerge(f.filename,f.doc,approve(plan),path.join(f.folder,'missing','backup.sqlite')));
  const db=new DatabaseSync(f.filename,{readOnly:true});
  assert.equal(db.prepare('SELECT role FROM people').get().role,'fellow');
  assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='directory_sync_runs'").get().n,0);db.close();
});

test('new-person/lab/membership dependencies require explicit approval together',async t=>{
  const f=fixture(t);
  const person={...f.doc.data.people[0],sourceId:'appcost:2',name:'Pat Example',username:'pat'};
  f.doc.data.people.push(person);f.doc.counts.people++;
  f.doc.data.labs.push({id:'lab:10',name:'Example lab',piSourceId:'appcost:2',observedAt:date});f.doc.counts.labs++;
  f.doc.data.memberships.push({id:'membership:test',personSourceId:'appcost:2',labId:'lab:10',observedFrom:date,observedTo:null,source:'Synthetic snapshot'});f.doc.counts.memberships++;
  withGuards(f.doc);
  const plan=directoryMergePlanFile(f.filename,f.doc), membership=plan.operations.find(o=>o.kind==='membership_add');
  await assert.rejects(applyDirectoryMerge(f.filename,f.doc,{...approve(plan),operationIds:[membership.id]},f.backup),/dependency/);
  await applyDirectoryMerge(f.filename,f.doc,approve(plan),f.backup);
  const db=new DatabaseSync(f.filename,{readOnly:true});
  assert.equal(db.prepare("SELECT count(*) n FROM memberships").get().n,1);
  assert.equal(db.prepare("SELECT confidence FROM memberships").get().confidence,null);
  assert.equal(db.prepare("SELECT current_lab_id FROM people WHERE id='appcost:2'").get().current_lab_id,'lab:10');
  assert.ok(db.prepare("SELECT 1 FROM directory_name_guards WHERE person_id='appcost:2'").get());
  assert.equal(db.prepare("SELECT count(*) n FROM metadata_global_dirty").get().n,1);db.close();
});

test('a failure after writes rolls back all directory changes and receipt tables',async t=>{
  const f=fixture(t),db=openDb(f.filename);
  db.exec("CREATE TRIGGER reject_sync_group BEFORE INSERT ON person_research_role_groups WHEN new.source='AppCost sync v1' BEGIN SELECT RAISE(ABORT,'Synthetic write failure'); END");db.close();
  const plan=directoryMergePlanFile(f.filename,f.doc);
  await assert.rejects(applyDirectoryMerge(f.filename,f.doc,approve(plan),f.backup),/Synthetic write failure/);
  const after=new DatabaseSync(f.filename,{readOnly:true});
  assert.equal(after.prepare('SELECT role FROM people').get().role,'fellow');
  assert.equal(after.prepare('SELECT count(*) n FROM person_role_claims').get().n,1);
  assert.equal(after.prepare("SELECT count(*) n FROM sqlite_master WHERE name='directory_sync_runs'").get().n,0);after.close();
});

test('daily lease prevents a merge and reused snapshot IDs cannot silently change content',async t=>{
  const f=fixture(t), db=openDb(f.filename);
  db.exec("CREATE TABLE IF NOT EXISTS update_lease(id TEXT PRIMARY KEY,owner TEXT,expires_at INTEGER)");
  db.prepare("INSERT INTO update_lease VALUES ('daily-refresh','synthetic',?)").run(Date.now()+60000);db.close();
  const plan=directoryMergePlanFile(f.filename,f.doc);
  await assert.rejects(applyDirectoryMerge(f.filename,f.doc,approve(plan),f.backup),/lease/);
  const clear=openDb(f.filename);clear.prepare('DELETE FROM update_lease').run();clear.close();
  await applyDirectoryMerge(f.filename,f.doc,approve(plan),f.backup);
  f.doc.data.people[0].aliases=['Alex Other Example'];withGuards(f.doc);
  const updated=directoryMergePlanFile(f.filename,f.doc);
  await assert.rejects(applyDirectoryMerge(f.filename,f.doc,approve(updated),path.join(f.folder,'second.sqlite')),/Snapshot ID/);
});

test('division transitions and unknown/cleared facts stay held without changing alumni evidence',t=>{
  const f=fixture(t);
  f.doc.data.people[0].facts.division=fact('DER');f.doc.data.people[0].facts.roleGroup=fact('der');
  f.doc.checksum=packageChecksum(f.doc);
  const plan=directoryMergePlanFile(f.filename,f.doc);
  assert.equal(plan.operations.filter(o=>o.kind==='classification').length,0);
  assert.ok(plan.held.some(h=>h.reason==='division_transition_requires_departure_review'));
  f.doc.data.people[0].facts.division={state:'cleared',value:null,observedAt:date,source:'Synthetic snapshot'};
  f.doc.checksum=packageChecksum(f.doc);
  assert.ok(directoryMergePlanFile(f.filename,f.doc).held.some(h=>h.reason==='explicit_clear_requires_separate_review'));
});

test('approved role changes queue affected papers and refresh stored roles without rewriting source authors',async t=>{
  const f=fixture(t),db=openDb(f.filename);
  db.exec('DELETE FROM person_dir_alumni');
  db.prepare("INSERT INTO aliases VALUES (?,?,?,?)").run('appcost:1','Alex Example','alex example','Synthetic snapshot');
  db.prepare("INSERT INTO person_identity_keys VALUES (?,?,?,?,?)").run('appcost:1','orcid','0000-0002-1825-0097','Synthetic observation','2026-10-20');
  const work=upsertWork(db,{sourceId:'merge-metadata-fixture',title:'Synthetic merge metadata test',authors:[{name:'Alex Example',orcid:'0000-0002-1825-0097',affiliations:['NICHD NIH']}],year:2026},'fixture');
  const raw=db.prepare('SELECT authors FROM works WHERE id=?').get(work.id).authors;
  assert.equal(db.prepare('SELECT role_group FROM metadata_author_facts WHERE work_id=?').get(work.id).role_group,'trainee');db.close();
  const plan=directoryMergePlanFile(f.filename,f.doc);
  await applyDirectoryMerge(f.filename,f.doc,approve(plan),f.backup);
  const after=new DatabaseSync(f.filename);
  assert.ok(after.prepare('SELECT 1 FROM metadata_dirty WHERE work_id=?').get(work.id));
  processMetadataChanges(after);
  assert.equal(after.prepare('SELECT role_group FROM metadata_author_facts WHERE work_id=?').get(work.id).role_group,'staff_scientist');
  assert.equal(after.prepare('SELECT authors FROM works WHERE id=?').get(work.id).authors,raw);after.close();
});

test('a conflicting second source identity holds every operation on their shared target',t=>{
  const f=fixture(t),db=openDb(f.filename);
  db.prepare('INSERT INTO directory_identity_links VALUES (?,?,?,?,?)').run('appcost','appcost:9','appcost:1','synthetic',date);db.close();
  f.doc.data.people.push({...f.doc.data.people[0],sourceId:'appcost:9',username:null});f.doc.counts.people++;
  f.doc.checksum=packageChecksum(f.doc);
  const plan=directoryMergePlanFile(f.filename,f.doc);
  assert.equal(plan.operations.length,0);
  assert.ok(plan.held.some(h=>h.reason==='shared_conflicted_identity'));
});

test('an active paid-request reservation prevents directory writes',async t=>{
  const f=fixture(t),db=openDb(f.filename);
  db.prepare('INSERT INTO ai_usage(month,model,task,tokens,status) VALUES (?,?,?,?,?)').run('2026-11','synthetic','summary',0,'reserved');db.close();
  const plan=directoryMergePlanFile(f.filename,f.doc);
  await assert.rejects(applyDirectoryMerge(f.filename,f.doc,approve(plan),f.backup),/Active AI reservation/);
  const after=new DatabaseSync(f.filename,{readOnly:true});
  assert.equal(after.prepare('SELECT role FROM people').get().role,'fellow');
  assert.equal(after.prepare('SELECT status FROM ai_usage').get().status,'reserved');after.close();
});

test('new people are held without complete guard context and depend on its explicit approval',async t=>{
  const f=fixture(t);
  f.doc.data.people.push({...f.doc.data.people[0],sourceId:'appcost:2',name:'Pat Example',username:'pat'});f.doc.counts.people++;
  f.doc.checksum=packageChecksum(f.doc);
  let plan=directoryMergePlanFile(f.filename,f.doc);
  assert.ok(plan.held.some(h=>h.reason==='complete_guard_context_required'));
  assert.equal(plan.operations.filter(o=>o.kind==='person_add').length,0);
  withGuards(f.doc);plan=directoryMergePlanFile(f.filename,f.doc);
  const person=plan.operations.find(o=>o.kind==='person_add');
  assert.ok(person.requires.includes(plan.operations.find(o=>o.kind==='guard_append').id));
  await assert.rejects(applyDirectoryMerge(f.filename,f.doc,{...approve(plan),operationIds:[person.id]},f.backup),/dependency/);
});

test('complete guard context includes an outside namesake and blocks automatic paper matching',async t=>{
  const f=fixture(t),db=openDb(f.filename);
  db.prepare("UPDATE people SET last_seen='2026-10-20' WHERE id='appcost:1'").run();
  db.prepare('INSERT INTO aliases VALUES (?,?,?,?)').run('appcost:1','Alex Example','alex example','Synthetic snapshot');
  const author={name:'Alex Example',affiliations:['NICHD NIH']};
  assert.equal(resolveAffiliatedDirectoryName(db,'nonexistent-work',0,author).personId,'appcost:1');db.close();
  withGuards(f.doc);
  f.doc.data.guards.push({sourceId:'appcost:99',name:'Alex Example',canonicalName:'Alex Example',username:'outside',observedAt:date,nedObservedAt:null});f.doc.counts.guards++;
  f.doc.checksum=packageChecksum(f.doc);
  const plan=directoryMergePlanFile(f.filename,f.doc),guard=plan.operations.find(o=>o.kind==='guard_append');
  await applyDirectoryMerge(f.filename,f.doc,{...approve(plan),operationIds:[guard.id]},f.backup);
  const after=new DatabaseSync(f.filename);
  assert.equal(resolveAffiliatedDirectoryName(after,'nonexistent-work',0,author).reason,'ambiguous_directory_name');
  assert.equal(after.prepare("SELECT count(*) n FROM people WHERE id='appcost:99'").get().n,0);after.close();
});

test('a later complete snapshot retains outside ambiguity even with older field observation dates',async t=>{
  const f=fixture(t);withGuards(f.doc);
  f.doc.data.guards.push({sourceId:'appcost:99',name:'Outside Example',canonicalName:'Outside Example',username:'outside',observedAt:date});f.doc.counts.guards++;
  f.doc.checksum=packageChecksum(f.doc);
  let plan=directoryMergePlanFile(f.filename,f.doc),guard=plan.operations.find(o=>o.kind==='guard_append');
  await applyDirectoryMerge(f.filename,f.doc,{...approve(plan),operationIds:[guard.id]},f.backup);
  f.doc.snapshot.id='next-snapshot';f.doc.snapshot.observedAt='2026-10-27T00:00:00Z';
  f.doc.data.guards[0].observedAt='2026-10-27T00:00:00Z';f.doc.checksum=packageChecksum(f.doc);
  plan=directoryMergePlanFile(f.filename,f.doc);guard=plan.operations.find(o=>o.kind==='guard_append');
  assert.equal(guard.entries.length,2);
  await applyDirectoryMerge(f.filename,f.doc,{...approve(plan),operationIds:[guard.id]},path.join(f.folder,'next-backup.sqlite'));
  const db=new DatabaseSync(f.filename,{readOnly:true});
  assert.equal(db.prepare("SELECT count(*) n FROM directory_name_guards WHERE source='AppCost sync complete guards v1' AND as_of=(SELECT MAX(as_of) FROM directory_name_guards WHERE source='AppCost sync complete guards v1')").get().n,2);db.close();
});

test('new people cannot activate an old guard with a contradictory or broader canonical name',t=>{
  const f=fixture(t),db=openDb(f.filename);
  db.prepare('INSERT INTO directory_name_guards VALUES (?,?,?,?,?,?)').run('appcost:2','Pat Example','Pat Example','old source','2026-10-20','Synthetic incomplete name');db.close();
  f.doc.data.people.push({...f.doc.data.people[0],sourceId:'appcost:2',name:'Pat J Example',username:'pat'});f.doc.counts.people++;
  withGuards(f.doc);
  const plan=directoryMergePlanFile(f.filename,f.doc);
  assert.equal(plan.operations.filter(o=>o.kind==='person_add').length,0);
  assert.ok(plan.held.some(h=>h.reason==='historical_guard_canonical_disagreement'));
});

test('new target columns preserve defaults and existing values through named inserts',async t=>{
  const f=fixture(t),db=openDb(f.filename);
  db.exec("ALTER TABLE people ADD COLUMN future_feature TEXT DEFAULT 'default';UPDATE people SET future_feature='existing'");db.close();
  f.doc.data.people.push({...f.doc.data.people[0],sourceId:'appcost:2',name:'Pat Example',username:'pat'});f.doc.counts.people++;
  withGuards(f.doc);const plan=directoryMergePlanFile(f.filename,f.doc);
  await applyDirectoryMerge(f.filename,f.doc,approve(plan),f.backup);
  const after=new DatabaseSync(f.filename,{readOnly:true});
  assert.equal(after.prepare("SELECT future_feature FROM people WHERE id='appcost:1'").get().future_feature,'existing');
  assert.equal(after.prepare("SELECT future_feature FROM people WHERE id='appcost:2'").get().future_feature,'default');after.close();
});

test('a preferred-name guard does not become independent proof for a differently expanded given name',async t=>{
  const f=fixture(t),db=openDb(f.filename);
  db.prepare("UPDATE people SET name='Christopher Example',last_seen='2026-10-20' WHERE id='appcost:1'").run();db.close();
  f.doc.data.people[0].name='Christopher Example';withGuards(f.doc);
  f.doc.data.guards.push({sourceId:'appcost:1',name:'Chris Example',canonicalName:'Christopher Example',username:'example',observedAt:date});f.doc.counts.guards++;
  f.doc.checksum=packageChecksum(f.doc);
  const plan=directoryMergePlanFile(f.filename,f.doc),guard=plan.operations.find(o=>o.kind==='guard_append');
  await applyDirectoryMerge(f.filename,f.doc,{...approve(plan),operationIds:[guard.id]},f.backup);
  const after=new DatabaseSync(f.filename);
  assert.equal(resolveAffiliatedDirectoryName(after,'nonexistent',0,{name:'Chris Example',affiliations:['NICHD NIH']}).personId,null);after.close();
});

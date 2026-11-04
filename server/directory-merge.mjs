import { DatabaseSync } from "node:sqlite";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { openSync, closeSync, statSync, readSync } from "node:fs";
import { hash, validateDirectoryPackage } from "./directory-contract.mjs";
import { previewDirectory } from "./directory-preview.mjs";
import { directoryPersonId } from "./directory-identity.mjs";
import { compatibleDirectoryName } from "./author-names.mjs";
import { normalizeName } from "./metadata-utils.mjs";
import { CLUSTER_LABELS } from "./role-clusters.mjs";

export const MERGE_RULE = "directory-merge-v3";
const run = promisify(execFile);
const source = "AppCost sync v1";
const trustedPrior = new Set([source, "AppCost directory snapshot", "AppCost DIR role clusters"]);
const timestamp = value => Date.parse(value?.length === 10 ? value + "T00:00:00Z" : value);
const exists = (db, table) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
const personId = (db, p, doc) => directoryPersonId(db, {
  person_id: p.sourceId.slice(8), nih_username: p.username, display_name: p.name, last_seen_in_ned: p.nedObservedAt,
}, doc.snapshot.observedAt);
const contentHash = doc => hash({ snapshotId: doc.snapshot.id, observedAt: doc.snapshot.observedAt, roleMappingVersion: doc.roleMappingVersion, data: doc.data });

// Sequentially populate the OS file cache before SQLite's random index checks.
// Memory use is bounded; this never replaces the full SQLite integrity check.
export function warmDirectoryFile(filename) {
  const fd = openSync(filename, "r"), buffer = Buffer.alloc(8 * 1024 * 1024);
  try { while (readSync(fd, buffer, 0, buffer.length, null)) { /* Read only; no data exported. */ } }
  finally { closeSync(fd); }
}

export function buildDirectoryMergePlan(db, input) {
  const doc = validateDirectoryPackage(input), preview = previewDirectory(db, doc);
  const reviews = Object.fromEntries(["identity_reviews", "identity_review_bindings"].map(t => [t, db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()]));
  const operations = [], held = [...preview.conflicts], ids = new Map();
  const blocked = new Set(preview.conflicts.map(c => c.sourceId));
  const blockedTargets = new Set();
  for (const p of doc.data.people.filter(p => blocked.has(p.sourceId))) {
    blockedTargets.add(p.sourceId);
    const link = db.prepare("SELECT person_id FROM directory_identity_links WHERE source_system='appcost' AND source_key=?").get(p.sourceId);
    if (link) blockedTargets.add(link.person_id);
    try { blockedTargets.add(personId(db, p, doc)); } catch { /* Conflicting bindings stay held. */ }
  }
  const add = op => { const operation = { ...op, id: hash(op) }; operations.push(operation); return operation.id; };
  const additions = new Map(), labAdditions = new Map(), blockedLabs = new Set();
  const hold = (id, field, reason) => held.push({ sourceId: id, field, reason });
  const guardSource = "AppCost sync complete guards v1";
  const latestGuardDate = db.prepare("SELECT MAX(as_of) value FROM directory_name_guards WHERE source=?").get(guardSource)?.value;
  const hasGuardContext = doc.snapshot.guardCoverage === "complete-appcost-snapshot" && Boolean(doc.data.guards)
    && (!latestGuardDate || (Number.isFinite(timestamp(latestGuardDate)) && timestamp(latestGuardDate) <= timestamp(doc.snapshot.observedAt)));
  const links = new Map(db.prepare("SELECT source_key,person_id FROM directory_identity_links WHERE source_system='appcost'").all().map(r=>[r.source_key,r.person_id]));
  const activeCanonicalNames = new Map();
  for (const g of db.prepare("SELECT person_id,canonical_name FROM directory_name_guards g WHERE as_of=(SELECT MAX(as_of) FROM directory_name_guards WHERE source=g.source)").all()) {
    const id = links.get(g.person_id) || g.person_id;
    if (!activeCanonicalNames.has(id)) activeCanonicalNames.set(id,new Set());
    activeCanonicalNames.get(id).add(normalizeName(g.canonical_name));
  }
  let guardOperation;
  if (hasGuardContext) {
    const entries = [], desired = new Set();
    for (const g of doc.data.guards) {
      let target, canonicalName = g.canonicalName;
      try {
        target = personId(db, { ...g, name: g.canonicalName }, doc);
        const existing = db.prepare("SELECT name FROM people WHERE id=?").get(target);
        if (g.canonicalConfirmed === false || blocked.has(g.sourceId) || blockedTargets.has(target) || (existing && !compatibleDirectoryName(g.canonicalName,existing.name))) target = null;
        else if (existing) canonicalName = existing.name;
        if (!compatibleDirectoryName(g.name,canonicalName)) target = null;
      } catch { target = null; }
      // Never turn a disputed legal-name observation into an alias of an existing person.
      target ||= `guard-held:${hash([g.sourceId,g.canonicalName,g.username,doc.snapshot.id])}`;
      const key = JSON.stringify([target,g.name]);
      if (desired.has(key)) continue;
      desired.add(key);
      const prior = db.prepare("SELECT canonical_name FROM directory_name_guards WHERE person_id=? AND name=? AND source=? AND as_of=?").get(target,g.name,guardSource,doc.snapshot.observedAt);
      if (prior && prior.canonical_name !== canonicalName) throw Error("Existing guard context differs; fresh snapshot required");
      if (!prior)
        entries.push({ personId: target, name: g.name, canonicalName, observedAt: g.observedAt });
    }
    if (entries.length) guardOperation = add({ kind: "guard_append", entries, source: guardSource, asOf: doc.snapshot.observedAt });
  }
  for (const p of doc.data.people) {
    if (blocked.has(p.sourceId)) continue;
    const id = personId(db, p, doc);
    if (blockedTargets.has(id)) { held.push({ sourceId: p.sourceId, reason: "shared_conflicted_identity" }); continue; }
    const old = db.prepare("SELECT * FROM people WHERE id=?").get(id);
    if (!old && !hasGuardContext) { hold(p.sourceId,"identity","complete_guard_context_required"); continue; }
    if (!old && [...(activeCanonicalNames.get(id) || [])].some(name=>name!==normalizeName(p.name))) {
      hold(p.sourceId,"identity","historical_guard_canonical_disagreement");continue;
    }
    ids.set(p.sourceId, id);
    if (!old) additions.set(id, add({ kind: "person_add", personId: id, sourceId: p.sourceId, name: p.name, username: p.username, observedAt: p.identityObservedAt, nedObservedAt: p.nedObservedAt || null,
      status: p.username && p.nedObservedAt && p.facts.status?.state === "known" && p.facts.status.value === "current" ? "current" : "unresolved", requires: guardOperation ? [guardOperation] : [] }));
    else if (old.name !== p.name || (p.username && old.username !== p.username)) hold(p.sourceId, "identity", "identity_edit_requires_separate_review");
    const roles = db.prepare("SELECT * FROM person_role_claims WHERE person_id=? AND valid_to IS NULL").all(id);
    const groups = db.prepare("SELECT * FROM person_research_role_groups WHERE person_id=?").all(id);
    const reviewedGroup = groups.some(r => /reviewed group/i.test(r.basis || ""));
    const protectedRole = roles.some(r => !trustedPrior.has(r.source)) || reviewedGroup;
    const protectedGroup = protectedRole || groups.some(r => !trustedPrior.has(r.source));
    const eligible = {}, accepted = {}, heldBeforeClassification = held.length;
    for (const field of ["role", "title", "roleGroup", "division"]) {
      const f = p.facts[field];
      if (!f || f.state === "unknown") continue;
      if (f.state !== "known") { hold(p.sourceId, field, "explicit_clear_requires_separate_review"); continue; }
      const relevant = field === "roleGroup" || field === "division" ? groups : roles;
      if ((field === "roleGroup" || field === "division" ? protectedGroup : protectedRole)) { hold(p.sourceId, field, "protected_non_appcost_or_reviewed_claim"); continue; }
      if ([old?.source_date, ...relevant.map(r => r.as_of)].filter(Boolean).some(d => !Number.isFinite(timestamp(d)) || timestamp(d) > timestamp(f.observedAt))) { hold(p.sourceId, field, "newer_existing_evidence"); continue; }
      if (field === "roleGroup" && !Object.hasOwn(CLUSTER_LABELS, f.value)) { hold(p.sourceId, field, "unrecognized_role_group"); continue; }
      if (field === "division" && !["DIR", "DER", "DEA", "NCMRR", "NICHD-other"].includes(f.value)) { hold(p.sourceId, field, "unrecognized_division"); continue; }
      const latest = relevant.filter(r => !relevant.some(other => timestamp(other.as_of) > timestamp(r.as_of)));
      const values = new Set(latest.map(r => field === "title" ? r.title : field === "role" ? r.role : r.group_key));
      if (values.size > 1) { hold(p.sourceId, field, "competing_latest_claims"); continue; }
      const recordedDivision = db.prepare("SELECT basis FROM person_affiliation_observations WHERE person_id=? AND source=? ORDER BY as_of DESC LIMIT 1").get(id, source)?.basis?.replace(/^Observed division /, "");
      const current = field === "role" ? old?.role : field === "title" ? latest[0]?.title : field === "roleGroup" ? latest[0]?.group_key : old?.is_dir ? "DIR" : recordedDivision || ({der:"DER",dea:"DEA",ncmrr:"NCMRR",nichd_other:"NICHD-other"}[latest[0]?.group_key] || null);
      if (field === "division" && old && current && current !== f.value) { hold(p.sourceId, field, "division_transition_requires_departure_review"); continue; }
      accepted[field] = f;
      if (current === f.value) continue;
      if (latest.some(r => timestamp(r.as_of) === timestamp(f.observedAt)) && field !== "division") { hold(p.sourceId, field, "same_date_disagreement"); continue; }
      eligible[field] = f;
    }
    if (eligible.role || eligible.title) {
      if (!accepted.role || !accepted.title) {
        hold(p.sourceId, "role/title", "incomplete_role_title_observation"); delete eligible.role; delete eligible.title;
      } else { eligible.role = accepted.role; eligible.title = accepted.title; }
    }
    if (held.length > heldBeforeClassification) for (const field of Object.keys(eligible)) delete eligible[field];
    // A classification is one consistent observation, never a mix of differently dated assertions.
    const dates = new Set(Object.values(eligible).map(f => f.observedAt));
    if (dates.size > 1) hold(p.sourceId, "classification", "mixed_observation_dates");
    else if (dates.size) {
      const group = eligible.roleGroup?.value, division = eligible.division?.value;
      const effectiveDir = division ? division === "DIR" : old?.is_dir === 1;
      if (group && ((["der", "dea", "ncmrr", "nichd_other"].includes(group) && effectiveDir) || (!["der", "dea", "ncmrr", "nichd_other"].includes(group) && !effectiveDir))) hold(p.sourceId, "classification", "role_division_disagreement");
      else add({ kind: "classification", personId: id, sourceId: p.sourceId, facts: eligible, requires: additions.has(id) ? [additions.get(id)] : [] });
    }
    const seenAliases = new Set(old ? [] : [normalizeName(p.name)]);
    for (const alias of p.aliases || []) {
      const normalized = normalizeName(alias);
      if (!hasGuardContext) { hold(p.sourceId,"alias","complete_guard_context_required"); continue; }
      if (normalized && !seenAliases.has(normalized) && !db.prepare("SELECT 1 FROM aliases WHERE person_id=? AND normalized=?").get(id, normalized))
        add({ kind: "alias_add", personId: id, name: alias, normalized, requires: [additions.get(id),guardOperation].filter(Boolean) });
      seenAliases.add(normalized);
    }
    if (p.facts.status?.state === "known") hold(p.sourceId, "status", "status_transition_requires_separate_evidence_review");
  }
  for (const lab of doc.data.labs) {
    const piId = lab.piSourceId ? ids.get(lab.piSourceId) : null;
    if (lab.piSourceId && !piId) { hold(lab.id, "lab", "unresolved_pi"); blockedLabs.add(lab.id); continue; }
    const old = db.prepare("SELECT * FROM labs WHERE id=?").get(lab.id);
    if (old) { if (old.name !== lab.name || old.pi_id !== piId) { hold(lab.id, "lab", "existing_lab_edit_requires_review"); blockedLabs.add(lab.id); } continue; }
    labAdditions.set(lab.id, add({ kind: "lab_add", lab, piId, requires: additions.has(piId) ? [additions.get(piId)] : [] }));
  }
  for (const m of doc.data.memberships) {
    const id = ids.get(m.personSourceId);
    const old = id && db.prepare("SELECT 1 FROM memberships WHERE person_id=? AND lab_id=? AND observed_to IS NULL").get(id, m.labId);
    if (old) continue;
    if (!id || blockedLabs.has(m.labId) || (!labAdditions.has(m.labId) && !db.prepare("SELECT 1 FROM labs WHERE id=?").get(m.labId))) { hold(m.id, "membership", "unresolved_person_or_lab"); continue; }
    if (db.prepare("SELECT 1 FROM memberships WHERE id=?").get(m.id)) { hold(m.id, "membership", "existing_membership_edit_requires_review"); continue; }
    add({ kind: "membership_add", membership: m, personId: id,
      confidence: null,
      setCurrentLab: additions.has(id) && !m.observedTo && operations.find(op => op.id === additions.get(id))?.status === "current",
      requires: [additions.get(id), labAdditions.get(m.labId)].filter(Boolean) });
  }
  const binding = { rule: MERGE_RULE, packageChecksum: doc.checksum, snapshotContentHash: contentHash(doc), directoryFingerprint: preview.databaseFingerprint, reviewFingerprint: hash(reviews) };
  return { ...binding, planId: hash({ ...binding, operations, held }), snapshotId: doc.snapshot.id, operations, held,
    counts: { eligibleOperations: operations.length, held: held.length, identityConflicts: preview.conflicts.length } };
}

export function directoryMergePlanFile(filename, doc) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try { db.exec("PRAGMA query_only=ON; BEGIN"); return buildDirectoryMergePlan(db, doc); } finally { db.close(); }
}

export function directoryMergeStatusFile(filename) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    if (!exists(db, "directory_sync_runs")) return { appliedRuns: 0 };
    const last = db.prepare("SELECT completed_at,operation_count FROM directory_sync_runs ORDER BY rowid DESC LIMIT 1").get();
    return { appliedRuns: db.prepare("SELECT count(*) n FROM directory_sync_runs").get().n,
      lastCompletedAt: last?.completed_at || null, lastOperationCount: last?.operation_count || 0,
      metadataPending: db.prepare("SELECT count(*) n FROM metadata_dirty").get().n,
      globalMetadataPending: Boolean(db.prepare("SELECT 1 FROM metadata_global_dirty LIMIT 1").get()) };
  } finally { db.close(); }
}

// Trusted operator API: approval selects operation IDs from a privately reviewed plan.
// This is not an HTTP authorization mechanism. Production approval is separate.
export async function applyDirectoryMerge(filename, input, approval, backupFile, { onStage = () => {} } = {}) {
  const doc = validateDirectoryPackage(input);
  if (!approval || !/^[a-f0-9]{64}$/.test(approval.planId || "") || !Array.isArray(approval.operationIds) || !approval.operationIds.length || new Set(approval.operationIds).size !== approval.operationIds.length || !approval.reviewedBy?.trim() || !Number.isFinite(Date.parse(approval.reviewedAt))) throw Error("Explicit reviewed operation selection required");
  const runId = hash({ planId: approval.planId, operationIds: [...approval.operationIds].sort() });
  if (!statSync(filename).isFile()) throw Error("Existing library database required");
  const db = new DatabaseSync(filename);
  try {
    db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000; PRAGMA cache_size=-65536; BEGIN");
    if (exists(db, "directory_sync_runs")) {
      const previous = db.prepare("SELECT * FROM directory_sync_runs WHERE id=?").get(runId);
      if (previous) {
        if (previous.content_hash !== contentHash(doc)) throw Error("Replay package differs");
        db.exec("ROLLBACK"); return { applied: false, replay: true, operationCount: previous.operation_count };
      }
      const prior = db.prepare("SELECT content_hash FROM directory_sync_runs WHERE snapshot_id=? LIMIT 1").get(doc.snapshot.id);
      if (prior && prior.content_hash !== contentHash(doc)) throw Error("Snapshot ID reused with different directory content");
    }
    if (exists(db, "update_lease") && db.prepare("SELECT 1 FROM update_lease WHERE id='daily-refresh' AND expires_at>?").get(Date.now())) throw Error("Daily refresh lease active");
    const plan = buildDirectoryMergePlan(db, doc);
    if (plan.planId !== approval.planId) throw Error("Stale plan; preview again");
    const selected = new Set(approval.operationIds), operations = plan.operations.filter(op => selected.has(op.id));
    if (operations.length !== selected.size || operations.some(op => op.requires?.some(id => !selected.has(id)))) throw Error("Unknown operation or unapproved dependency");
    db.exec("ROLLBACK");
    // Back up without a writer reservation: SQLite online backup can otherwise
    // wait on that same reservation. Validate both backup and live plan afterward.
    closeSync(openSync(backupFile, "wx", 0o600));
    onStage("backup_start");
    await run(process.execPath, [fileURLToPath(new URL("./directory-backup.mjs", import.meta.url)), filename, backupFile], {
      timeout: 600000, maxBuffer: 1024 * 1024, env: { PATH: process.env.PATH, NODE_NO_WARNINGS: "1" },
    });
    onStage("backup_cache_warm");
    warmDirectoryFile(backupFile);
    onStage("backup_integrity");
    const check = new DatabaseSync(backupFile, { readOnly: true });
    try {
      check.exec("PRAGMA cache_size=-65536");
      if (check.prepare("PRAGMA integrity_check").get().integrity_check !== "ok") throw Error("Backup integrity failure");
      if (buildDirectoryMergePlan(check, doc).planId !== approval.planId) throw Error("Backup does not match approved directory state");
    } finally { check.close(); }
    db.exec("BEGIN IMMEDIATE");
    onStage("merge_writes");
    if (exists(db, "update_lease") && db.prepare("SELECT 1 FROM update_lease WHERE id='daily-refresh' AND expires_at>?").get(Date.now())) throw Error("Daily refresh lease active");
    if (db.prepare("SELECT 1 FROM ai_usage WHERE status='reserved' LIMIT 1").get()) throw Error("Active AI reservation; retry after completion");
    if (buildDirectoryMergePlan(db, doc).planId !== approval.planId) throw Error("Directory changed during backup; preview again");
    db.exec(`CREATE TABLE IF NOT EXISTS directory_sync_runs(id TEXT PRIMARY KEY,snapshot_id TEXT NOT NULL,content_hash TEXT NOT NULL,plan_id TEXT NOT NULL,operation_count INTEGER NOT NULL,approval_json TEXT NOT NULL,completed_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS directory_sync_observations(run_id TEXT NOT NULL,operation_id TEXT NOT NULL,operation_json TEXT NOT NULL,PRIMARY KEY(run_id,operation_id));
      CREATE INDEX IF NOT EXISTS directory_guard_source_date ON directory_name_guards(source,as_of);`);
    for (const op of operations) {
      if (op.kind === "guard_append") {
        for (const g of op.entries) db.prepare("INSERT INTO directory_name_guards(person_id,name,canonical_name,source,as_of,basis) VALUES (?,?,?,?,?,?)").run(g.personId,g.name,g.canonicalName,op.source,op.asOf,`Complete snapshot ambiguity context; source name observation ${g.observedAt}; not identity verification`);
      } else if (op.kind === "person_add") {
        db.prepare("INSERT INTO people(id,name,username,status,role,is_pi,is_dir,current_lab_id,source_date,last_seen) VALUES (?,?,?,?,?,?,?,?,?,?)").run(op.personId, op.name, op.username, op.status, "unknown", 0, 0, null, op.observedAt, op.nedObservedAt);
        db.prepare("INSERT INTO aliases(person_id,name,normalized,source) VALUES (?,?,?,?)").run(op.personId, op.name, normalizeName(op.name), source);
        db.prepare("INSERT INTO directory_name_guards(person_id,name,canonical_name,source,as_of,basis) VALUES (?,?,?,?,?,?)").run(op.personId, op.name, op.name, source, op.observedAt, "Materialized roster identity; positive NED date separately retained; no paper match inferred");
        db.prepare("INSERT INTO person_status_claims(person_id,status,basis,observed_at,effective_from,effective_to) VALUES (?,?,?,?,?,?)").run(op.personId, op.status, source + ": initial recorded status; employment dates not inferred", op.observedAt, null, null);
      }
      else if (op.kind === "classification") {
        const old = db.prepare("SELECT * FROM people WHERE id=?").get(op.personId), f = op.facts;
        const role = f.role?.value || old.role;
        const isDir = f.division ? Number(f.division.value === "DIR") : old.is_dir;
        const isPi = f.roleGroup ? Number(f.roleGroup.value === "pi" && isDir === 1) : old.is_pi;
        db.prepare("UPDATE people SET role=?,is_dir=?,is_pi=? WHERE id=?").run(role, isDir, isPi, op.personId);
        if (f.role || f.title) db.prepare("INSERT INTO person_role_claims(person_id,role,title,source,as_of,valid_from,valid_to) VALUES (?,?,?,?,?,?,?)").run(op.personId, role, f.title?.value || null, source, (f.role || f.title).observedAt, null, null);
        if (f.roleGroup) db.prepare("INSERT INTO person_research_role_groups(person_id,group_key,source,as_of,basis) VALUES (?,?,?,?,?)").run(op.personId, f.roleGroup.value, source, f.roleGroup.observedAt, "Explicitly reviewed directory sync operation");
        if (f.division) {
          db.prepare("INSERT INTO person_affiliation_observations(person_id,ic,source,as_of,active_in_ned,basis) VALUES (?,?,?,?,?,?)").run(op.personId, "NICHD", source, f.division.observedAt, null, `Observed division ${f.division.value}`);
          if (isDir) db.prepare("INSERT OR IGNORE INTO person_dir_history(person_id,source,as_of,basis) VALUES (?,?,?,?)").run(op.personId, source, f.division.observedAt, "Positive DIR observation; employment dates not inferred");
        }
      } else if (op.kind === "alias_add") db.prepare("INSERT INTO aliases(person_id,name,normalized,source) VALUES (?,?,?,?)").run(op.personId, op.name, op.normalized, source);
      else if (op.kind === "lab_add") db.prepare("INSERT INTO labs(id,name,pi_id,source_date) VALUES (?,?,?,?)").run(op.lab.id, op.lab.name, op.piId, op.lab.observedAt);
      else if (op.kind === "membership_add") {
        db.prepare("INSERT INTO memberships(id,person_id,lab_id,observed_from,observed_to,basis,confidence) VALUES (?,?,?,?,?,?,?)").run(op.membership.id, op.personId, op.membership.labId, op.membership.observedFrom, op.membership.observedTo, source + "; snapshot observation, not employment dates", op.confidence);
        if (op.setCurrentLab) db.prepare("UPDATE people SET current_lab_id=? WHERE id=? AND current_lab_id IS NULL").run(op.membership.labId, op.personId);
      }
      else throw Error("Unsupported merge operation");
      db.prepare("INSERT INTO directory_sync_observations(run_id,operation_id,operation_json) VALUES (?,?,?)").run(runId, op.id, JSON.stringify(op));
    }
    if (db.prepare("PRAGMA foreign_key_check").get()) throw Error("Merge foreign-key failure");
    db.prepare("INSERT INTO directory_sync_runs(id,snapshot_id,content_hash,plan_id,operation_count,approval_json,completed_at) VALUES (?,?,?,?,?,?,?)").run(runId, doc.snapshot.id, contentHash(doc), plan.planId, operations.length, JSON.stringify({ ...approval, mergeRule: MERGE_RULE, packageChecksum: doc.checksum, backupReference: backupFile }), new Date().toISOString());
    db.exec("COMMIT");
    return { applied: true, replay: false, operationCount: operations.length, metadataRefresh: "queued_by_existing_triggers", backupReference: backupFile };
  } catch (error) { if (db.isTransaction) db.exec("ROLLBACK"); throw error; }
  finally { db.close(); }
}

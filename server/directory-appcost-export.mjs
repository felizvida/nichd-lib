import { DatabaseSync } from "node:sqlite";
import { openSync, writeFileSync, closeSync, linkSync, rmSync, fsyncSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { directoryCluster, CLUSTER_RULE, CLUSTER_LABELS } from "./role-clusters.mjs";
import { validateDirectoryPackage, packageChecksum, hash } from "./directory-contract.mjs";

export const ADAPTER_VERSION = "appcost-snapshot-adapter-2";
const required = {
  local_directory_snapshot: ["local_directory_snapshot_id", "as_of_date", "source_system", "built_at"],
  local_directory_person: ["local_directory_snapshot_id", "person_id", "display_name", "nih_username", "role_type", "role_title", "last_seen_in_ned", "ned_ic", "active_in_ned", "is_pi", "is_dir_person", "is_der_person", "is_dea_person", "is_ncmrr_person", "research_role_cluster", "current_lab_id", "current_lab_name", "current_pi_person_id", "local_directory_person_id"],
  local_directory_alias: ["local_directory_snapshot_id", "local_directory_person_id", "alias_type", "alias_value"],
  person_ned_snapshot: ["person_id", "observed_date", "ic"],
};
const nullable = value => value == null || String(value).trim() === "" ? null : String(value).trim();
function day(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "") || new Date(value).toISOString().slice(0, 10) !== value)
    throw Error("Unsupported AppCost snapshot date");
  return value + "T00:00:00Z";
}

export function exportAppcostSnapshot(db, { exportedAt = new Date().toISOString() } = {}) {
  const schema = {};
  for (const [table, columns] of Object.entries(required)) {
    schema[table] = db.prepare(`PRAGMA table_info("${table}")`).all().map(c => ({ name: c.name, type: c.type }));
    if (columns.some(c => !schema[table].some(existing => existing.name === c)))
      throw Error("Unsupported AppCost source schema; adapter update required");
  }
  const snapshot = db.prepare("SELECT local_directory_snapshot_id,as_of_date,source_system,built_at FROM local_directory_snapshot ORDER BY as_of_date DESC,local_directory_snapshot_id DESC LIMIT 1").get();
  if (!snapshot || snapshot.source_system !== "ned_snapshot" || !snapshot.built_at)
    throw Error("No completed supported directory snapshot");
  const asOf = day(snapshot.as_of_date);
  const all = db.prepare(`SELECT ${required.local_directory_person.join(",")} FROM local_directory_person WHERE local_directory_snapshot_id=? ORDER BY person_id`).all(snapshot.local_directory_snapshot_id);
  if (!all.length) throw Error("Empty AppCost directory snapshot");
  for (const row of all) {
    if (!Number.isSafeInteger(row.person_id) || row.person_id < 1)
      throw Error("Unsupported AppCost person identifier type");
    for (const key of ["active_in_ned", "is_pi", "is_dir_person", "is_der_person", "is_dea_person", "is_ncmrr_person"])
      if (row[key] !== 0 && row[key] !== 1) throw Error("Unsupported AppCost classification flag semantics");
    for (const key of ["current_lab_id", "current_pi_person_id"])
      if (row[key] != null && (!Number.isSafeInteger(row[key]) || row[key] < 1))
        throw Error("Unsupported AppCost relationship identifier type");
  }
  const historical = new Set(db.prepare("SELECT DISTINCT person_id FROM person_ned_snapshot WHERE observed_date<=? AND (ic LIKE 'NICHD%' OR ic LIKE '%Child Health%')").all(snapshot.as_of_date).map(r => r.person_id));
  const selected = new Map(all.filter(r => /^NICHD(?:\b|\s*\()/i.test(r.ned_ic || "") || r.is_dir_person === 1 || historical.has(r.person_id)).map(r => [r.person_id, r]));
  const byId = new Map(all.map(r => [r.person_id, r]));
  const guards = new Map();
  const addGuard = (r, name) => {
    if (String(name || "").includes("@")) throw Error("Contact-like value in directory name field");
    if (!nullable(name)) return; // A nameless entry cannot disambiguate a printed author name.
    const nedDay = nullable(r.last_seen_in_ned)?.slice(0,10);
    const g = { sourceId: `appcost:${r.person_id}`, name: nullable(name), canonicalName: nullable(r.display_name) || nullable(name), canonicalConfirmed: Boolean(nullable(r.display_name)),
      username: nullable(r.nih_username)?.toLowerCase() || null, observedAt: asOf, nedObservedAt: nedDay ? day(nedDay) : null };
    guards.set(JSON.stringify([g.sourceId,g.name]),g);
  };
  for (const r of all) addGuard(r,r.display_name);
  for (const alias of db.prepare(`SELECT d.person_id,a.alias_value FROM local_directory_alias a JOIN local_directory_person d USING(local_directory_person_id)
    WHERE a.local_directory_snapshot_id=? AND d.local_directory_snapshot_id=a.local_directory_snapshot_id AND a.alias_type='name' ORDER BY d.person_id,a.alias_value`).all(snapshot.local_directory_snapshot_id))
    addGuard(byId.get(alias.person_id),alias.alias_value);
  // Include referenced PI identities explicitly, even when only historical context qualifies them.
  for (const r of selected.values()) {
    if (r.current_lab_id != null && r.current_pi_person_id != null && !selected.has(r.current_pi_person_id)) {
      const pi = byId.get(r.current_pi_person_id);
      if (!pi) throw Error("Unresolved snapshot PI reference");
      selected.set(pi.person_id, pi);
    }
  }
  const source = "AppCost materialized directory snapshot (as-of classification, not a fresh NED lookup)";
  const fact = value => ({ state: value == null ? "unknown" : "known", value, observedAt: asOf, source, precision: "day" });
  const people = [], labs = new Map(), memberships = [];
  for (const r of [...selected.values()].sort((a, b) => a.person_id - b.person_id)) {
    const recordedGroup = nullable(r.research_role_cluster);
    const group = recordedGroup && recordedGroup !== "unknown" && !Object.hasOwn(CLUSTER_LABELS, recordedGroup)
      ? recordedGroup : directoryCluster(r);
    const divisions = [["DIR",r.is_dir_person],["DER",r.is_der_person],["DEA",r.is_dea_person],["NCMRR",r.is_ncmrr_person]].filter(([,v]) => v === 1);
    const division = divisions.length === 1 ? divisions[0][0] : !divisions.length && /^NICHD\b/i.test(r.ned_ic || "") ? "NICHD-other" : null;
    const labId = r.current_lab_id == null ? null : `lab:${r.current_lab_id}`;
    const nedDay = nullable(r.last_seen_in_ned)?.slice(0,10);
    const nedObservedAt = nedDay ? day(nedDay) : null;
    if (nedObservedAt && nedObservedAt > asOf) throw Error("Snapshot contains future NED observation");
    people.push({ sourceId: `appcost:${r.person_id}`, name: nullable(r.display_name),
      username: nullable(r.nih_username)?.toLowerCase() || null, identityObservedAt: asOf,
      nedObservedAt, identityPrecision: "day", facts: {
        // Zero can be a materialized default; it is not independent evidence of departure.
        status: fact(r.active_in_ned === 1 ? "current" : null),
        role: fact(nullable(r.role_type)), title: fact(nullable(r.role_title)),
        roleGroup: fact(group === "unknown" ? null : group), division: fact(division), labId: fact(labId),
      } });
    if (labId) {
      const lab = { id: labId, name: nullable(r.current_lab_name),
        piSourceId: r.current_pi_person_id == null ? null : `appcost:${r.current_pi_person_id}`, observedAt: asOf };
      if (labs.has(labId) && hash(labs.get(labId)) !== hash(lab)) throw Error("Inconsistent snapshot lab context");
      labs.set(labId, lab);
      memberships.push({ id: `snapshot-membership:${r.person_id}:${r.current_lab_id}`, personSourceId: `appcost:${r.person_id}`, labId,
        observedFrom: asOf, observedTo: null, source, precision: "day" });
    }
  }
  const doc = { format: "nichd-directory", schemaVersion: "1.2", roleMappingVersion: CLUSTER_RULE,
    producer: { name: "appcost", version: ADAPTER_VERSION, sourceSchemaFingerprint: hash(schema) },
    snapshot: { id: `appcost-snapshot:${snapshot.local_directory_snapshot_id}:${snapshot.as_of_date}`, observedAt: asOf, exportedAt,
      scope: "nichd-current-and-historical", complete: true, guardCoverage: "complete-appcost-snapshot", precision: "day", sourceBuiltAt: snapshot.built_at },
    counts: { people: people.length, labs: labs.size, memberships: memberships.length, guards: guards.size },
    data: { people, labs: [...labs.values()], memberships, guards: [...guards.values()] } };
  doc.checksum = packageChecksum(doc);
  return validateDirectoryPackage(doc);
}

export function exportAppcostFile(filename, options) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try { db.exec("PRAGMA query_only=ON; BEGIN"); return exportAppcostSnapshot(db, options); }
  finally { db.close(); }
}

export function publishDirectoryPackage(filename, doc) {
  const contents = JSON.stringify(validateDirectoryPackage(doc));
  if (Buffer.byteLength(contents) > 32 * 1024 * 1024) throw Error("Directory package exceeds 32 MiB");
  const temporary = path.join(path.dirname(filename), `.directory-${randomUUID()}.tmp`);
  let fd;
  try {
    fd = openSync(temporary, "wx", 0o600);
    writeFileSync(fd, contents);
    fsyncSync(fd);
    closeSync(fd); fd = undefined;
    // Atomic publication without replacing an existing destination or following a symlink.
    linkSync(temporary, filename);
  } finally {
    if (fd !== undefined) closeSync(fd);
    rmSync(temporary, { force: true });
  }
}

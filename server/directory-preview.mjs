import { DatabaseSync } from "node:sqlite";
import { directoryPersonId } from "./directory-identity.mjs";
import { compatibleDirectoryName } from "./author-names.mjs";
import { CLUSTER_LABELS } from "./role-clusters.mjs";
import { hash, validateDirectoryPackage } from "./directory-contract.mjs";

export const PREVIEW_RULE = "directory-preview-v2";
const tables = ["people", "aliases", "labs", "memberships", "directory_identity_links", "person_role_claims", "person_status_claims", "person_research_role_groups", "person_dir_history", "person_dir_alumni", "person_role_history_evidence", "directory_name_guards", "directory_profile_observations", "person_identity_keys", "person_affiliation_observations", "directory_person_context"];
const columns = { status: "status", role: "role", roleGroup: null, title: null, division: null, labId: "current_lab_id" };
const newer = (a, b) => Date.parse(a.length === 10 ? a + "T00:00:00Z" : a) > Date.parse(b);

// The caller supplies a genuinely read-only connection. No openDb/schema initialization.
export function previewDirectory(db, input) {
  const doc = validateDirectoryPackage(input);
  const stored = Object.fromEntries(tables.map(t => [t, db.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all()]));
  const databaseFingerprint = hash(Object.fromEntries(tables.map(t => [t, {
    columns: db.prepare(`PRAGMA table_info("${t}")`).all(), rows: stored[t],
  }])));
  const peopleById = new Map(stored.people.map(p => [p.id, p]));
  const aliases = new Set(stored.aliases.map(a => JSON.stringify([a.person_id, a.name])));
  const datesByPerson = new Map(stored.people.map(p => [p.id, [p.source_date].filter(Boolean)]));
  for (const [table, column] of [["person_role_claims", "as_of"], ["person_status_claims", "observed_at"], ["person_research_role_groups", "as_of"]])
    for (const row of stored[table])
      if (row[column] && datesByPerson.has(row.person_id)) datesByPerson.get(row.person_id).push(row[column]);
  const changes = [], conflicts = [], seen = new Set();
  for (const p of doc.data.people) {
    let id;
    try {
      id = directoryPersonId(db, { person_id: p.sourceId.slice(8), nih_username: p.username, display_name: p.name, last_seen_in_ned: p.nedObservedAt }, doc.snapshot.observedAt);
    } catch {
      conflicts.push({ sourceId: p.sourceId, reason: "identity_conflict" });
      continue;
    }
    const old = peopleById.get(id);
    if (seen.has(id)) { conflicts.push({ sourceId: p.sourceId, reason: "multiple_source_records_for_person" }); continue; }
    seen.add(id);
    if (!old) {
      changes.push({ sourceId: p.sourceId, kind: "new_person", disposition: "review_required" });
      const group = p.facts.roleGroup;
      if (group?.state === "known" && !Object.hasOwn(CLUSTER_LABELS, group.value))
        changes.push({ sourceId: p.sourceId, field: "roleGroup", proposed: group.value, disposition: "unrecognized_role_group" });
      continue;
    }
    if (!compatibleDirectoryName(p.name, old.name)) {
      conflicts.push({ sourceId: p.sourceId, reason: "incompatible_name" });
      continue;
    }
    for (const [field, proposed, current] of [["name", p.name, old.name], ["username", p.username, old.username]])
      if (proposed !== current) changes.push({ sourceId: p.sourceId, personId: id, field, proposed,
        disposition: newer(old.source_date, p.identityObservedAt) ? "retain_newer_existing" : "review_required" });
    for (const alias of p.aliases || [])
      if (!aliases.has(JSON.stringify([id, alias])))
        changes.push({ sourceId: p.sourceId, personId: id, field: "alias", proposed: alias, disposition: "review_required" });
    for (const [field, column] of Object.entries(columns)) {
      const fact = p.facts[field];
      if (!fact) continue;
      // Conservative horizon includes all role/status claims, including reviewed evidence.
      const dates = datesByPerson.get(id);
      let disposition = "review_required";
      if (fact.state === "unknown") disposition = "retain_existing_unknown_source";
      else if (dates.some(date => newer(date, fact.observedAt))) disposition = "retain_newer_existing";
      else if (field === "roleGroup" && fact.state === "known" && !Object.hasOwn(CLUSTER_LABELS, fact.value)) disposition = "unrecognized_role_group";
      else if (column && fact.state === "known" && old[column] === fact.value) disposition = "unchanged";
      changes.push({ sourceId: p.sourceId, personId: id, field, state: fact.state, proposed: fact.value, observedAt: fact.observedAt, disposition });
    }
  }
  for (const lab of doc.data.labs) {
    const old = stored.labs.find(r => r.id === lab.id);
    changes.push({ kind: "lab", sourceId: lab.id, proposed: lab,
      disposition: old && newer(old.source_date, lab.observedAt) ? "retain_newer_existing" : "review_required" });
  }
  for (const membership of doc.data.memberships)
    changes.push({ kind: "membership", sourceId: membership.id, proposed: membership, disposition: "review_required" });
  const counts = {};
  for (const c of changes) counts[c.disposition] = (counts[c.disposition] || 0) + 1;
  const binding = { packageChecksum: doc.checksum, databaseFingerprint, rule: PREVIEW_RULE };
  return {
    ...binding, planId: hash(binding), snapshotId: doc.snapshot.id,
    previewOnly: true, applySupported: false,
    counts: { ...counts, conflicts: conflicts.length, incomingPeople: doc.counts.people,
      newPersonCandidates: changes.filter(c => c.kind === "new_person").length,
      existingPeopleNotResolvedFromPackage: stored.people.filter(p => !seen.has(p.id)).length,
      incomingLabs: doc.counts.labs, incomingMemberships: doc.counts.memberships },
    // Relationship/name/alias changes require a later reviewed merge implementation.
    relationshipDisposition: "review_required", changes, conflicts,
  };
}

export function previewDirectoryFile(filename, input) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON; BEGIN");
    return previewDirectory(db, input);
  } finally { db.close(); }
}

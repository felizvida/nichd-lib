import { DatabaseSync } from "node:sqlite";
import { backup } from "node:sqlite";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { openDb, setSetting } from "./db.mjs";
import { roleCategory } from "./knowledge.mjs";
import { directoryPersonId } from "./directory-identity.mjs";
import {
  HAS_DIR_HISTORY_SQL,
  DIR_ALUM_SQL,
  recordDirHistory,
  recordDirAlumni,
  observeDirDeparture,
  nonDirReportingEvidence,
} from "./alumni.mjs";
import {
  CLUSTER_RULE,
  reviewedDirectoryGroup,
  storeDirectoryGroup,
} from "./role-clusters.mjs";

export function refreshRoleClusters(db, sourcePath, { apply = false } = {}) {
  const source = new DatabaseSync(sourcePath, { readOnly: true });
  const audit = {
    rule: CLUSTER_RULE,
    applied: apply,
    matchedPeople: 0,
    skippedAbsent: 0,
    skippedStale: 0,
    identityConflicts: [],
    activeDirGroups: {},
    activeGroups: {},
    updatedAuthorshipRoles: 0,
    newAuthorIdentities: 0,
  };
  try {
    const snapshot = source
      .prepare(
        "SELECT * FROM local_directory_snapshot ORDER BY as_of_date DESC,local_directory_snapshot_id DESC LIMIT 1",
      )
      .get();
    if (!snapshot) throw Error("No AppCost directory snapshot");
    audit.asOf = snapshot.as_of_date;
    audit.sourceSnapshot = snapshot.snapshot_label;
    audit.sourceSnapshotId = snapshot.local_directory_snapshot_id;
    const rows = source
      .prepare(
        `SELECT d.*,p.active_flag FROM local_directory_person d
      JOIN person p USING(person_id) WHERE local_directory_snapshot_id=?`,
      )
      .all(snapshot.local_directory_snapshot_id);
    const person = db.prepare("SELECT * FROM people WHERE id=?");
    const outsideDir = nonDirReportingEvidence(
      source,
      snapshot.as_of_date,
      rows.map((r) => r.person_id),
    );
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const row of rows) {
        let id;
        try {
          id = directoryPersonId(db, row, snapshot.as_of_date);
        } catch {
          audit.identityConflicts.push(`appcost:${row.person_id}`);
          continue;
        }
        const old = person.get(id);
        if (!old) {
          audit.skippedAbsent++;
          continue;
        }
        if (old.source_date > snapshot.as_of_date) {
          audit.skippedStale++;
          continue;
        }
        // A stable-key conflict needs an identity review, not a color refresh.
        if (
          old.username &&
          row.nih_username &&
          old.username.toLowerCase() !== row.nih_username.toLowerCase()
        ) {
          audit.identityConflicts.push(id);
          continue;
        }
        if (old.is_dir === 1)
          recordDirHistory(
            db,
            id,
            "Library captured DIR affiliation",
            old.source_date,
            "Retained positive DIR evidence from the earlier library directory record; observation date only",
          );
        const hasDirHistory = Boolean(
          db
            .prepare("SELECT 1 FROM person_dir_history WHERE person_id=?")
            .get(id),
        );
        if (old.status === "alumni" && hasDirHistory)
          recordDirAlumni(
            db,
            id,
            "Retained prior DIR alumni status",
            old.source_date,
            "Existing DIR alumni status retained before directory refresh; departure date unknown",
          );
        const status =
          row.active_flag === 0 || row.active_in_ned === 0
            ? row.is_dir_person || hasDirHistory || old.status === "alumni"
              ? "alumni"
              : "unresolved"
            : row.active_flag === 1 && row.active_in_ned === 1
              ? "current"
              : "unresolved";
        db.prepare(
          "UPDATE people SET role=?,is_pi=?,is_dir=?,status=?,source_date=? WHERE id=?",
        ).run(
          row.role_type,
          row.is_pi,
          row.is_dir_person,
          status,
          snapshot.as_of_date,
          id,
        );
        db.prepare(
          "INSERT OR REPLACE INTO person_role_claims VALUES (?,?,?,?,?,NULL,NULL)",
        ).run(
          id,
          row.role_type,
          row.role_title,
          "AppCost directory snapshot",
          snapshot.as_of_date,
        );
        if (row.is_dir_person === 1)
          recordDirHistory(
            db,
            id,
            "AppCost observed DIR affiliation",
            snapshot.as_of_date,
            "Positive DIR flag in the dated directory snapshot; observation date, not employment dates",
          );
        observeDirDeparture(
          db,
          id,
          row,
          status,
          snapshot.as_of_date,
          outsideDir.get(row.person_id),
        );
        const group = storeDirectoryGroup(
          db,
          row,
          snapshot.as_of_date,
          reviewedDirectoryGroup(source, row.person_id, snapshot.as_of_date),
          id,
        );
        if (status === "current" && row.is_dir_person)
          audit.activeDirGroups[group] =
            (audit.activeDirGroups[group] || 0) + 1;
        if (status === "current")
          audit.activeGroups[group] = (audit.activeGroups[group] || 0) + 1;
        const historicalPerson = db
          .prepare(
            `SELECT p.*,${HAS_DIR_HISTORY_SQL} has_dir_history,${DIR_ALUM_SQL} dir_alum FROM people p WHERE p.id=?`,
          )
          .get(id);
        const displayRole = roleCategory(historicalPerson, null, {
          group_key: group,
        });
        audit.updatedAuthorshipRoles += db
          .prepare(
            `UPDATE authorships SET role=?,role_as_of=?
          WHERE person_id=? AND identity_status='verified'
          AND work_id IN (SELECT id FROM works WHERE review_status!='excluded')
          AND (role IS NOT ? OR role_as_of IS NOT ?)`,
          )
          .run(
            displayRole,
            snapshot.as_of_date,
            id,
            displayRole,
            snapshot.as_of_date,
          ).changes;
        audit.matchedPeople++;
      }
      setSetting(db, "directory-role-clusters", {
        rule: CLUSTER_RULE,
        asOf: snapshot.as_of_date,
        snapshot: snapshot.snapshot_label,
        refreshedAt: new Date().toISOString(),
        scope:
          "Roles only; existing canonical people and verified authorships; no new identity links",
      });
      if (db.prepare("PRAGMA foreign_key_check").get())
        throw Error("Foreign-key integrity failure");
      db.exec(apply ? "COMMIT" : "ROLLBACK");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return audit;
  } finally {
    source.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [source, filename] = process.argv.slice(2);
  if (!source || !filename)
    throw Error(
      "Usage: node server/refresh-role-clusters.mjs APPCOST_DB LIBRARY_DB [--apply]",
    );
  const apply = process.argv.includes("--apply");
  // Backup before schema initialization or any role updates.
  let backupFile = null;
  if (apply && existsSync(filename)) {
    const original = new DatabaseSync(filename, { readOnly: true });
    try {
      const folder = path.join(path.dirname(filename), "backups");
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      backupFile = path.join(
        folder,
        `before-role-clusters-${Date.now()}.sqlite`,
      );
      await backup(original, backupFile);
    } finally {
      original.close();
    }
  }
  const db = openDb(filename);
  try {
    const audit = { ...refreshRoleClusters(db, source, { apply }), backupFile };
    const folder = path.join(path.dirname(filename), "operations");
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(folder, `role-clusters-${Date.now()}.json`),
      JSON.stringify(audit, null, 2),
      { mode: 0o600 },
    );
    console.log(JSON.stringify(audit, null, 2));
  } finally {
    db.close();
  }
}

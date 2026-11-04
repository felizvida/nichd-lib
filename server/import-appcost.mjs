import { DatabaseSync } from "node:sqlite";
import { openDb, normalizeName, setSetting, digest } from "./db.mjs";
import { normalizeOrcid } from "./metadata-utils.mjs";
import { importDirectoryContext } from "./directory-context.mjs";
import { directoryPersonId } from "./directory-identity.mjs";
import {
  recordDirHistory,
  recordDirAlumni,
  observeDirDeparture,
  nonDirReportingEvidence,
} from "./alumni.mjs";
import {
  reviewedDirectoryGroup,
  storeDirectoryGroup,
} from "./role-clusters.mjs";

export function importAppcost(db, filename) {
  const source = new DatabaseSync(filename, { readOnly: true });
  try {
    const snapshot = source
      .prepare(
        "SELECT * FROM local_directory_snapshot ORDER BY as_of_date DESC,local_directory_snapshot_id DESC LIMIT 1",
      )
      .get();
    if (!snapshot) throw new Error("No directory snapshot found");
    const rows = source
      .prepare(
        `SELECT d.*,p.active_flag,p.last_ned_ic FROM local_directory_person d JOIN person p USING(person_id) WHERE d.local_directory_snapshot_id=? AND (d.ned_ic LIKE 'NICHD%' OR d.is_dir_person=1 OR EXISTS (SELECT 1 FROM person_ned_snapshot n WHERE n.person_id=p.person_id AND n.ic LIKE 'NICHD%'))`,
      )
      .all(snapshot.local_directory_snapshot_id);
    const ids = new Set(rows.map((r) => r.person_id));
    const outsideDir = nonDirReportingEvidence(source, snapshot.as_of_date, [
      ...ids,
    ]);
    const labs = source.prepare("SELECT * FROM lab").all();
    const hasHistory = Boolean(
      source
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='person_role_history'",
        )
        .get(),
    );
    db.exec("BEGIN IMMEDIATE");
    try {
      const personIds = new Map();
      for (const r of rows) {
        const id = directoryPersonId(db, r, snapshot.as_of_date, {
          register: true,
        });
        personIds.set(r.person_id, id);
        const previous = db
          .prepare("SELECT is_dir,status,source_date FROM people WHERE id=?")
          .get(id);
        if (previous?.is_dir === 1)
          recordDirHistory(
            db,
            id,
            "Library captured DIR affiliation",
            previous.source_date,
            "Retained positive DIR evidence from the earlier library directory record; observation date only",
          );
        if (
          previous?.status === "alumni" &&
          db
            .prepare("SELECT 1 FROM person_dir_history WHERE person_id=?")
            .get(id)
        )
          recordDirAlumni(
            db,
            id,
            "Retained prior DIR alumni status",
            previous.source_date,
            "Existing DIR alumni status retained before directory refresh; departure date unknown",
          );
        const confirmed = source
          .prepare(
            "SELECT 1 FROM person_annotation WHERE person_id=? AND annotation_type='nih_status' AND annotation_value='left_nih' AND valid_to IS NULL",
          )
          .get(r.person_id);
        const capturedInactiveDir =
          Boolean(
            r.is_dir_person ||
            db
              .prepare("SELECT 1 FROM person_dir_history WHERE person_id=?")
              .get(id),
          ) &&
          (r.active_flag === 0 || r.active_in_ned === 0);
        const status =
          confirmed || capturedInactiveDir
            ? "alumni"
            : r.active_flag && r.active_in_ned
              ? "current"
              : "unresolved";
        db.prepare(
          `INSERT INTO people VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,username=excluded.username,status=excluded.status,role=excluded.role,is_pi=excluded.is_pi,is_dir=excluded.is_dir,current_lab_id=excluded.current_lab_id,source_date=excluded.source_date,last_seen=CASE WHEN excluded.last_seen IS NULL OR people.last_seen>excluded.last_seen THEN people.last_seen ELSE excluded.last_seen END WHERE people.source_date<=excluded.source_date`,
        ).run(
          id,
          r.display_name,
          r.nih_username,
          status,
          r.role_type,
          r.is_pi,
          r.is_dir_person,
          status === "current" && r.current_lab_id
            ? `lab:${r.current_lab_id}`
            : null,
          snapshot.as_of_date,
          r.last_seen_in_ned,
        );
        if (r.is_dir_person === 1)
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
          r,
          status,
          snapshot.as_of_date,
          outsideDir.get(r.person_id),
        );
        db.prepare(
          "INSERT OR REPLACE INTO person_status_claims VALUES (?,?,?,?,?,?)",
        ).run(
          id,
          status,
          capturedInactiveDir
            ? "User-authorized policy: captured DIR plus explicit inactive source flag; departure date unknown"
            : confirmed
              ? "Source user-confirmed NIH departure; departure date not inferred"
              : "AppCost directory observed status",
          capturedInactiveDir || confirmed
            ? new Date().toISOString()
            : snapshot.as_of_date,
          null,
          null,
        );
        const names = [
          r.display_name,
          ...source
            .prepare(
              "SELECT alias_value FROM person_alias WHERE person_id=? AND alias_type='name'",
            )
            .all(r.person_id)
            .map((a) => a.alias_value),
        ];
        for (const name of names)
          db.prepare("INSERT OR IGNORE INTO aliases VALUES (?,?,?,?)").run(
            id,
            name,
            normalizeName(name),
            "appcost",
          );
        if (r.role_type)
          db.prepare(
            "INSERT OR REPLACE INTO person_role_claims VALUES (?,?,?,?,?,?,?)",
          ).run(
            id,
            r.role_type,
            r.role_title || null,
            "AppCost directory snapshot",
            snapshot.as_of_date,
            null,
            null,
          );
        storeDirectoryGroup(
          db,
          r,
          snapshot.as_of_date,
          reviewedDirectoryGroup(source, r.person_id, snapshot.as_of_date),
          id,
        );
        if (hasHistory)
          for (const h of source
            .prepare("SELECT * FROM person_role_history WHERE person_id=?")
            .all(r.person_id))
            db.prepare(
              "INSERT OR REPLACE INTO person_role_history_evidence VALUES (?,?,?,?,?,?,?,?)",
            ).run(
              `appcost-role:${h.person_role_history_id}`,
              id,
              h.role_type,
              h.title_text,
              h.organization_code,
              h.valid_from,
              h.valid_to,
              h.source_system,
            );
        const publicKeys = [
          ...(r.primary_email
            ? [{ alias_type: "email", alias_value: r.primary_email }]
            : []),
          ...source
            .prepare(
              "SELECT alias_type,alias_value FROM person_alias WHERE person_id=? AND alias_type IN ('email','orcid')",
            )
            .all(r.person_id),
        ];
        for (const key of publicKeys) {
          const email = String(key.alias_value || "")
            .trim()
            .toLowerCase();
          const orcid =
            key.alias_type === "orcid" ? normalizeOrcid(email) : null;
          if (
            orcid ||
            (key.alias_type === "email" &&
              /^[^\s@]+@(?:[a-z0-9.-]+\.)?nih\.gov$/.test(email))
          )
            db.prepare(
              "INSERT OR IGNORE INTO person_identity_keys VALUES (?,?,?,?,?)",
            ).run(
              id,
              orcid ? "orcid" : "nih_email_sha256",
              orcid || digest(email),
              "AppCost directory/alias",
              snapshot.as_of_date,
            );
        }
      }
      importDirectoryContext(db, source, rows, snapshot.as_of_date, {
        personIds,
      });
      const includedLabs = new Set();
      for (const l of labs) {
        if (
          !ids.has(l.pi_person_id) &&
          !rows.some((r) => r.current_lab_id === l.lab_id)
        )
          continue;
        includedLabs.add(l.lab_id);
        db.prepare(
          "INSERT INTO labs VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,source_date=excluded.source_date",
        ).run(
          `lab:${l.lab_id}`,
          l.lab_name,
          ids.has(l.pi_person_id) ? personIds.get(l.pi_person_id) : null,
          snapshot.as_of_date,
        );
      }
      for (const m of source.prepare("SELECT * FROM lab_membership").all()) {
        if (!ids.has(m.person_id) || !includedLabs.has(m.lab_id)) continue;
        db.prepare(
          "INSERT INTO memberships VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET observed_to=excluded.observed_to,basis=excluded.basis,confidence=excluded.confidence",
        ).run(
          `membership:${m.lab_membership_id}`,
          personIds.get(m.person_id),
          `lab:${m.lab_id}`,
          m.valid_from,
          m.valid_to,
          m.attribution_method,
          m.confidence,
        );
      }
      // The source snapshot date is not a new NED lookup or an employment start/end date.
      setSetting(db, "directory", {
        source: "AppCost local directory",
        asOf: snapshot.as_of_date,
        snapshot: snapshot.snapshot_label,
        importedAt: new Date().toISOString(),
        count: rows.length,
        alumniPolicy:
          "User-authorized: all captured inactive DIR people are alumni. Unknown status is not inactivity; no departure dates inferred.",
        scope:
          "NICHD affiliation or historical NICHD evidence; DIR and other NICHD scope remain distinct",
      });
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    return { imported: rows.length, asOf: snapshot.as_of_date };
  } finally {
    source.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const filename = process.argv[2];
  if (!filename)
    throw new Error(
      "Usage: npm run import:people -- /absolute/path/to/appcost.sqlite",
    );
  const db = openDb();
  try {
    console.log(JSON.stringify(importAppcost(db, filename), null, 2));
  } finally {
    db.close();
  }
}

// Positive historical evidence survives current directory/organization changes.
// "Other alum" is the residual group, not proof of never having served in DIR.
export const HAS_DIR_HISTORY_SQL = `(coalesce(p.is_dir,0)=1 OR EXISTS(
  SELECT 1 FROM person_dir_history h WHERE h.person_id=p.id))`;
export const DIR_ALUM_SQL = `(EXISTS(SELECT 1 FROM person_dir_alumni a WHERE a.person_id=p.id)
  OR (p.status='alumni' AND ${HAS_DIR_HISTORY_SQL}))`;
export const CURRENT_IC_SQL = `(SELECT o.ic FROM person_affiliation_observations o
  WHERE o.person_id=p.id AND o.active_in_ned=1 AND p.status='current'
  ORDER BY o.as_of DESC,o.source LIMIT 1)`;

const otherIcs = new Set(
  "CC OD NCI NHGRI NHLBI NIA NIAAA NIAID NIAMS NIBIB NIDA NIDCD NIDCR NIDDK NIEHS NIGMS NIMH NIMHD NINDS NINR NLM NCATS NCCIH FIC CIT CSR".split(
    " ",
  ),
);

// Positions, not named officeholders, define the reporting boundaries. A missing
// edge or conflicting manager does not establish departure from DIR.
export function nonDirReportingEvidence(source, asOf, personIds) {
  const tables = new Set(
    source
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((r) => r.name),
  );
  const out = new Map();
  if (
    !tables.has("directory_position_observation") ||
    !tables.has("supervision_edge")
  )
    return out;
  const position = (key) => {
    const rows = source
      .prepare(
        `SELECT DISTINCT officeholder_person_id FROM directory_position_observation
      WHERE position_key=? AND observed_date=(SELECT max(observed_date) FROM directory_position_observation WHERE position_key=? AND observed_date<=?)`,
      )
      .all(key, key, asOf);
    return rows.length === 1 ? rows[0].officeholder_person_id : null;
  };
  const sd = position("nichd_scientific_director"),
    director = position("nichd_institute_director");
  if (!sd || !director || sd === director) return out;
  const parents = new Map();
  for (const e of source
    .prepare(
      `SELECT e.* FROM supervision_edge e WHERE relationship_type='supervisory'
    AND source_system='ned_snapshot' AND valid_from<=? AND(valid_to IS NULL OR valid_to>=?)
    AND valid_from=(SELECT max(n.valid_from) FROM supervision_edge n WHERE n.member_person_id=e.member_person_id
      AND n.relationship_type='supervisory' AND n.source_system='ned_snapshot' AND n.valid_from<=?)`,
    )
    .all(asOf, asOf, asOf)) {
    if (!parents.has(e.member_person_id))
      parents.set(e.member_person_id, new Map());
    parents
      .get(e.member_person_id)
      .set(e.manager_person_id, e.supervision_edge_id);
  }
  for (const id of personIds) {
    const seen = new Set(),
      path = [],
      edges = [];
    let at = id;
    while (!seen.has(at)) {
      seen.add(at);
      path.push(at);
      if (at === sd) break;
      if (at === director) {
        out.set(
          id,
          `Complete NED reporting chain reaches institute-director position without the Scientific Director: ${JSON.stringify({ path, edges, asOf })}; observation date, not transfer date`,
        );
        break;
      }
      const next = parents.get(at);
      if (next?.size !== 1) break;
      const [parent, edge] = [...next][0];
      edges.push(edge);
      at = parent;
    }
  }
  return out;
}

export function recordDirAlumni(db, personId, source, asOf, basis) {
  const p = db
    .prepare(
      `SELECT p.*,${HAS_DIR_HISTORY_SQL} has_dir_history FROM people p WHERE p.id=?`,
    )
    .get(personId);
  if (!p?.has_dir_history)
    throw Error("DIR alumni require positive prior DIR evidence");
  db.prepare("INSERT OR IGNORE INTO person_dir_alumni VALUES (?,?,?,?)").run(
    personId,
    source,
    asOf,
    basis,
  );
}

export function observeDirDeparture(
  db,
  personId,
  row,
  status,
  asOf,
  reportingProof = null,
) {
  const source = "Dated directory departure evidence";
  if (row.ned_ic)
    db.prepare(
      "INSERT OR IGNORE INTO person_affiliation_observations VALUES (?,?,?,?,?,?)",
    ).run(
      personId,
      row.ned_ic,
      "AppCost NED directory",
      asOf,
      row.active_in_ned === 1 ? 1 : 0,
      "Directory IC observation; inactive entries are last known, not current",
    );
  const p = db
    .prepare(
      `SELECT p.*,${HAS_DIR_HISTORY_SQL} has_dir_history FROM people p WHERE p.id=?`,
    )
    .get(personId);
  if (!p?.has_dir_history) return false;
  if (status === "alumni") {
    recordDirAlumni(
      db,
      personId,
      source,
      asOf,
      "Explicit inactive/departed status with positive prior DIR evidence; actual departure date unknown",
    );
    return true;
  }
  if (
    status !== "current" ||
    row.is_dir_person === 1 ||
    row.active_flag !== 1 ||
    row.active_in_ned !== 1
  )
    return false;
  const code = String(row.ned_ic || "")
    .trim()
    .match(/^([A-Z]{2,8})(?:\s*\(|$)/)?.[1];
  const reason = otherIcs.has(code)
    ? `Active NED IC ${row.ned_ic}`
    : ["der", "dea", "ncmrr"].some((key) => row[`is_${key}_person`] === 1)
      ? "Positive current non-DIR division-position evidence"
      : reportingProof;
  if (!reason) return false;
  recordDirAlumni(
    db,
    personId,
    source,
    asOf,
    `${reason}; verified prior DIR membership. Directory observation date is not the actual transfer date.`,
  );
  return true;
}

export function recordDirHistory(db, personId, source, asOf, basis) {
  db.prepare("INSERT OR IGNORE INTO person_dir_history VALUES (?,?,?,?)").run(
    personId,
    source,
    asOf,
    basis,
  );
}

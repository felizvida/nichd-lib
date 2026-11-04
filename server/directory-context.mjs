export function initDirectoryContext(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS person_dir_history(
      person_id TEXT REFERENCES people(id),source TEXT,as_of TEXT,basis TEXT,
      PRIMARY KEY(person_id,source,as_of));
    CREATE TABLE IF NOT EXISTS person_dir_alumni(
      person_id TEXT REFERENCES people(id),source TEXT,as_of TEXT,basis TEXT,
      PRIMARY KEY(person_id,source,as_of));
    CREATE TABLE IF NOT EXISTS person_affiliation_observations(
      person_id TEXT REFERENCES people(id),ic TEXT,source TEXT,as_of TEXT,
      active_in_ned INTEGER,basis TEXT,PRIMARY KEY(person_id,source,as_of));
    CREATE TABLE IF NOT EXISTS directory_name_guards(
      person_id TEXT,name TEXT,canonical_name TEXT,source TEXT,as_of TEXT,basis TEXT,
      PRIMARY KEY(person_id,name,source,as_of));
    CREATE TABLE IF NOT EXISTS person_research_role_groups(
      person_id TEXT REFERENCES people(id),group_key TEXT,source TEXT,as_of TEXT,basis TEXT,
      PRIMARY KEY(person_id,source,as_of));
    CREATE TABLE IF NOT EXISTS directory_person_context(
      person_id TEXT REFERENCES people(id),organization_code TEXT,
      source TEXT,as_of TEXT,PRIMARY KEY(person_id,source,as_of));
    CREATE TABLE IF NOT EXISTS affinity_groups(
      id TEXT PRIMARY KEY,name TEXT,slug TEXT,source_url TEXT,observed_at TEXT);
    CREATE TABLE IF NOT EXISTS affinity_memberships(
      id TEXT PRIMARY KEY,person_id TEXT REFERENCES people(id),
      group_id TEXT REFERENCES affinity_groups(id),observed_name TEXT,
      membership_role TEXT,review_status TEXT,match_method TEXT,
      confidence REAL,observed_at TEXT,source TEXT);
    CREATE INDEX IF NOT EXISTS affinity_memberships_person ON affinity_memberships(person_id);
  `);
}

export function importDirectoryContext(
  db,
  source,
  rows,
  asOf,
  { personIds = null } = {},
) {
  const canonical = (id) => personIds?.get(id) || `appcost:${id}`;
  const ids = new Set(rows.map((row) => row.person_id));
  for (const row of rows)
    if (row.organization_code)
      db.prepare(
        "INSERT OR REPLACE INTO directory_person_context VALUES (?,?,?,?)",
      ).run(
        canonical(row.person_id),
        row.organization_code,
        "AppCost directory snapshot",
        asOf,
      );
  const hasTable = (name) =>
    Boolean(
      source
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
        .get(name),
    );
  if (!hasTable("affinity_group") || !hasTable("person_affinity_group")) return;
  for (const group of source.prepare("SELECT * FROM affinity_group").all())
    db.prepare("INSERT OR REPLACE INTO affinity_groups VALUES (?,?,?,?,?)").run(
      `appcost-affinity:${group.affinity_group_id}`,
      group.group_name,
      group.group_slug,
      group.source_url,
      group.observed_date,
    );
  for (const member of source
    .prepare("SELECT * FROM person_affinity_group")
    .all())
    db.prepare(
      "INSERT OR REPLACE INTO affinity_memberships VALUES (?,?,?,?,?,?,?,?,?,?)",
    ).run(
      `appcost-affinity-membership:${member.person_affinity_group_id}`,
      ids.has(member.person_id) ? canonical(member.person_id) : null,
      `appcost-affinity:${member.affinity_group_id}`,
      member.observed_name,
      member.membership_role,
      member.review_status,
      member.match_method,
      member.match_confidence,
      member.observed_date,
      member.source_system,
    );
}

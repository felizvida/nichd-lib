// Durable work inventory and append-only decision history. This module has no
// resolver dependency so schema setup cannot create an import cycle.
export function initIdentityState(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS identity_resolution_state(key TEXT PRIMARY KEY,value INTEGER NOT NULL);
    INSERT OR IGNORE INTO identity_resolution_state VALUES ('directory_revision',0);
    CREATE TABLE IF NOT EXISTS author_resolution_cases(
      work_id TEXT NOT NULL REFERENCES works(id),position INTEGER NOT NULL,
      source_hash TEXT NOT NULL,directory_revision INTEGER NOT NULL,
      status TEXT NOT NULL,reason TEXT NOT NULL,person_id TEXT REFERENCES people(id),
      candidates_json TEXT NOT NULL DEFAULT '[]',evidence_json TEXT NOT NULL DEFAULT '{}',
      active INTEGER NOT NULL DEFAULT 1,first_seen TEXT NOT NULL,updated_at TEXT NOT NULL,
      PRIMARY KEY(work_id,position));
    CREATE INDEX IF NOT EXISTS resolution_cases_status ON author_resolution_cases(active,status,work_id);
    CREATE TABLE IF NOT EXISTS author_resolution_events(
      id TEXT PRIMARY KEY,work_id TEXT NOT NULL REFERENCES works(id),position INTEGER NOT NULL,
      source_hash TEXT NOT NULL,directory_revision INTEGER NOT NULL,
      event TEXT NOT NULL,previous_json TEXT,result_json TEXT NOT NULL,recorded_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS identity_metadata_jobs(
      work_id TEXT PRIMARY KEY REFERENCES works(id),source_hash TEXT NOT NULL,
      status TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,last_attempt_at TEXT,
      retry_at TEXT,reason TEXT,last_result_hash TEXT);
    CREATE TABLE IF NOT EXISTS identity_resolution_dirty(
      work_id TEXT PRIMARY KEY REFERENCES works(id),reason TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS identity_supplement_jobs(
      work_id TEXT NOT NULL REFERENCES works(id),provider TEXT NOT NULL,
      source_hash TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,last_attempt_at TEXT,retry_at TEXT,
      reason TEXT,last_result_hash TEXT,PRIMARY KEY(work_id,provider));
    CREATE TABLE IF NOT EXISTS directory_lookup_jobs(
      lookup_key TEXT PRIMARY KEY,name TEXT NOT NULL,expected_person_id TEXT,expected_username TEXT,
      status TEXT NOT NULL DEFAULT 'pending',attempts INTEGER NOT NULL DEFAULT 0,
      last_attempt_at TEXT,retry_at TEXT,reason TEXT,person_id TEXT REFERENCES people(id));
    CREATE TABLE IF NOT EXISTS directory_profile_observations(
      id TEXT PRIMARY KEY,username TEXT NOT NULL,observed_at TEXT NOT NULL,
      source_url TEXT NOT NULL,profile_json TEXT NOT NULL,raw_path TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS directory_identity_links(
      source_system TEXT NOT NULL,source_key TEXT NOT NULL,person_id TEXT NOT NULL REFERENCES people(id),
      evidence_hash TEXT NOT NULL,observed_at TEXT NOT NULL,PRIMARY KEY(source_system,source_key));
    CREATE TABLE IF NOT EXISTS identity_source_conflicts(
      work_id TEXT NOT NULL REFERENCES works(id),position INTEGER NOT NULL,source_hash TEXT NOT NULL,
      evidence_hash TEXT NOT NULL,detail_json TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1,
      observed_at TEXT NOT NULL,PRIMARY KEY(work_id,position));
    CREATE TRIGGER IF NOT EXISTS identity_dirty_work_insert AFTER INSERT ON works BEGIN
      INSERT INTO identity_resolution_dirty VALUES (new.id,'new_work',CURRENT_TIMESTAMP)
      ON CONFLICT(work_id) DO UPDATE SET reason='new_work',updated_at=CURRENT_TIMESTAMP; END;
    CREATE TRIGGER IF NOT EXISTS identity_dirty_work_update AFTER UPDATE OF authors,review_status ON works
      WHEN old.authors!=new.authors OR old.review_status!=new.review_status BEGIN
      INSERT INTO identity_resolution_dirty VALUES (new.id,'source_changed',CURRENT_TIMESTAMP)
      ON CONFLICT(work_id) DO UPDATE SET reason='source_changed',updated_at=CURRENT_TIMESTAMP; END;
  `);
  for (const table of [
    "people",
    "aliases",
    "directory_name_guards",
    "publication_name_evidence",
    "person_identity_keys",
    "directory_identity_links",
  ]) {
    for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
      const when =
        table === "people" && operation === "UPDATE"
          ? "UPDATE OF name"
          : operation;
      db.exec(`CREATE TRIGGER IF NOT EXISTS identity_revision_${table}_${operation.toLowerCase()}
        AFTER ${when} ON ${table} BEGIN
        UPDATE identity_resolution_state SET value=value+1 WHERE key='directory_revision'; END;`);
    }
  }
}

export function directoryRevision(db) {
  const exists = db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='identity_resolution_state'",
    )
    .get();
  return exists
    ? db
        .prepare(
          "SELECT value FROM identity_resolution_state WHERE key='directory_revision'",
        )
        .get()?.value || 0
    : null;
}

export function recordResolutionEvent(
  db,
  {
    id,
    workId,
    position,
    sourceHash,
    revision,
    event,
    previous = null,
    result,
    at,
  },
) {
  db.prepare(
    "INSERT OR IGNORE INTO author_resolution_events VALUES (?,?,?,?,?,?,?,?,?)",
  ).run(
    id,
    workId,
    position,
    sourceHash,
    revision,
    event,
    previous ? JSON.stringify(previous) : null,
    JSON.stringify(result),
    at,
  );
}

export const METADATA_RULE = "stored-author-metadata-v1";
export function initMetadataState(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS metadata_state(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS metadata_dirty(work_id TEXT PRIMARY KEY,recheck_identity INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE IF NOT EXISTS metadata_global_dirty(id INTEGER PRIMARY KEY CHECK(id=1));
    CREATE TABLE IF NOT EXISTS metadata_author_facts(
      work_id TEXT NOT NULL,position INTEGER NOT NULL,author_name TEXT NOT NULL,name_key TEXT NOT NULL,
      reported_orcid TEXT,source_hash TEXT NOT NULL,author_fingerprint TEXT NOT NULL,
      identity_status TEXT NOT NULL,person_id TEXT,role_group TEXT NOT NULL,directory_status TEXT,
      role_as_of TEXT,dir_alum INTEGER NOT NULL,source_authors_hash TEXT NOT NULL,
      identity_json TEXT NOT NULL,fact_hash TEXT NOT NULL,identity_generation INTEGER NOT NULL,updated_at TEXT NOT NULL,
      PRIMARY KEY(work_id,position));
    CREATE INDEX IF NOT EXISTS metadata_authors_person ON metadata_author_facts(person_id,work_id);
    CREATE INDEX IF NOT EXISTS metadata_authors_name ON metadata_author_facts(name_key,work_id);
    CREATE INDEX IF NOT EXISTS metadata_authors_orcid ON metadata_author_facts(reported_orcid,work_id);
    CREATE TABLE IF NOT EXISTS metadata_author_name_keys(work_id TEXT NOT NULL,position INTEGER NOT NULL,name_key TEXT NOT NULL,anchor TEXT NOT NULL,PRIMARY KEY(work_id,position,name_key),FOREIGN KEY(work_id,position) REFERENCES metadata_author_facts(work_id,position) ON DELETE CASCADE);
    CREATE INDEX IF NOT EXISTS metadata_name_keys_exact ON metadata_author_name_keys(name_key,work_id);
    CREATE INDEX IF NOT EXISTS metadata_name_keys_anchor ON metadata_author_name_keys(anchor,work_id);
    CREATE TABLE IF NOT EXISTS metadata_author_identifiers(work_id TEXT NOT NULL,position INTEGER NOT NULL,kind TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(work_id,position,kind,value),FOREIGN KEY(work_id,position) REFERENCES metadata_author_facts(work_id,position) ON DELETE CASCADE);
    CREATE INDEX IF NOT EXISTS metadata_identifiers_value ON metadata_author_identifiers(kind,value,work_id);
    CREATE TABLE IF NOT EXISTS metadata_author_groups(
      work_id TEXT NOT NULL,position INTEGER NOT NULL,group_key TEXT NOT NULL,directory_status TEXT NOT NULL,
      classification_as_of TEXT,is_historical INTEGER NOT NULL,PRIMARY KEY(work_id,position,group_key),
      FOREIGN KEY(work_id,position) REFERENCES metadata_author_facts(work_id,position) ON DELETE CASCADE);
    CREATE INDEX IF NOT EXISTS metadata_authors_group ON metadata_author_groups(group_key,directory_status,work_id,position);
    CREATE TABLE IF NOT EXISTS metadata_paper_facts(
      work_id TEXT PRIMARY KEY,source_hash TEXT NOT NULL,authors_hash TEXT NOT NULL,
      canonical_work_id TEXT NOT NULL,eligible INTEGER NOT NULL,year INTEGER NOT NULL,
      published TEXT NOT NULL,verified_author_count INTEGER NOT NULL,identity_generation INTEGER NOT NULL,updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS metadata_papers_year ON metadata_paper_facts(eligible,year,work_id);
    CREATE TABLE IF NOT EXISTS metadata_paper_groups(
      work_id TEXT NOT NULL,group_key TEXT NOT NULL,directory_status TEXT NOT NULL,year INTEGER NOT NULL,
      witness_count INTEGER NOT NULL,PRIMARY KEY(work_id,group_key,directory_status));
    CREATE INDEX IF NOT EXISTS metadata_papers_group ON metadata_paper_groups(group_key,directory_status,year,work_id);
    CREATE INDEX IF NOT EXISTS metadata_papers_status ON metadata_paper_groups(directory_status,work_id);
    CREATE TABLE IF NOT EXISTS metadata_group_years(
      group_key TEXT NOT NULL,directory_status TEXT NOT NULL,year INTEGER NOT NULL,papers INTEGER NOT NULL,
      PRIMARY KEY(group_key,directory_status,year));
    CREATE TABLE IF NOT EXISTS metadata_fact_history(
      id TEXT PRIMARY KEY,work_id TEXT NOT NULL,position INTEGER NOT NULL,action TEXT NOT NULL,
      previous_hash TEXT,fact_hash TEXT,fact_json TEXT NOT NULL,observed_at TEXT NOT NULL,rule TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS metadata_history_author ON metadata_fact_history(work_id,position,observed_at);
    INSERT INTO metadata_state VALUES('identity_generation','0') ON CONFLICT(key) DO NOTHING;
  `);
  const enqueue = (expression, recheck = 1) =>
    `INSERT INTO metadata_dirty VALUES(${expression},${recheck}) ON CONFLICT(work_id) DO UPDATE SET recheck_identity=max(recheck_identity,excluded.recheck_identity);`;
  const anchor = (s) =>
    `substr(${s},1,1)||':'||substr(${s},length(rtrim(${s},replace(${s},' ','')))+1)`;
  const personEvidence = (p) => `
    INSERT INTO metadata_dirty SELECT work_id,1 FROM metadata_author_facts WHERE person_id=${p} ON CONFLICT(work_id) DO UPDATE SET recheck_identity=1;
    INSERT INTO metadata_dirty SELECT work_id,1 FROM metadata_author_identifiers WHERE (kind,value) IN(SELECT kind,value FROM person_identity_keys WHERE person_id=${p}) ON CONFLICT(work_id) DO UPDATE SET recheck_identity=1;
    INSERT INTO metadata_dirty SELECT work_id,1 FROM metadata_author_name_keys WHERE
      name_key IN(SELECT normalized FROM aliases WHERE person_id=${p} UNION SELECT normalized FROM publication_name_evidence WHERE person_id=${p}) OR
      anchor IN(SELECT ${anchor("normalized")} FROM aliases WHERE person_id=${p} UNION SELECT ${anchor("normalized")} FROM publication_name_evidence WHERE person_id=${p})
      ON CONFLICT(work_id) DO UPDATE SET recheck_identity=1;
  `;
  for (const event of ["INSERT", "UPDATE", "DELETE"]) {
    const v = event === "DELETE" ? "old" : "new";
    for (const table of [
      "authorships",
      "identity_reviews",
      "identity_review_bindings",
      "author_resolution_cases",
      "identity_source_conflicts",
    ])
      db.exec(
        `CREATE TRIGGER IF NOT EXISTS metadata_${table}_${event.toLowerCase()} AFTER ${event} ON ${table} BEGIN ${enqueue(`${v}.work_id`)} END;`,
      );
    db.exec(
      `CREATE TRIGGER IF NOT EXISTS metadata_scope_${event.toLowerCase()} AFTER ${event} ON library_scope ${event === "UPDATE" ? "WHEN old.verified_author_count IS NOT new.verified_author_count OR old.policy_excluded IS NOT new.policy_excluded" : ""} BEGIN ${enqueue(`${v}.work_id`, 0)} END;`,
    );
    db.exec(`CREATE TRIGGER IF NOT EXISTS metadata_family_${event.toLowerCase()} AFTER ${event} ON paper_families ${event === "UPDATE" ? "WHEN old.canonical_work_id IS NOT new.canonical_work_id OR old.family_id IS NOT new.family_id" : ""} BEGIN
      ${enqueue(`${v}.work_id`, 0)}
      INSERT INTO metadata_dirty SELECT work_id,0 FROM paper_families WHERE family_id=${v}.family_id ON CONFLICT(work_id) DO NOTHING;
      ${event === "UPDATE" ? "INSERT INTO metadata_dirty SELECT work_id,0 FROM paper_families WHERE family_id=old.family_id ON CONFLICT(work_id) DO NOTHING;" : ""}
    END;`);
    for (const table of [
      "person_role_claims",
      "person_research_role_groups",
      "person_dir_alumni",
      "person_dir_history",
      "person_affiliation_observations",
      "person_status_claims",
      "directory_person_context",
    ])
      db.exec(`CREATE TRIGGER IF NOT EXISTS metadata_${table}_${event.toLowerCase()} AFTER ${event} ON ${table} BEGIN
        INSERT INTO metadata_dirty SELECT work_id,1 FROM metadata_author_facts WHERE person_id=${v}.person_id ON CONFLICT(work_id) DO UPDATE SET recheck_identity=1;
        INSERT INTO metadata_dirty SELECT work_id,1 FROM authorships WHERE person_id=${v}.person_id ON CONFLICT(work_id) DO UPDATE SET recheck_identity=1;
      END;`);
    for (const table of [
      "aliases",
      "person_identity_keys",
      "directory_name_guards",
      "publication_name_evidence",
      "public_identity_evidence",
      "directory_identity_links",
    ])
      db.exec(
        `CREATE TRIGGER IF NOT EXISTS metadata_identity_${table}_${event.toLowerCase()} AFTER ${event} ON ${table} BEGIN ${personEvidence(`${v}.person_id`)}
          ${event === "UPDATE" ? personEvidence("old.person_id") : ""}
          ${table === "person_identity_keys" ? `INSERT INTO metadata_dirty SELECT work_id,1 FROM metadata_author_identifiers WHERE kind=${v}.kind AND value=${v}.value ON CONFLICT(work_id) DO UPDATE SET recheck_identity=1;` : ""}
          ${["aliases", "publication_name_evidence"].includes(table) ? `INSERT INTO metadata_dirty SELECT work_id,1 FROM metadata_author_name_keys WHERE name_key=${v}.normalized OR anchor=${anchor(`${v}.normalized`)} ON CONFLICT(work_id) DO UPDATE SET recheck_identity=1;` : ""}
          ${event === "UPDATE" && table === "person_identity_keys" ? "INSERT INTO metadata_dirty SELECT work_id,1 FROM metadata_author_identifiers WHERE kind=old.kind AND value=old.value ON CONFLICT(work_id) DO UPDATE SET recheck_identity=1;" : ""}
          ${event === "UPDATE" && ["aliases", "publication_name_evidence"].includes(table) ? `INSERT INTO metadata_dirty SELECT work_id,1 FROM metadata_author_name_keys WHERE name_key=old.normalized OR anchor=${anchor("old.normalized")} ON CONFLICT(work_id) DO UPDATE SET recheck_identity=1;` : ""}
        END;`,
      );
  }
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS metadata_work_insert AFTER INSERT ON works BEGIN ${enqueue("new.id")} END;
    CREATE TRIGGER IF NOT EXISTS metadata_work_delete AFTER DELETE ON works BEGIN ${enqueue("old.id")} END;
    CREATE TRIGGER IF NOT EXISTS metadata_work_update AFTER UPDATE OF authors,year,published,review_status ON works
      WHEN old.authors IS NOT new.authors OR old.year IS NOT new.year OR old.published IS NOT new.published OR old.review_status IS NOT new.review_status
      BEGIN INSERT INTO metadata_dirty VALUES(new.id,CASE WHEN old.authors IS NOT new.authors THEN 1 ELSE 0 END) ON CONFLICT(work_id) DO UPDATE SET recheck_identity=max(recheck_identity,excluded.recheck_identity); END;
    CREATE TRIGGER IF NOT EXISTS metadata_people_update AFTER UPDATE ON people
      WHEN old.name IS NOT new.name OR old.username IS NOT new.username OR old.last_seen IS NOT new.last_seen OR old.status IS NOT new.status OR old.role IS NOT new.role OR old.is_pi IS NOT new.is_pi OR old.is_dir IS NOT new.is_dir OR old.source_date IS NOT new.source_date BEGIN
      INSERT INTO metadata_dirty SELECT work_id,1 FROM metadata_author_facts WHERE person_id=new.id ON CONFLICT(work_id) DO UPDATE SET recheck_identity=1;
      INSERT INTO metadata_dirty SELECT work_id,1 FROM authorships WHERE person_id=new.id ON CONFLICT(work_id) DO UPDATE SET recheck_identity=1;
    END;
    CREATE TRIGGER IF NOT EXISTS metadata_people_delete AFTER DELETE ON people BEGIN
      INSERT INTO metadata_dirty SELECT work_id,1 FROM metadata_author_facts WHERE person_id=old.id ON CONFLICT(work_id) DO UPDATE SET recheck_identity=1;
    END;
    CREATE TRIGGER IF NOT EXISTS metadata_policy_insert AFTER INSERT ON settings WHEN new.key='library_inclusion_policy' BEGIN INSERT INTO metadata_dirty SELECT id,0 FROM works WHERE 1 ON CONFLICT(work_id) DO NOTHING; END;
    CREATE TRIGGER IF NOT EXISTS metadata_policy_update AFTER UPDATE ON settings WHEN new.key='library_inclusion_policy' AND old.value IS NOT new.value BEGIN INSERT INTO metadata_dirty SELECT id,0 FROM works WHERE 1 ON CONFLICT(work_id) DO NOTHING; END;
    CREATE TRIGGER IF NOT EXISTS metadata_identity_policy_insert AFTER INSERT ON settings WHEN new.key='identity-resolution-policy' AND EXISTS(SELECT 1 FROM works) BEGIN INSERT INTO metadata_global_dirty VALUES(1) ON CONFLICT(id) DO NOTHING; UPDATE metadata_state SET value=CAST(value AS INTEGER)+1 WHERE key='identity_generation'; END;
    CREATE TRIGGER IF NOT EXISTS metadata_identity_policy_update AFTER UPDATE ON settings WHEN new.key='identity-resolution-policy' AND old.value IS NOT new.value BEGIN INSERT INTO metadata_global_dirty VALUES(1) ON CONFLICT(id) DO NOTHING; UPDATE metadata_state SET value=CAST(value AS INTEGER)+1 WHERE key='identity_generation'; END;
  `);
  // A roster snapshot changes the complete ambiguity guard set, including people
  // absent from imported aliases. A link can also remap an outside guard owner.
  // These rare global matcher changes require a generation-wide recheck.
  for (const table of ["directory_name_guards", "directory_identity_links"])
    for (const event of ["INSERT", "UPDATE", "DELETE"])
      db.exec(`CREATE TRIGGER IF NOT EXISTS metadata_roster_${table}_${event.toLowerCase()} AFTER ${event} ON ${table} BEGIN
        INSERT INTO metadata_global_dirty VALUES(1) ON CONFLICT(id) DO NOTHING;
        UPDATE metadata_state SET value=CAST(value AS INTEGER)+1 WHERE key='identity_generation';
      END;`);
  if (
    db.prepare("SELECT value FROM metadata_state WHERE key='rule'").get()
      ?.value !== METADATA_RULE
  ) {
    db.exec(
      "INSERT INTO metadata_dirty SELECT id,1 FROM works WHERE 1 ON CONFLICT(work_id) DO UPDATE SET recheck_identity=1",
    );
    db.prepare(
      "INSERT INTO metadata_state VALUES('rule',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    ).run(METADATA_RULE);
  }
  if (!db.prepare("SELECT 1 FROM works LIMIT 1").get())
    db.exec(
      "INSERT INTO metadata_state VALUES('enabled','1') ON CONFLICT(key) DO NOTHING",
    );
}
export function metadataProjectionStatus(db) {
  const global = !!db
    .prepare("SELECT 1 FROM metadata_global_dirty LIMIT 1")
    .get();
  const pending = db.prepare("SELECT count(*) n FROM metadata_dirty").get().n;
  const enabled =
    db.prepare("SELECT value FROM metadata_state WHERE key='enabled'").get()
      ?.value === "1";
  return {
    ready: enabled && !global && !pending,
    pending,
    global,
    enabled,
    revision:
      db.prepare("SELECT value FROM metadata_state WHERE key='revision'").get()
        ?.value || "0",
  };
}
export function assertMetadataReady(db) {
  if (!metadataProjectionStatus(db).ready)
    throw Object.assign(
      new Error(
        "Author metadata is being updated. Try this search again shortly.",
      ),
      { status: 503, code: "METADATA_UPDATING" },
    );
}

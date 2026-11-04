export const COLLABORATOR_RULE = "local-ror-2.14-affiliations-v2";

// Dirty IDs are durable; readers never need to rescan the publication corpus.
export function initCollaboratorState(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS collaborator_dirty(work_id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS collaborator_state(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS collaborator_affiliations(hash TEXT NOT NULL,rule TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(hash,rule));
    CREATE TABLE IF NOT EXISTS collaborator_author_lists(id TEXT PRIMARY KEY,work_id TEXT NOT NULL,authors_json TEXT NOT NULL,observed_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS collaborator_author_lists_work ON collaborator_author_lists(work_id,observed_at);
    CREATE TABLE IF NOT EXISTS collaborator_affiliation_observations(id TEXT PRIMARY KEY,author_list_id TEXT NOT NULL REFERENCES collaborator_author_lists(id),author_position INTEGER NOT NULL,affiliation_position INTEGER NOT NULL,author_name TEXT NOT NULL,reported_orcid TEXT,affiliation_text TEXT,text_hash TEXT,status TEXT NOT NULL,observed_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS collaborator_observations_author_list ON collaborator_affiliation_observations(author_list_id,author_position,affiliation_position);
    CREATE INDEX IF NOT EXISTS collaborator_observations_orcid ON collaborator_affiliation_observations(reported_orcid);
    CREATE INDEX IF NOT EXISTS collaborator_observations_text ON collaborator_affiliation_observations(text_hash);
    CREATE INDEX IF NOT EXISTS collaborator_observations_source_text ON collaborator_affiliation_observations(author_list_id,text_hash);
    CREATE TABLE IF NOT EXISTS collaborator_organizations(id TEXT NOT NULL,reference_version TEXT NOT NULL,label TEXT NOT NULL,country_code TEXT,metadata_json TEXT NOT NULL,observed_at TEXT NOT NULL,PRIMARY KEY(id,reference_version));
    CREATE INDEX IF NOT EXISTS collaborator_organizations_country ON collaborator_organizations(country_code,label);
    CREATE TABLE IF NOT EXISTS collaborator_affiliation_matches(id TEXT PRIMARY KEY,observation_id TEXT NOT NULL REFERENCES collaborator_affiliation_observations(id),rule TEXT NOT NULL,status TEXT NOT NULL,node_id TEXT,organization_id TEXT,result_json TEXT NOT NULL,evaluated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS collaborator_matches_observation ON collaborator_affiliation_matches(observation_id,rule);
    CREATE INDEX IF NOT EXISTS collaborator_matches_organization ON collaborator_affiliation_matches(organization_id,node_id);
    CREATE TABLE IF NOT EXISTS collaborator_nodes(id TEXT PRIMARY KEY,record TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS collaborator_works(work_id TEXT PRIMARY KEY,source_hash TEXT NOT NULL,year INTEGER NOT NULL,eligible INTEGER NOT NULL,external INTEGER NOT NULL,mapped INTEGER NOT NULL,unmatched INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS collaborator_works_mapped_year ON collaborator_works(mapped,year,work_id);
    CREATE TABLE IF NOT EXISTS collaborator_members(work_id TEXT NOT NULL,node_id TEXT NOT NULL,year INTEGER NOT NULL,PRIMARY KEY(work_id,node_id));
    CREATE INDEX IF NOT EXISTS collaborator_members_node ON collaborator_members(node_id,year,work_id);
    CREATE TABLE IF NOT EXISTS collaborator_node_years(node_id TEXT NOT NULL,year INTEGER NOT NULL,papers INTEGER NOT NULL,PRIMARY KEY(node_id,year));
    CREATE TABLE IF NOT EXISTS collaborator_edge_years(source TEXT NOT NULL,target TEXT NOT NULL,year INTEGER NOT NULL,papers INTEGER NOT NULL,PRIMARY KEY(source,target,year));
    CREATE INDEX IF NOT EXISTS collaborator_empty_nodes ON collaborator_node_years(papers) WHERE papers<=0;
    CREATE INDEX IF NOT EXISTS collaborator_empty_edges ON collaborator_edge_years(papers) WHERE papers<=0;
    CREATE TRIGGER IF NOT EXISTS collaborator_work_insert AFTER INSERT ON works BEGIN
      INSERT INTO collaborator_dirty VALUES(new.id) ON CONFLICT(work_id) DO NOTHING; END;
    CREATE TRIGGER IF NOT EXISTS collaborator_work_update AFTER UPDATE OF authors,year,published,review_status,title,journal ON works
    WHEN old.authors IS NOT new.authors OR old.year IS NOT new.year OR old.published IS NOT new.published OR old.review_status IS NOT new.review_status OR old.title IS NOT new.title OR old.journal IS NOT new.journal BEGIN
      INSERT INTO collaborator_dirty VALUES(new.id) ON CONFLICT(work_id) DO NOTHING; END;
    CREATE TRIGGER IF NOT EXISTS collaborator_work_delete AFTER DELETE ON works BEGIN
      INSERT INTO collaborator_dirty VALUES(old.id) ON CONFLICT(work_id) DO NOTHING; END;
    CREATE TRIGGER IF NOT EXISTS collaborator_scope_insert AFTER INSERT ON library_scope BEGIN
      INSERT INTO collaborator_dirty VALUES(new.work_id) ON CONFLICT(work_id) DO NOTHING; END;
    CREATE TRIGGER IF NOT EXISTS collaborator_scope_update AFTER UPDATE ON library_scope
    WHEN old.verified_author_count IS NOT new.verified_author_count OR old.policy_excluded IS NOT new.policy_excluded BEGIN
      INSERT INTO collaborator_dirty VALUES(new.work_id) ON CONFLICT(work_id) DO NOTHING; END;
    CREATE TRIGGER IF NOT EXISTS collaborator_policy_insert AFTER INSERT ON settings WHEN new.key='library_inclusion_policy' BEGIN
      INSERT INTO collaborator_dirty SELECT id FROM works WHERE 1 ON CONFLICT(work_id) DO NOTHING; END;
    CREATE TRIGGER IF NOT EXISTS collaborator_policy_update AFTER UPDATE ON settings WHEN new.key='library_inclusion_policy' AND old.value IS NOT new.value BEGIN
      INSERT INTO collaborator_dirty SELECT id FROM works WHERE 1 ON CONFLICT(work_id) DO NOTHING; END;
  `);
  for (const event of ["INSERT", "UPDATE", "DELETE"]) {
    const value = event === "DELETE" ? "old" : "new";
    db.exec(`CREATE TRIGGER IF NOT EXISTS collaborator_family_${event.toLowerCase()} AFTER ${event} ON paper_families ${event === "UPDATE" ? "WHEN old.family_id IS NOT new.family_id OR old.canonical_work_id IS NOT new.canonical_work_id" : ""} BEGIN
      INSERT INTO collaborator_dirty VALUES(${value}.work_id) ON CONFLICT(work_id) DO NOTHING;
      INSERT INTO collaborator_dirty SELECT work_id FROM paper_families WHERE family_id=${value}.family_id ON CONFLICT(work_id) DO NOTHING;
      ${event === "UPDATE" ? "INSERT INTO collaborator_dirty SELECT work_id FROM paper_families WHERE family_id=old.family_id ON CONFLICT(work_id) DO NOTHING;" : ""}
    END;`);
  }
  const rule = db
    .prepare("SELECT value FROM collaborator_state WHERE key='rule'")
    .get()?.value;
  if (rule !== COLLABORATOR_RULE) {
    db.exec("INSERT OR IGNORE INTO collaborator_dirty SELECT id FROM works");
    db.prepare(
      "INSERT INTO collaborator_state VALUES ('rule',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    ).run(COLLABORATOR_RULE);
  }
}

import { DatabaseSync } from "node:sqlite";
import {
  mkdirSync,
  writeFileSync,
  createReadStream,
  renameSync,
  statfsSync,
  statSync,
} from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { DIR_ALUM_SQL, CURRENT_IC_SQL } from "./alumni.mjs";
import { setSetting } from "./db.mjs";
function copyTable(source, destination, name, query) {
  const statement = source.prepare(query),
    columns = statement.columns().map((c) => c.name);
  if (columns.some((c) => !/^[a-z_][a-z_0-9]*$/i.test(c)))
    throw Error("Unexpected export column");
  destination.exec(
    `CREATE TABLE ${name} (${columns.map((c) => `"${c}"`).join(",")})`,
  );
  const insert = destination.prepare(
    `INSERT INTO ${name} VALUES (${columns.map(() => "?").join(",")})`,
  );
  let n = 0;
  for (const row of statement.iterate()) {
    insert.run(...columns.map((c) => row[c]));
    n++;
  }
  return n;
}
export async function exportAnalysisDatabases(
  db,
  root = path.resolve(process.env.DATA_DIR || "data"),
) {
  const space = statfsSync(root),
    sourceBytes = statSync(path.join(root, "nichd-pub.sqlite")).size;
  if (
    Number(space.bavail) * Number(space.bsize) <
    sourceBytes * 2 + 2_000_000_000
  )
    throw Error(
      "Insufficient disk reserve for two consistent analysis databases",
    );
  const createdAt = new Date().toISOString(),
    id = createdAt.replace(/[:.]/g, "-");
  const staging = path.join(root, "analysis", id + ".building"),
    finished = path.join(root, "analysis", id);
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  const papers = new DatabaseSync(path.join(staging, "papers.sqlite")),
    authors = new DatabaseSync(path.join(staging, "authors.sqlite"));
  const counts = { papers: {}, authors: {} };
  db.exec("BEGIN");
  papers.exec("BEGIN");
  authors.exec("BEGIN");
  try {
    const queries = {
      canonical_papers:
        "SELECT f.family_id paper_id,w.id preferred_work_id,w.title,w.abstract,w.journal,w.published,w.year,w.doi,w.pmid,w.pmcid,w.type,w.review_status FROM paper_families f JOIN works w ON w.id=f.canonical_work_id WHERE f.work_id=f.canonical_work_id AND w.review_status!='excluded'",
      manifestations: "SELECT * FROM works",
      identifiers: "SELECT * FROM identifiers",
      source_observations: "SELECT * FROM observations",
      metadata_fields: "SELECT * FROM paper_metadata_fields",
      indexed_terms: "SELECT * FROM paper_terms",
      family_members: "SELECT * FROM paper_families",
      family_redirects: "SELECT * FROM family_redirects",
      relationships: "SELECT * FROM work_relations",
      duplicate_review: "SELECT * FROM duplicate_candidates",
      automatic_preprint_links: "SELECT * FROM automatic_preprint_links",
      semantic_version_decisions: "SELECT * FROM semantic_version_decisions",
      automatic_family_links: "SELECT * FROM automatic_family_links",
      automatic_duplicate_decisions:
        "SELECT * FROM automatic_duplicate_decisions",
      file_metadata: "SELECT * FROM files",
      paper_author_edges:
        "SELECT f.family_id paper_id,a.* FROM authorships a JOIN paper_families f ON f.work_id=a.work_id",
    };
    for (const [name, query] of Object.entries(queries))
      counts.papers[name] = copyTable(db, papers, name, query);
    const authorQueries = {
      authors: "SELECT * FROM research_authors",
      authorships:
        "SELECT f.family_id paper_id,a.* FROM authorships a JOIN paper_families f ON f.work_id=a.work_id",
      directory_people: `SELECT p.id,p.name,p.status,p.role,p.is_pi,p.is_dir,p.source_date,p.last_seen,${DIR_ALUM_SQL} dir_alum,${CURRENT_IC_SQL} current_ic FROM people p`,
      name_aliases: "SELECT * FROM aliases",
      role_claims: "SELECT * FROM person_role_claims",
      research_role_groups: "SELECT * FROM person_research_role_groups",
      directory_name_guards: "SELECT * FROM directory_name_guards",
      dir_affiliation_history: "SELECT * FROM person_dir_history",
      dir_alumni_flags: "SELECT * FROM person_dir_alumni",
      affiliation_observations: "SELECT * FROM person_affiliation_observations",
      lab_observations: "SELECT * FROM labs",
      lab_memberships: "SELECT * FROM memberships",
      identity_reviews: "SELECT * FROM identity_reviews",
      identity_review_bindings: "SELECT * FROM identity_review_bindings",
      public_orcid_keys:
        "SELECT person_id,kind,value,source,observed_at FROM person_identity_keys WHERE kind='orcid'",
      public_identity_evidence: "SELECT * FROM public_identity_evidence",
      status_claims: "SELECT * FROM person_status_claims",
      role_history_evidence: "SELECT * FROM person_role_history_evidence",
      directory_person_context: "SELECT * FROM directory_person_context",
      affinity_groups: "SELECT * FROM affinity_groups",
      affinity_memberships: "SELECT * FROM affinity_memberships",
    };
    for (const [name, query] of Object.entries(authorQueries))
      counts.authors[name] = copyTable(db, authors, name, query);
    for (const output of [papers, authors]) {
      output.exec(
        "CREATE TABLE export_metadata(export_id TEXT,created_at TEXT,scope TEXT)",
      );
      output
        .prepare("INSERT INTO export_metadata VALUES (?,?,?)")
        .run(
          id,
          createdAt,
          "Same operational SQLite read transaction; public paper metadata plus minimal dated directory role evidence. Missing data is unknown. Unverified author occurrences remain separate.",
        );
    }
    if (
      db
        .prepare(
          "SELECT count(*) n FROM authorships a LEFT JOIN research_authors r ON r.id=a.author_id WHERE r.id IS NULL",
        )
        .get().n
    )
      throw Error("Broken author cross-database references");
    papers.exec(
      "CREATE UNIQUE INDEX canonical_paper_id ON canonical_papers(paper_id); CREATE INDEX edges_paper ON paper_author_edges(paper_id); CREATE INDEX edge_author ON paper_author_edges(author_id); CREATE INDEX observation_work ON source_observations(work_id); CREATE INDEX terms_work ON indexed_terms(work_id); COMMIT",
    );
    authors.exec(
      "CREATE UNIQUE INDEX author_id ON authors(id); CREATE INDEX authorship_author ON authorships(author_id); CREATE INDEX authorship_paper ON authorships(paper_id); COMMIT",
    );
    db.exec("COMMIT");
    for (const output of [papers, authors])
      if (
        output.prepare("PRAGMA integrity_check").get().integrity_check !== "ok"
      )
        throw Error("Analysis database integrity failure");
  } catch (error) {
    for (const connection of [db, papers, authors])
      try {
        connection.exec("ROLLBACK");
      } catch {}
    throw error;
  } finally {
    papers.close();
    authors.close();
  }
  const files = {};
  for (const name of ["papers.sqlite", "authors.sqlite"]) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path.join(staging, name)))
      hash.update(chunk);
    files[name] = {
      sha256: hash.digest("hex"),
      bytes: statSync(path.join(staging, name)).size,
    };
  }
  const manifest = {
    exportId: id,
    createdAt,
    files,
    counts,
    crossDatabaseAuthorReferencesVerified: true,
    scope:
      "Rich source metadata is retained, not a promise of every possible field. Two analysis databases are snapshots, not independent live writers. Join papers.paper_author_edges.author_id to authors.authors.id; paper_id identifies a canonical family; work_id identifies a preserved manifestation.",
    privacy:
      "No API secrets, procurement data, raw NED profiles, directory email addresses, or directory email hashes are exported. Public contact information may exist in original publication metadata.",
  };
  writeFileSync(
    path.join(staging, "manifest.json"),
    JSON.stringify(manifest, null, 2),
    { mode: 0o600 },
  );
  renameSync(staging, finished);
  const result = {
    exportId: id,
    createdAt,
    relativePath: path.relative(root, finished),
    files,
    counts,
  };
  setSetting(db, "analysis_export", result);
  return result;
}

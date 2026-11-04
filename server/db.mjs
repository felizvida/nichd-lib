import { DatabaseSync } from "node:sqlite";
import * as sqliteVec from "sqlite-vec";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { configureSqliteScratch } from "./sqlite-scratch.mjs";
import { initIdentityState } from "./identity-state.mjs";
import { initDirectoryReview } from "./directory-review.mjs";
import { initCollaboratorState } from "./collaborator-state.mjs";
import { initMetadataState } from "./metadata-state.mjs";
import { processMetadataChanges } from "./metadata-projector.mjs";
import {
  storedAuthorIdentities,
  storedAuthorIdentitiesFor,
} from "./metadata-facts.mjs";
import { processCollaboratorChanges } from "./collaborator-index.mjs";
import {
  compatiblePrintedName,
  hasExpandedGivenName,
} from "./author-names.mjs";
import { initFunding, fundingSummaries } from "./funding.mjs";
import {
  initLibraryPolicy,
  refreshWorkScope,
  reconcileVisibleCanonicals,
} from "./library-policy.mjs";
import {
  digest,
  normalizeName,
  normalizeOrcid,
  cleanText,
  isNichdAffiliation,
} from "./metadata-utils.mjs";
export {
  digest,
  normalizeName,
  cleanText,
  isNichdAffiliation,
} from "./metadata-utils.mjs";
import {
  initKnowledge,
  indexWorkKnowledge,
  syncFamilyForRecord,
} from "./knowledge.mjs";
import {
  initSemanticIndex,
  invalidateSemanticDocument,
} from "./semantic-index.mjs";
export function normalizeDate(value) {
  const raw = String(value || ""),
    m = raw.match(/^(\d{4})(?:-([A-Za-z]+|\d{1,2}))?(?:-(\d{1,2}))?/);
  if (!m) return "";
  const month = m[2]
    ? /^\d+$/.test(m[2])
      ? Number(m[2])
      : [
          "jan",
          "feb",
          "mar",
          "apr",
          "may",
          "jun",
          "jul",
          "aug",
          "sep",
          "oct",
          "nov",
          "dec",
        ].indexOf(m[2].slice(0, 3).toLowerCase()) + 1
    : null;
  if (m[2] && (!month || month > 12)) return m[1];
  return [
    m[1],
    month ? String(month).padStart(2, "0") : null,
    m[3] ? m[3].padStart(2, "0") : null,
  ]
    .filter(Boolean)
    .join("-");
}
export const implausibleDate = (record) =>
  Number(record.year || String(record.published || "").slice(0, 4)) >
  new Date().getUTCFullYear() + 1;

// Changes when any connection commits (data_version) or this connection
// writes (total_changes); a cheap key for in-process derived caches.
export const dbRevision = (db) =>
  `${db.prepare("PRAGMA data_version").get().data_version}:${db.prepare("SELECT total_changes() n").get().n}`;

export const DEFAULT_BUSY_TIMEOUT_MS = 5000;
export function openDb(
  filename = path.resolve(process.env.DATA_DIR || "data", "nichd-pub.sqlite"),
  { busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS } = {},
) {
  if (
    !Number.isInteger(busyTimeoutMs) ||
    busyTimeoutMs < 1000 ||
    busyTimeoutMs > 600000
  )
    throw Error("busyTimeoutMs must be an integer between 1000 and 600000");
  if (filename !== ":memory:")
    mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  configureSqliteScratch(filename);
  const db = new DatabaseSync(filename, { allowExtension: true });
  sqliteVec.load(db);
  db.enableLoadExtension(false);
  db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=${busyTimeoutMs};
    CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS people(id TEXT PRIMARY KEY,name TEXT NOT NULL,username TEXT,status TEXT NOT NULL,role TEXT,is_pi INTEGER DEFAULT 0,is_dir INTEGER DEFAULT 0,current_lab_id TEXT,source_date TEXT NOT NULL,last_seen TEXT);
    CREATE TABLE IF NOT EXISTS aliases(person_id TEXT REFERENCES people(id),name TEXT NOT NULL,normalized TEXT NOT NULL,source TEXT,PRIMARY KEY(person_id,normalized));
    CREATE TABLE IF NOT EXISTS labs(id TEXT PRIMARY KEY,name TEXT NOT NULL,pi_id TEXT,source_date TEXT);
    CREATE TABLE IF NOT EXISTS memberships(id TEXT PRIMARY KEY,person_id TEXT REFERENCES people(id),lab_id TEXT REFERENCES labs(id),observed_from TEXT,observed_to TEXT,basis TEXT,confidence REAL);
    CREATE TABLE IF NOT EXISTS works(id TEXT PRIMARY KEY,title TEXT NOT NULL,abstract TEXT DEFAULT '',journal TEXT DEFAULT '',published TEXT DEFAULT '',year INTEGER,doi TEXT,pmid TEXT,pmcid TEXT,type TEXT DEFAULT 'article',authors TEXT NOT NULL DEFAULT '[]',topics TEXT NOT NULL DEFAULT '[]',oa INTEGER DEFAULT 0,review_status TEXT DEFAULT 'candidate',created_at TEXT DEFAULT CURRENT_TIMESTAMP,updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE IF NOT EXISTS identifiers(kind TEXT,value TEXT,work_id TEXT NOT NULL REFERENCES works(id),PRIMARY KEY(kind,value));
    CREATE TABLE IF NOT EXISTS observations(id TEXT PRIMARY KEY,work_id TEXT REFERENCES works(id),source TEXT NOT NULL,source_id TEXT NOT NULL,query TEXT,observed_at TEXT NOT NULL,raw_json TEXT NOT NULL,UNIQUE(source,source_id,id));
    CREATE TABLE IF NOT EXISTS matches(work_id TEXT REFERENCES works(id),person_id TEXT REFERENCES people(id),author_name TEXT,basis TEXT NOT NULL,status TEXT DEFAULT 'review',PRIMARY KEY(work_id,person_id));
    CREATE TABLE IF NOT EXISTS files(id TEXT PRIMARY KEY,work_id TEXT REFERENCES works(id),relative_path TEXT NOT NULL,sha256 TEXT NOT NULL,media_type TEXT NOT NULL,source_url TEXT NOT NULL,license TEXT NOT NULL,version TEXT NOT NULL,downloaded_at TEXT NOT NULL,UNIQUE(work_id,sha256));
    CREATE TABLE IF NOT EXISTS passages(id TEXT PRIMARY KEY,work_id TEXT REFERENCES works(id),position INTEGER NOT NULL,text TEXT NOT NULL,source TEXT NOT NULL,UNIQUE(work_id,source,position));
    CREATE VIRTUAL TABLE IF NOT EXISTS passage_search USING fts5(id UNINDEXED,work_id UNINDEXED,text);
    CREATE TABLE IF NOT EXISTS ai_results(id TEXT PRIMARY KEY,task TEXT NOT NULL,work_id TEXT REFERENCES works(id),model TEXT NOT NULL,prompt_version TEXT NOT NULL,source_hash TEXT NOT NULL,result TEXT NOT NULL,created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE IF NOT EXISTS embeddings(passage_id TEXT REFERENCES passages(id),model TEXT,source_hash TEXT NOT NULL,vector TEXT NOT NULL,PRIMARY KEY(passage_id,model));
    CREATE TABLE IF NOT EXISTS ai_usage(id INTEGER PRIMARY KEY,month TEXT NOT NULL,model TEXT NOT NULL,task TEXT NOT NULL,tokens INTEGER NOT NULL,status TEXT NOT NULL,created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE IF NOT EXISTS ai_costs(usage_id INTEGER PRIMARY KEY REFERENCES ai_usage(id),reserved_usd REAL NOT NULL CHECK(reserved_usd>=0),charged_usd REAL CHECK(charged_usd>=0));
    CREATE TABLE IF NOT EXISTS exceptions(id TEXT PRIMARY KEY,kind TEXT NOT NULL,detail TEXT NOT NULL,created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE IF NOT EXISTS collection_runs(id INTEGER PRIMARY KEY,source TEXT,query TEXT,started_at TEXT DEFAULT CURRENT_TIMESTAMP,finished_at TEXT,status TEXT,records INTEGER,error TEXT);
    CREATE TABLE IF NOT EXISTS awards(id TEXT PRIMARY KEY,funder TEXT,project_number TEXT,title TEXT,source TEXT);
    CREATE TABLE IF NOT EXISTS work_awards(work_id TEXT REFERENCES works(id),award_id TEXT REFERENCES awards(id),basis TEXT,PRIMARY KEY(work_id,award_id));
    CREATE TABLE IF NOT EXISTS work_relations(from_id TEXT REFERENCES works(id),to_identifier TEXT,kind TEXT,basis TEXT,PRIMARY KEY(from_id,to_identifier,kind));
    CREATE TABLE IF NOT EXISTS harvest_tasks(id TEXT PRIMARY KEY,source TEXT NOT NULL,year INTEGER NOT NULL,query TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',cursor TEXT NOT NULL DEFAULT '',expected INTEGER,scanned INTEGER NOT NULL DEFAULT 0,retained INTEGER NOT NULL DEFAULT 0,created INTEGER NOT NULL DEFAULT 0,conflicts INTEGER NOT NULL DEFAULT 0,error TEXT,updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE IF NOT EXISTS archive_attempts(work_id TEXT PRIMARY KEY REFERENCES works(id),status TEXT NOT NULL,error TEXT,updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE INDEX IF NOT EXISTS observations_work ON observations(work_id);
    CREATE INDEX IF NOT EXISTS matches_person ON matches(person_id);
    CREATE INDEX IF NOT EXISTS aliases_normalized ON aliases(normalized);
    CREATE INDEX IF NOT EXISTS works_year ON works(year);
    CREATE INDEX IF NOT EXISTS works_visible_listing ON works(published DESC,title) WHERE review_status!='excluded';
    CREATE TABLE IF NOT EXISTS author_names(rowid INTEGER PRIMARY KEY,work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,position INTEGER NOT NULL,name TEXT NOT NULL,UNIQUE(work_id,position));
    CREATE VIRTUAL TABLE IF NOT EXISTS author_search USING fts5(name,work_id UNINDEXED,content='author_names',content_rowid='rowid');
    CREATE TRIGGER IF NOT EXISTS author_names_ai AFTER INSERT ON author_names BEGIN
      INSERT INTO author_search(rowid,name,work_id) VALUES (new.rowid,new.name,new.work_id);
    END;
    CREATE TRIGGER IF NOT EXISTS author_names_ad AFTER DELETE ON author_names BEGIN
      INSERT INTO author_search(author_search,rowid,name,work_id) VALUES ('delete',old.rowid,old.name,old.work_id);
    END;
    CREATE TRIGGER IF NOT EXISTS author_names_au AFTER UPDATE ON author_names BEGIN
      INSERT INTO author_search(author_search,rowid,name,work_id) VALUES ('delete',old.rowid,old.name,old.work_id);
      INSERT INTO author_search(rowid,name,work_id) VALUES (new.rowid,new.name,new.work_id);
    END;
    CREATE TRIGGER IF NOT EXISTS works_author_names_ai AFTER INSERT ON works BEGIN
      INSERT INTO author_names(work_id,position,name) SELECT new.id,key,coalesce(json_extract(value,'$.name'),CASE WHEN json_type(value)='text' THEN value END) FROM json_each(new.authors) WHERE coalesce(json_extract(value,'$.name'),CASE WHEN json_type(value)='text' THEN value END)!='';
    END;
    CREATE TRIGGER IF NOT EXISTS works_author_names_au AFTER UPDATE OF authors ON works WHEN new.authors IS NOT old.authors BEGIN
      DELETE FROM author_names WHERE work_id=old.id;
      INSERT INTO author_names(work_id,position,name) SELECT new.id,key,coalesce(json_extract(value,'$.name'),CASE WHEN json_type(value)='text' THEN value END) FROM json_each(new.authors) WHERE coalesce(json_extract(value,'$.name'),CASE WHEN json_type(value)='text' THEN value END)!='';
    END;
    CREATE TRIGGER IF NOT EXISTS works_author_names_ad AFTER DELETE ON works BEGIN
      DELETE FROM author_names WHERE work_id=old.id;
    END;
    CREATE TABLE IF NOT EXISTS update_runs(id TEXT PRIMARY KEY,day TEXT NOT NULL,from_day TEXT NOT NULL,to_day TEXT NOT NULL,status TEXT NOT NULL,started_at TEXT NOT NULL,finished_at TEXT,error TEXT);
    CREATE TABLE IF NOT EXISTS update_sources(run_id TEXT REFERENCES update_runs(id),source TEXT,query TEXT,cursor TEXT DEFAULT '',scanned INTEGER DEFAULT 0,retained INTEGER DEFAULT 0,expected INTEGER,status TEXT DEFAULT 'pending',error TEXT,PRIMARY KEY(run_id,source));
    CREATE TABLE IF NOT EXISTS update_papers(run_id TEXT REFERENCES update_runs(id),source TEXT,work_id TEXT REFERENCES works(id),was_new INTEGER NOT NULL,PRIMARY KEY(run_id,source,work_id));
    CREATE TABLE IF NOT EXISTS update_lease(id TEXT PRIMARY KEY,owner TEXT NOT NULL,expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS publication_drafts(id TEXT PRIMARY KEY,month TEXT NOT NULL,basis TEXT NOT NULL,generated_at TEXT NOT NULL,content_json TEXT NOT NULL,sha256 TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS coauthor_metadata_jobs(work_id TEXT PRIMARY KEY REFERENCES works(id),status TEXT NOT NULL,last_attempt_at TEXT,retry_at TEXT,source_hash TEXT,reason TEXT);
  `);
  initKnowledge(db);
  initSemanticIndex(db);
  initFunding(db);
  initLibraryPolicy(db);
  initIdentityState(db);
  initDirectoryReview(db);
  initCollaboratorState(db);
  initMetadataState(db);
  syncAuthorNames(db);
  return db;
}

// Author-name rows for works written before the author index existed.
// Triggers maintain the index for every later insert, update and delete.
// OR IGNORE keeps two processes opening the same database at once (app and
// scheduler on first start) from failing on the UNIQUE(work_id,position) key.
export function syncAuthorNames(db) {
  return db
    .prepare(
      `INSERT OR IGNORE INTO author_names(work_id,position,name)
       SELECT w.id,a.key,coalesce(json_extract(a.value,'$.name'),CASE WHEN json_type(a.value)='text' THEN a.value END) name
       FROM works w JOIN json_each(w.authors) a
       WHERE NOT EXISTS(SELECT 1 FROM author_names n WHERE n.work_id=w.id)
         AND coalesce(json_extract(a.value,'$.name'),CASE WHEN json_type(a.value)='text' THEN a.value END)!=''`,
    )
    .run().changes;
}

export function setSetting(db, key, value) {
  db.prepare(
    "INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
  ).run(key, JSON.stringify(value));
}
// True while a daily refresh holds its lease; background writers in the app
// stand down so the scheduler's long transactions do not contend for the lock.
export function refreshLeaseHeld(db, now = Date.now()) {
  return !!db
    .prepare(
      "SELECT 1 FROM update_lease WHERE id='daily-refresh' AND expires_at>?",
    )
    .get(now);
}

export function getSetting(db, key) {
  const row = db.prepare("SELECT value FROM settings WHERE key=?").get(key);
  return row ? JSON.parse(row.value) : null;
}

export function indexPassages(db, workId, text, source) {
  db.prepare(
    "DELETE FROM passage_search WHERE id IN (SELECT id FROM passages WHERE work_id=? AND source=?)",
  ).run(workId, source);
  db.prepare(
    "DELETE FROM embeddings WHERE passage_id IN (SELECT id FROM passages WHERE work_id=? AND source=?)",
  ).run(workId, source);
  db.prepare("DELETE FROM passages WHERE work_id=? AND source=?").run(
    workId,
    source,
  );
  const paragraphs = [];
  for (let p of String(text).split(/\n\s*\n/)) {
    while (p.length > 1800) {
      let end = p.lastIndexOf(" ", 1800);
      if (end < 900) end = 1800;
      paragraphs.push(p.slice(0, end));
      p = p.slice(end).trimStart();
    }
    if (p.trim()) paragraphs.push(p.trim());
  }
  for (const [i, p] of paragraphs.entries()) {
    const id = `${workId}:${source}:${i}`;
    db.prepare("INSERT INTO passages VALUES (?,?,?,?,?)").run(
      id,
      workId,
      i,
      p.trim(),
      source,
    );
    db.prepare("INSERT INTO passage_search VALUES (?,?,?)").run(
      id,
      workId,
      p.trim(),
    );
  }
}

export function upsertWork(db, record, source, query = "") {
  if (!record.title?.trim()) throw new Error("Record has no title");
  const ids = [
    [
      "doi",
      record.doi
        ?.toLowerCase()
        .replace(/^https?:\/\/(dx\.)?doi.org\//, "")
        .trim(),
    ],
    ["pmid", record.pmid],
    ["pmcid", record.pmcid],
    [source, record.sourceId],
  ]
    .filter(([, v]) => v)
    .map(([k, v]) => [k, String(v)]);
  const existingIds = new Set(
    ids
      .map(
        ([k, v]) =>
          db
            .prepare("SELECT work_id FROM identifiers WHERE kind=? AND value=?")
            .get(k, v)?.work_id,
      )
      .filter(Boolean),
  );
  if (existingIds.size > 1) {
    const detail = {
      source,
      sourceId: record.sourceId,
      conflictingWorks: [...existingIds],
      ids,
    };
    db.prepare(
      "INSERT OR IGNORE INTO exceptions(id,kind,detail) VALUES (?,?,?)",
    ).run(digest(detail), "identifier_conflict", JSON.stringify(detail));
    return { conflict: true };
  }
  const id =
    [...existingIds][0] ||
    `w-${digest(ids.length ? ids[0].join(":") : { source, record }).slice(0, 20)}`;
  const old = db.prepare("SELECT * FROM works WHERE id=?").get(id);
  const incomingDate = normalizeDate(record.published),
    oldDate = normalizeDate(old?.published);
  const published =
    incomingDate && oldDate
      ? [incomingDate, oldDate].sort()[0]
      : incomingDate || oldDate;
  const protectedPositions = old
    ? new Set(
        db
          .prepare("SELECT position FROM identity_reviews WHERE work_id=?")
          .all(id)
          .map((r) => r.position),
      )
    : new Set();
  const semanticBound =
    old &&
    !!db
      .prepare(
        "SELECT 1 FROM semantic_version_decisions WHERE (preprint_id=? OR journal_id=?) AND status='complete'",
      )
      .get(id, id);
  const authors = record.authors?.length
    ? mergeAuthors(old ? JSON.parse(old.authors) : [], record.authors, {
        protectedPositions,
        freezeStructure: semanticBound,
      })
    : old
      ? JSON.parse(old.authors)
      : [];
  const topics = [
    ...new Set([
      ...(old ? JSON.parse(old.topics) : []),
      ...(record.topics || []),
    ]),
  ].slice(0, 35);
  const abstract = cleanText(record.abstract || old?.abstract);
  const data = [
    id,
    cleanText(record.title),
    abstract,
    record.journal || old?.journal || "",
    published,
    Number(published.slice(0, 4)) || record.year || old?.year || null,
    ids.find(([k]) => k === "doi")?.[1] || old?.doi || null,
    record.pmid || old?.pmid || null,
    record.pmcid || old?.pmcid || null,
    /preprint|biorxiv|medrxiv|arxiv|research\s*square|posted-content/i.test(
      [record.type, record.journal].join(" "),
    )
      ? "preprint"
      : record.type || old?.type || "article",
    JSON.stringify(authors),
    JSON.stringify(topics),
    record.oa || old?.oa ? 1 : 0,
  ];
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      `INSERT INTO works(id,title,abstract,journal,published,year,doi,pmid,pmcid,type,authors,topics,oa) VALUES (${data.map(() => "?")}) ON CONFLICT(id) DO UPDATE SET title=excluded.title,abstract=excluded.abstract,journal=excluded.journal,published=excluded.published,year=excluded.year,doi=excluded.doi,pmid=excluded.pmid,pmcid=excluded.pmcid,type=excluded.type,authors=excluded.authors,topics=excluded.topics,oa=excluded.oa,updated_at=CURRENT_TIMESTAMP`,
    ).run(...data);
    for (const [k, v] of ids)
      db.prepare("INSERT OR IGNORE INTO identifiers VALUES (?,?,?)").run(
        k,
        v,
        id,
      );
    const raw = JSON.stringify(record.raw || record);
    const observationId = digest(`${source}:${record.sourceId}:${raw}`);
    db.prepare("INSERT OR IGNORE INTO observations VALUES (?,?,?,?,?,?,?)").run(
      observationId,
      id,
      source,
      String(record.sourceId || id),
      query,
      new Date().toISOString(),
      raw,
    );
    if (implausibleDate(record)) {
      db.prepare("UPDATE works SET review_status='excluded' WHERE id=?").run(
        id,
      );
      db.prepare(
        "INSERT OR IGNORE INTO exceptions(id,kind,detail) VALUES (?,?,?)",
      ).run(
        `date:${id}`,
        "implausible_publication_date",
        JSON.stringify({
          workId: id,
          year: record.year,
          published: record.published,
          source,
        }),
      );
    }
    if (!old || old.abstract !== abstract || old.title !== record.title) {
      invalidateSemanticDocument(db, id);
      indexPassages(db, id, `${record.title}\n\n${abstract}`, "abstract");
    }
    // Exact full-name candidates only. Neither initials nor directory presence establishes authorship.
    for (const a of authors) {
      const name = a.name || a;
      const parts = normalizeName(name).split(" ");
      if (
        parts.length < 2 ||
        parts[0].length === 1 ||
        parts.at(-1).length === 1
      )
        continue;
      const people = db
        .prepare("SELECT DISTINCT person_id FROM aliases WHERE normalized=?")
        .all(normalizeName(name));
      if (people.length === 1)
        db.prepare(
          "INSERT OR IGNORE INTO matches(work_id,person_id,author_name,basis) VALUES (?,?,?,?)",
        ).run(
          id,
          people[0].person_id,
          name,
          "unique_normalized_full_name; requires affiliation review",
        );
    }
    indexWorkKnowledge(db, id, record, source, observationId);
    refreshWorkScope(db, id);
    syncFamilyForRecord(db, id);
    reconcileVisibleCanonicals(db, [id]);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  // A failed derived-cache update must not lose an already committed paper.
  // Its trigger-created dirty ID remains durable for the daily worker/reader retry.
  if (
    db.prepare("SELECT value FROM collaborator_state WHERE key='enabled'").get()
      ?.value === "1"
  ) {
    try {
      processCollaboratorChanges(db, { limit: 50 });
    } catch {
      console.warn(
        JSON.stringify({ event: "collaborator_update_pending", workId: id }),
      );
    }
  }
  if (
    db.prepare("SELECT value FROM metadata_state WHERE key='enabled'").get()
      ?.value === "1"
  ) {
    try {
      processMetadataChanges(db, { limit: 50 });
    } catch {
      console.warn(
        JSON.stringify({ event: "metadata_update_pending", workId: id }),
      );
    }
  }
  return { id, created: !old };
}

export function publicWork(db, row) {
  return row ? publicWorks(db, [row])[0] : null;
}

const JSON_IDS = "(SELECT value FROM json_each(?))";
function grouped(rows, key = "work_id") {
  const map = new Map();
  for (const { [key]: id, ...rest } of rows) {
    if (!map.has(id)) map.set(id, []);
    map.get(id).push(rest);
  }
  return map;
}

// Presents a page of work rows with a fixed number of statements instead of
// about ten per paper. Output matches the former per-row presentation.
export function publicWorks(db, rows) {
  rows = rows.filter(Boolean);
  if (!rows.length) return [];
  const ids = [...new Set(rows.map((r) => r.id))],
    json = JSON.stringify(ids);
  const funding = fundingSummaries(db, ids);
  const files = grouped(
    db
      .prepare(
        `SELECT work_id,id,media_type,license,version,downloaded_at FROM files WHERE work_id IN ${JSON_IDS} ORDER BY work_id,sha256`,
      )
      .all(json),
  );
  const sources = grouped(
    db
      .prepare(
        `SELECT work_id,source FROM observations WHERE work_id IN ${JSON_IDS} GROUP BY work_id,source ORDER BY work_id,min(rowid)`,
      )
      .all(json),
  );
  const families = new Map(
    db
      .prepare(
        `SELECT work_id,family_id FROM paper_families WHERE work_id IN ${JSON_IDS}`,
      )
      .all(json)
      .map((r) => [r.work_id, r.family_id]),
  );
  const versions = grouped(
    db
      .prepare(
        `SELECT f0.work_id,w.id,w.title,w.type,w.journal,w.published,w.doi,EXISTS(SELECT 1 FROM files x WHERE x.work_id=w.id) has_local
         FROM paper_families f0 JOIN paper_families f ON f.family_id=f0.family_id JOIN works w ON w.id=f.work_id
         WHERE f0.work_id IN ${JSON_IDS} AND w.review_status!='excluded'
         ORDER BY f0.work_id,CASE WHEN w.id=f.canonical_work_id THEN 0 ELSE 1 END,w.published DESC`,
      )
      .all(json),
  );
  const annotated = annotateAuthorsFor(
    db,
    rows.map((row) => ({ workId: row.id, authors: JSON.parse(row.authors) })),
    storedAuthorIdentitiesFor(db, rows),
  );
  return rows.map((row, index) => {
    const rest = { ...row };
    delete rest.authors;
    delete rest.topics;
    return {
      ...rest,
      authors: annotated[index],
      topics: JSON.parse(row.topics),
      funding: funding.get(row.id),
      files: files.get(row.id) || [],
      sources: (sources.get(row.id) || []).map((x) => x.source),
      paperId: families.get(row.id) || `paper:${row.id}`,
      versions: versions.get(row.id) || [],
    };
  });
}

function authorIntroductions(db, identities) {
  const personIds = [
    ...new Set(
      identities
        .filter(
          (identity) =>
            identity.status === "verified" &&
            identity.directoryStatus === "current" &&
            identity.personId,
        )
        .map((identity) => identity.personId),
    ),
  ];
  const introductions = new Map();
  if (!personIds.length) return introductions;
  const json = JSON.stringify(personIds);
  const claims = grouped(
    db
      .prepare(
        `SELECT person_id,role,title,as_of FROM person_role_claims WHERE valid_to IS NULL AND person_id IN ${JSON_IDS} ORDER BY as_of DESC`,
      )
      .all(json),
    "person_id",
  );
  const titles = {
    principal_investigator: "Principal investigator",
    senior_investigator: "Senior investigator",
    scientific_director: "Scientific director",
    staff_scientist: "Staff scientist",
    fellow: "Fellow",
    student: "Student",
    postdoc: "Postdoc",
    postbac: "Postbac",
    trainee: "Trainee",
    intern: "Intern",
    special_volunteer: "Special volunteer",
  };
  for (const person of db
    .prepare(
      `SELECT p.id,p.role,p.source_date,l.name lab_name,l.source_date lab_date
       FROM people p LEFT JOIN labs l ON l.id=p.current_lab_id WHERE p.id IN ${JSON_IDS}`,
    )
    .all(json)) {
    const claim = (claims.get(person.id) || []).find(
      (c) => c.role === person.role && c.as_of >= person.source_date,
    );
    const recordedTitle = cleanText(claim?.title || "");
    const title =
      (recordedTitle.length <= 100 && recordedTitle) ||
      titles[person.role] ||
      "";
    const lab =
      person.lab_date >= person.source_date
        ? cleanText(person.lab_name || "")
        : "";
    introductions.set(
      person.id,
      title && lab
        ? `${title} with the ${lab}`
        : title || (lab ? `With the ${lab}` : null),
    );
  }
  return introductions;
}

export function annotateAuthors(db, workId, authors, stored = null) {
  let identities = stored;
  if (!identities) {
    const w = db.prepare("SELECT * FROM works WHERE id=?").get(workId);
    identities = w ? storedAuthorIdentities(db, w) : [];
  }
  return annotateAuthorsFor(
    db,
    [{ workId, authors }],
    new Map([[workId, identities]]),
  )[0];
}

// Annotates author lists for several works with one candidate query and one
// directory lookup for all verified current authors on the page.
export function annotateAuthorsFor(db, works, storedByWork) {
  if (!works.length) return [];
  const candidates = grouped(
    db
      .prepare(
        `SELECT work_id,author_name,person_id FROM matches WHERE status!='rejected' AND work_id IN ${JSON_IDS} ORDER BY work_id,person_id`,
      )
      .all(JSON.stringify([...new Set(works.map((w) => w.workId))])),
  );
  const pending = {
    status: "unresolved",
    role: "unknown",
    basis: "Stored author evidence update pending",
    pending: true,
  };
  const prepared = works.map(({ workId, authors }) => ({
    workId,
    authors: authors.map((original, position) => ({
      author: cleanAuthor(original),
      position,
      identity: storedByWork.get(workId)?.[position] || pending,
    })),
  }));
  const introductions = authorIntroductions(
    db,
    prepared.flatMap((w) => w.authors.map((a) => a.identity)),
  );
  return prepared.map(({ workId, authors }) =>
    authors.map(({ author, position, identity }) => {
      const affiliations = (author.affiliations || []).filter(
        (value) => typeof value === "string",
      );
      const explicit = affiliations.filter(isNichdAffiliation);
      const candidate = (candidates.get(workId) || []).find(
        (m) => normalizeName(m.author_name) === normalizeName(author.name),
      );
      const evidence = explicit.length
        ? {
            kind: "affiliation",
            label: "NICHD affiliation reported",
            note: explicit.join("; "),
          }
        : identity.status === "verified"
          ? {
              kind: "verified_identity",
              label: "Verified NICHD author",
              note: identity.basis,
            }
          : candidate
            ? {
                kind: "directory_candidate",
                label: "Directory name match — unverified",
                note: "Unique normalized full-name candidate in the imported NICHD directory; authorship and affiliation still require review.",
              }
            : null;
      return {
        ...author,
        position,
        identity,
        introduction:
          identity.status === "verified" &&
          identity.directoryStatus === "current"
            ? (introductions.get(identity.personId) ?? null)
            : null,
        nichdEvidence: evidence,
      };
    }),
  );
}

// A sparse secondary source must not erase richer per-author affiliations.
// Initial/full-name expansion is allowed only for a unique compatible author on this same work.
export function mergeAuthors(
  previous,
  incoming,
  { protectedPositions = new Set(), freezeStructure = false } = {},
) {
  previous = previous.map(cleanAuthor).filter((a) => a.name);
  incoming = incoming.map(cleanAuthor).filter((a) => a.name);
  if (!incoming.length) return previous;
  const compatible = (a, b) => {
    const ao = normalizeOrcid(a.orcid),
      bo = normalizeOrcid(b.orcid);
    if (ao && bo && ao !== bo) return false;
    return (
      normalizeName(a.name) === normalizeName(b.name) ||
      compatiblePrintedName(a.name, b.name)
    );
  };
  const enrich = (a, others, own, protectedAuthor = false) => {
    const matches = others.filter((b) => compatible(a, b));
    if (
      matches.length !== 1 ||
      own.filter((b) => compatible(b, matches[0])).length !== 1
    )
      return a;
    const b = matches[0];
    return {
      ...b,
      ...a,
      name: protectedAuthor
        ? a.name
        : hasExpandedGivenName(a.name) !== hasExpandedGivenName(b.name)
          ? hasExpandedGivenName(a.name)
            ? a.name
            : b.name
          : String(a.name || "").length >= String(b.name || "").length
            ? a.name
            : b.name,
      affiliations: [
        ...new Set([...(b.affiliations || []), ...(a.affiliations || [])]),
      ],
      orcid: protectedAuthor
        ? a.orcid || null
        : normalizeOrcid(a.orcid) || normalizeOrcid(b.orcid) || null,
    };
  };
  const sameAuthorSet =
    previous.length === incoming.length &&
    previous.every((a) => {
      const matches = incoming.filter((b) => compatible(a, b));
      return (
        matches.length === 1 &&
        previous.filter((b) => compatible(b, matches[0])).length === 1
      );
    });
  if (freezeStructure || (protectedPositions.size && sameAuthorSet)) {
    const merged = previous.map((a, i) =>
      enrich(
        a,
        incoming,
        previous,
        freezeStructure || protectedPositions.has(i),
      ),
    );
    return merged;
  }
  return incoming.length >= previous.length
    ? incoming.map((a) => enrich(a, previous, incoming))
    : previous.map((a) => enrich(a, incoming, previous));
}

function cleanAuthor(author) {
  const value = typeof author === "string" ? { name: author } : author;
  return {
    ...value,
    name: cleanText(value.name),
    affiliations: (value.affiliations || [])
      .filter((a) => typeof a === "string")
      .map(cleanText),
  };
}

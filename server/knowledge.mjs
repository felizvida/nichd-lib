import { initDirectoryContext } from "./directory-context.mjs";
import { storeAuthorMetadata } from "./metadata-facts.mjs";
import { publicationIdentifierCandidates } from "./public-identifiers.mjs";
export { publicationIdentifierCandidates } from "./public-identifiers.mjs";
import {
  directoryResolutionEnabled,
  resolveAffiliatedDirectoryName,
} from "./directory-resolution.mjs";
import {
  HAS_DIR_HISTORY_SQL,
  DIR_ALUM_SQL,
  CURRENT_IC_SQL,
} from "./alumni.mjs";
import {
  compatiblePrintedName,
  compatibleDirectoryName,
  matchesSourcedPublicationName,
  exactSourcedPublicationCandidates,
} from "./author-names.mjs";
import { fundingFromObservation, indexFunding } from "./funding.mjs";
import { refreshAutomaticVersionLinks } from "./automatic-versions.mjs";
import {
  loadPublicationContext,
  publicationRank,
} from "./publication-stage.mjs";
import { refreshAutomaticPreprintLinks } from "./preprint-matches.mjs";
import {
  digest,
  normalizeName,
  cleanText,
  normalizeDoi,
  normalizeOrcid,
  isNichdAffiliation,
} from "./metadata-utils.mjs";
const array = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);
const text = (x) =>
  cleanText(
    typeof x === "object" ? x?.["#text"] || x?.descriptorName || "" : x,
  );
export const CONTEXT_TERMS = new Set([
  "humans",
  "animals",
  "female",
  "male",
  "adult",
  "adolescent",
  "child",
  "child, preschool",
  "infant",
  "infant, newborn",
  "young adult",
  "middle aged",
  "aged",
  "aged, 80 and over",
  "mice",
  "rats",
  "mice, inbred c57bl",
  "mice, knockout",
  "pregnant women",
]);

export function initKnowledge(db) {
  initDirectoryContext(db);
  db.exec(`
 CREATE TABLE IF NOT EXISTS semantic_version_decisions(source_hash TEXT PRIMARY KEY,preprint_id TEXT NOT NULL REFERENCES works(id),journal_id TEXT NOT NULL REFERENCES works(id),model TEXT NOT NULL,rule TEXT NOT NULL,status TEXT NOT NULL,result_json TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP,updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
 CREATE TABLE IF NOT EXISTS person_identity_keys(person_id TEXT REFERENCES people(id),kind TEXT,value TEXT,source TEXT,observed_at TEXT,PRIMARY KEY(person_id,kind,value));
 CREATE INDEX IF NOT EXISTS identity_keys_value ON person_identity_keys(kind,value);
 CREATE TABLE IF NOT EXISTS public_identity_evidence(person_id TEXT NOT NULL REFERENCES people(id),kind TEXT NOT NULL,value TEXT NOT NULL,printed_name TEXT NOT NULL,source_url TEXT NOT NULL,evidence_hash TEXT NOT NULL,observed_at TEXT NOT NULL,name_evidence_hash TEXT NOT NULL,basis TEXT NOT NULL,PRIMARY KEY(person_id,kind,value,source_url));
 CREATE TABLE IF NOT EXISTS publication_name_evidence(person_id TEXT NOT NULL REFERENCES people(id),normalized TEXT NOT NULL,name TEXT NOT NULL,source_url TEXT NOT NULL,evidence_hash TEXT NOT NULL,observed_at TEXT NOT NULL,identifier_kind TEXT NOT NULL,identifier_digest TEXT NOT NULL,basis TEXT NOT NULL,PRIMARY KEY(person_id,normalized,source_url));
 CREATE INDEX IF NOT EXISTS publication_name_normalized ON publication_name_evidence(normalized);
 CREATE TABLE IF NOT EXISTS person_role_claims(person_id TEXT REFERENCES people(id),role TEXT,title TEXT,source TEXT,as_of TEXT,valid_from TEXT,valid_to TEXT,PRIMARY KEY(person_id,source,as_of,role));
 CREATE TABLE IF NOT EXISTS person_status_claims(person_id TEXT REFERENCES people(id),status TEXT,basis TEXT,observed_at TEXT,effective_from TEXT,effective_to TEXT,PRIMARY KEY(person_id,status,basis));
 CREATE TABLE IF NOT EXISTS person_role_history_evidence(id TEXT PRIMARY KEY,person_id TEXT REFERENCES people(id),role TEXT,title TEXT,organization_code TEXT,valid_from TEXT,valid_to TEXT,source TEXT);
 CREATE TABLE IF NOT EXISTS research_authors(id TEXT PRIMARY KEY,name TEXT NOT NULL,orcid TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP);
 CREATE TABLE IF NOT EXISTS authorships(work_id TEXT REFERENCES works(id),position INTEGER,author_id TEXT REFERENCES research_authors(id),person_id TEXT REFERENCES people(id),name TEXT,orcid TEXT,affiliations TEXT,identity_status TEXT,basis TEXT,role TEXT,role_as_of TEXT,PRIMARY KEY(work_id,position));
 CREATE INDEX IF NOT EXISTS authorships_author ON authorships(author_id);
 CREATE INDEX IF NOT EXISTS authorships_person ON authorships(person_id);
 CREATE TABLE IF NOT EXISTS identity_reviews(work_id TEXT REFERENCES works(id),position INTEGER,person_id TEXT REFERENCES people(id),decision TEXT,basis TEXT,reviewed_at TEXT DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(work_id,position));
 CREATE TABLE IF NOT EXISTS identity_review_bindings(work_id TEXT REFERENCES works(id),position INTEGER,author_fingerprint TEXT,PRIMARY KEY(work_id,position));
 CREATE TABLE IF NOT EXISTS paper_terms(work_id TEXT REFERENCES works(id),scheme TEXT,term_id TEXT,label TEXT,qualifiers TEXT,is_major INTEGER,source TEXT,observation_id TEXT REFERENCES observations(id),PRIMARY KEY(work_id,scheme,label,source,observation_id));
 CREATE INDEX IF NOT EXISTS paper_terms_work ON paper_terms(work_id);
 CREATE INDEX IF NOT EXISTS paper_terms_scheme ON paper_terms(scheme,label);
 CREATE TABLE IF NOT EXISTS paper_metadata_fields(work_id TEXT REFERENCES works(id),field TEXT,value_json TEXT,source TEXT,observation_id TEXT REFERENCES observations(id),PRIMARY KEY(work_id,field,source,observation_id));
 CREATE TABLE IF NOT EXISTS paper_families(work_id TEXT PRIMARY KEY REFERENCES works(id),family_id TEXT NOT NULL,canonical_work_id TEXT NOT NULL REFERENCES works(id),basis TEXT);
 CREATE INDEX IF NOT EXISTS family_canonical ON paper_families(canonical_work_id);
 CREATE INDEX IF NOT EXISTS family_members ON paper_families(family_id);
 CREATE TABLE IF NOT EXISTS family_redirects(old_id TEXT PRIMARY KEY,new_id TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS family_reviews(from_id TEXT REFERENCES works(id),to_id TEXT REFERENCES works(id),decision TEXT,basis TEXT,reviewed_at TEXT DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(from_id,to_id));
 CREATE TABLE IF NOT EXISTS duplicate_candidates(left_id TEXT REFERENCES works(id),right_id TEXT REFERENCES works(id),basis TEXT,status TEXT DEFAULT 'review',PRIMARY KEY(left_id,right_id));
 CREATE TABLE IF NOT EXISTS automatic_preprint_links(preprint_id TEXT REFERENCES works(id),journal_id TEXT REFERENCES works(id),rule TEXT,evidence_json TEXT,status TEXT DEFAULT 'active',created_at TEXT DEFAULT CURRENT_TIMESTAMP,updated_at TEXT DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(preprint_id,journal_id));
 CREATE TABLE IF NOT EXISTS automatic_family_links(left_id TEXT REFERENCES works(id),right_id TEXT REFERENCES works(id),source_hash TEXT,evidence_json TEXT,status TEXT,PRIMARY KEY(left_id,right_id));
 CREATE TABLE IF NOT EXISTS automatic_duplicate_decisions(left_id TEXT REFERENCES works(id),right_id TEXT REFERENCES works(id),source_hash TEXT,evidence_json TEXT,status TEXT,PRIMARY KEY(left_id,right_id));
 CREATE INDEX IF NOT EXISTS relations_target ON work_relations(to_identifier);
 `);
}

export function roleCategory(person, claim, cluster = null) {
  if (person?.status === "alumni")
    return person.dir_alum === 1 ||
      person.is_dir === 1 ||
      person.has_dir_history === 1
      ? "dir_alumni"
      : "alumni";
  if (person?.status !== "current")
    return person?.dir_alum === 1 ? "dir_alumni" : "unknown";
  if (cluster)
    return cluster.group_key === "unknown" && person.dir_alum === 1
      ? "dir_alumni"
      : cluster.group_key;
  const role = claim?.role || person?.role || "";
  if (
    role === "special_volunteer" ||
    (role === "other" &&
      /^special volunteer(?:\s*\([^()]+\))?$/i.test(
        (claim?.title || "").trim().replace(/\s+/g, " "),
      ))
  )
    return "special_volunteer";
  if (role === "scientific_director" && person?.is_pi === 1) return "pi";
  if (["principal_investigator", "senior_investigator"].includes(role))
    return "pi";
  if (role === "staff_scientist") return "staff_scientist";
  if (
    ["fellow", "student", "postdoc", "postbac", "trainee", "intern"].includes(
      role,
    )
  )
    return "trainee";
  return person?.dir_alum === 1 ? "dir_alumni" : "unknown";
}
export function authorFingerprint(author) {
  return digest({
    name: normalizeName(author.name),
    orcid: normalizeOrcid(author.orcid),
  });
}
export function identifyAuthor(db, workId, position, author) {
  const name = normalizeName(author.name),
    orcid = normalizeOrcid(author.orcid);
  const explicit = (author.affiliations || []).some(isNichdAffiliation);
  const review = db
    .prepare("SELECT * FROM identity_reviews WHERE work_id=? AND position=?")
    .get(workId, position);
  let personId = null,
    status = "unresolved",
    basis = explicit
      ? "Per-author NICHD affiliation reported; person identity unresolved"
      : "No verified NICHD identity";
  if (review) {
    const binding = db
      .prepare(
        "SELECT author_fingerprint FROM identity_review_bindings WHERE work_id=? AND position=?",
      )
      .get(workId, position);
    const valid = binding?.author_fingerprint === authorFingerprint(author);
    status = valid ? review.decision : "review_stale";
    personId = status === "verified" ? review.person_id : null;
    basis = valid
      ? review.basis
      : "Review does not bind to this author name/ORCID; re-review required";
  } else {
    const ids = publicationIdentifierCandidates(db, author);
    if (ids.size === 1) {
      const id = [...ids][0];
      // A public identifier plus a compatible directory name, not a name alone.
      const aliases = db
        .prepare("SELECT name,normalized FROM aliases WHERE person_id=?")
        .all(id);
      const canonical = db
        .prepare("SELECT name FROM people WHERE id=?")
        .get(id);
      const sourcedName = matchesSourcedPublicationName(db, id, author.name);
      if (
        sourcedName ||
        (aliases.some((a) =>
          directoryResolutionEnabled(db)
            ? compatibleDirectoryName(author.name, a.name, {
                requireExpanded: false,
              })
            : compatiblePrintedName(author.name, a.name),
        ) &&
          (!canonical ||
            (directoryResolutionEnabled(db)
              ? compatibleDirectoryName(author.name, canonical.name, {
                  requireExpanded: false,
                })
              : compatiblePrintedName(author.name, canonical.name))))
      ) {
        personId = id;
        status = "verified";
        basis = orcid
          ? "Directory identity corroborated by a matching ORCID/public institutional identifier and compatible printed name"
          : "Compatible printed name and author-specific public NIH email match the local directory identity";
        if (sourcedName)
          basis +=
            "; publication name independently documented by institutional/publisher source evidence";
      }
    }
    if (!personId) {
      // A sourced full publication name plus individual NICHD affiliation is
      // distinct from name-only matching. A conflicting identifier blocks it.
      const sourced =
        explicit && ids.size === 0
          ? exactSourcedPublicationCandidates(db, author.name)
          : [];
      if (sourced.length === 1) {
        personId = sourced[0];
        status = "verified";
        basis =
          "Per-author NICHD affiliation and unique full publication name independently bound to the directory identity by sourced institutional evidence";
      }
    }
    if (!personId) {
      if (directoryResolutionEnabled(db)) {
        const resolution = resolveAffiliatedDirectoryName(
          db,
          workId,
          position,
          author,
        );
        if (resolution.personId) {
          personId = resolution.personId;
          status = "verified";
          basis = `${resolution.rule}: ${resolution.basis} Evidence SHA-256 ${resolution.evidenceHash}.`;
        }
      }
    }
    if (!personId) {
      const candidates = db
        .prepare("SELECT DISTINCT person_id FROM aliases WHERE normalized=?")
        .all(name);
      if (candidates.length === 1) {
        status = "candidate";
        basis =
          "Unique full-name candidate only; affiliation and identity require corroboration";
      }
    }
  }
  const person = personId
    ? db
        .prepare(
          `SELECT p.id,p.name,p.status,p.role,p.is_pi,p.is_dir,p.source_date,${HAS_DIR_HISTORY_SQL} has_dir_history,${DIR_ALUM_SQL} dir_alum,${CURRENT_IC_SQL} current_ic FROM people p WHERE p.id=?`,
        )
        .get(personId)
    : null;
  const claim = personId
    ? db
        .prepare(
          "SELECT * FROM person_role_claims WHERE person_id=? ORDER BY as_of DESC LIMIT 1",
        )
        .get(personId)
    : null;
  const cluster = personId
    ? db
        .prepare(
          "SELECT * FROM person_research_role_groups WHERE person_id=? ORDER BY as_of DESC LIMIT 1",
        )
        .get(personId)
    : null;
  return {
    personId,
    orcid,
    status,
    basis,
    affiliationReported: explicit,
    role: personId ? roleCategory(person, claim, cluster) : "unknown",
    roleAsOf: cluster?.as_of || claim?.as_of || person?.source_date || null,
    personName: person?.name || null,
    dirAlum: person?.dir_alum === 1,
    directoryStatus: person?.status || null,
    currentIC: person?.current_ic || null,
    latestDirectoryRole: person?.role || null,
    latestDirectoryGroup: cluster?.group_key || null,
  };
}

export function indexAuthors(db, workId, authors) {
  const ownTransaction = !db.isTransaction;
  if (ownTransaction) db.exec("BEGIN IMMEDIATE");
  try {
    const identities = [];
    db.prepare("DELETE FROM authorships WHERE work_id=?").run(workId);
    for (const [position, a] of authors.entries()) {
      const evidence = identifyAuthor(db, workId, position, a);
      identities.push(evidence);
      const id = evidence.personId
        ? `person:${evidence.personId}`
        : evidence.orcid
          ? `orcid:${evidence.orcid}`
          : `occurrence:${workId}:${position}:${authorFingerprint(a).slice(0, 10)}`;
      db.prepare(
        "INSERT INTO research_authors(id,name,orcid) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET orcid=coalesce(excluded.orcid,research_authors.orcid)",
      ).run(id, cleanText(a.name), evidence.orcid);
      db.prepare("INSERT INTO authorships VALUES (?,?,?,?,?,?,?,?,?,?,?)").run(
        workId,
        position,
        id,
        evidence.personId,
        cleanText(a.name),
        evidence.orcid,
        JSON.stringify(a.affiliations || []),
        evidence.status,
        evidence.basis,
        evidence.role,
        evidence.roleAsOf,
      );
    }
    storeAuthorMetadata(db, workId, authors, identities);
    if (ownTransaction) db.exec("COMMIT");
  } catch (error) {
    if (ownTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function termsFromRaw(raw, source) {
  const terms = [];
  const add = (scheme, label, id = "", major = null, qualifiers = []) => {
    label = text(label);
    if (label)
      terms.push({ scheme, label, id: String(id || ""), major, qualifiers });
  };
  if (source === "pubmed") {
    const p = raw.MedlineCitation || {};
    for (const m of array(p.MeshHeadingList?.MeshHeading)) {
      const d = m.DescriptorName;
      add(
        "mesh",
        d,
        d?.["@_UI"],
        d?.["@_MajorTopicYN"] === "Y" ? 1 : 0,
        array(m.QualifierName).map((q) => ({
          id: q?.["@_UI"] || null,
          label: text(q),
          major: q?.["@_MajorTopicYN"] === "Y",
        })),
      );
    }
    for (const l of array(p.KeywordList))
      for (const k of array(l.Keyword)) add("author_keyword", k);
  } else if (source === "europepmc") {
    for (const m of array(raw.meshHeadingList?.meshHeading))
      add(
        "mesh",
        m.descriptorName,
        m.meshId,
        m.majorTopic_YN === "Y" ? 1 : null,
        array(m.meshQualifierList?.meshQualifier),
      );
    for (const k of array(raw.keywordList?.keyword)) add("source_keyword", k);
  } else if (source === "biorxiv") add("biorxiv_category", raw.category);
  else if (source === "crossref")
    for (const s of array(raw.subject)) add("crossref_subject", s);
  else if (source === "openalex")
    for (const t of array(raw.topics))
      add("openalex_topic", t.display_name, t.id);
  return terms;
}

export function indexObservation(db, workId, source, raw, observationId) {
  indexFunding(
    db,
    workId,
    source,
    observationId,
    fundingFromObservation(source, raw),
  );
  for (const t of termsFromRaw(raw, source))
    db.prepare(
      "INSERT OR IGNORE INTO paper_terms VALUES (?,?,?,?,?,?,?,?)",
    ).run(
      workId,
      t.scheme,
      t.id,
      t.label,
      JSON.stringify(t.qualifiers),
      t.major,
      source,
      observationId,
    );
  const selected = {};
  if (source === "europepmc")
    Object.assign(selected, {
      journal: raw.journalInfo,
      publication_types: raw.pubTypeList,
      grants: raw.grantsList,
      publication_dates: {
        first: raw.firstPublicationDate,
        electronic: raw.electronicPublicationDate,
        issue: raw.journalInfo?.printPublicationDate,
      },
      fulltext_links: raw.fullTextUrlList,
      corrections: raw.commentCorrectionList,
      language: raw.language,
      citation_count: raw.citedByCount,
    });
  if (source === "pubmed") {
    const p = raw.MedlineCitation || {};
    Object.assign(selected, {
      journal: p.Article?.Journal,
      publication_types: p.Article?.PublicationTypeList,
      grants: p.Article?.GrantList,
      publication_dates: {
        electronic: p.Article?.ArticleDate,
        issue: p.Article?.Journal?.JournalIssue?.PubDate,
        history: raw.PubmedData?.History,
      },
      corrections: p.CommentsCorrectionsList,
      language: p.Article?.Language,
      book_metadata: raw.BookDocument
        ? { ...raw.BookDocument, Sections: undefined, ReferenceList: undefined }
        : undefined,
    });
  }
  if (source === "biorxiv")
    Object.assign(selected, {
      version: raw.version,
      license: raw.license,
      category: raw.category,
      published_doi: raw.published,
      jatsxml: raw.jatsxml,
      posting_date: raw.date,
      server: raw.server,
    });
  if (source === "crossref")
    Object.assign(selected, {
      journal: raw["container-title"],
      issn: raw.ISSN,
      volume: raw.volume,
      issue: raw.issue,
      pages: raw.page,
      publisher: raw.publisher,
      licenses: raw.license,
      funding: raw.funder,
      references: raw.reference,
      relations: raw.relation,
      publication_dates: {
        published: raw.published,
        online: raw["published-online"],
        print: raw["published-print"],
      },
    });
  for (const [field, value] of Object.entries(selected))
    if (value !== undefined)
      db.prepare(
        "INSERT OR IGNORE INTO paper_metadata_fields VALUES (?,?,?,?,?)",
      ).run(workId, field, JSON.stringify(value), source, observationId);
  // Explicit publisher/API relationships only. Similar titles do not establish equivalence.
  if (source === "biorxiv" && /^10\.\d{4,9}\//i.test(raw.published || ""))
    db.prepare("INSERT OR IGNORE INTO work_relations VALUES (?,?,?,?)").run(
      workId,
      normalizeDoi(raw.published),
      "published_as",
      "bioRxiv API published DOI",
    );
  if (source === "crossref")
    for (const kind of ["is-preprint-of", "is-version-of"])
      for (const relation of array(raw.relation?.[kind]))
        if (relation["id-type"] === "doi")
          db.prepare(
            "INSERT OR IGNORE INTO work_relations VALUES (?,?,?,?)",
          ).run(
            workId,
            normalizeDoi(relation.id),
            kind,
            "Crossref publisher relation",
          );
}

export function syncFamilies(db) {
  const automatic = refreshAutomaticPreprintLinks(db);
  const generalized = refreshAutomaticVersionLinks(db);
  const publicationContext = loadPublicationContext(db);
  const supersededIds = new Set(
    generalized.links.map((l) => l.evidence?.supersededId).filter(Boolean),
  );
  const works = db
    .prepare("SELECT id,type,published,journal,review_status FROM works")
    .all();
  const byId = new Map(works.map((w) => [w.id, w]));
  const parent = new Map(works.map((w) => [w.id, w.id]));
  const blockedPairs = [
    ...db
      .prepare(
        "SELECT from_id,to_id FROM family_reviews WHERE decision='rejected'",
      )
      .all()
      .map((r) => [r.from_id, r.to_id]),
    ...generalized.distinct.map((r) => [r.leftId, r.rightId]),
  ].filter((p) => p.every((id) => parent.has(id)));
  const find = (id) => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root);
    while (parent.get(id) !== id) {
      const next = parent.get(id);
      parent.set(id, root);
      id = next;
    }
    return root;
  };
  const union = (a, b) => {
    if (
      !parent.has(a) ||
      !parent.has(b) ||
      byId.get(a).review_status === "excluded" ||
      byId.get(b).review_status === "excluded"
    )
      return;
    const x = find(a),
      y = find(b);
    if (
      x !== y &&
      blockedPairs.some(
        ([left, right]) =>
          (find(left) === x && find(right) === y) ||
          (find(left) === y && find(right) === x),
      )
    )
      return;
    if (x !== y) parent.set(y, x);
  };
  const rejected = new Set(
    db
      .prepare(
        "SELECT from_id,to_id FROM family_reviews WHERE decision='rejected'",
      )
      .all()
      .map((r) => [r.from_id, r.to_id].sort().join(":")),
  );
  for (const r of db
    .prepare(
      "SELECT r.from_id,i.work_id to_id FROM work_relations r JOIN identifiers i ON i.kind='doi' AND i.value=r.to_identifier WHERE r.kind IN ('published_as','is-preprint-of','is-version-of')",
    )
    .all())
    if (!rejected.has([r.from_id, r.to_id].sort().join(":")))
      union(r.from_id, r.to_id);
  for (const r of db
    .prepare(
      "SELECT from_id,to_id FROM family_reviews WHERE decision='verified'",
    )
    .all())
    union(r.from_id, r.to_id);
  for (const item of automatic.plan) union(item.preprintId, item.journalId);
  for (const item of generalized.links) union(item.leftId, item.rightId);
  const groups = new Map();
  for (const w of works) {
    const root = find(w.id);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(w);
  }
  const old = new Map(
    db
      .prepare("SELECT * FROM paper_families")
      .all()
      .map((r) => [r.work_id, r]),
  );
  const insert = db.prepare(
    "INSERT INTO paper_families VALUES (?,?,?,?) ON CONFLICT(work_id) DO UPDATE SET family_id=excluded.family_id,canonical_work_id=excluded.canonical_work_id,basis=excluded.basis",
  );
  const claimedFamilies = new Set();
  for (const members of groups.values()) {
    members.sort(
      (a, b) =>
        manifestationRank(b, publicationContext) -
          manifestationRank(a, publicationContext) ||
        Number(supersededIds.has(a.id)) - Number(supersededIds.has(b.id)) ||
        String(b.published).localeCompare(String(a.published)) ||
        a.id.localeCompare(b.id),
    );
    const existing = [
      ...new Set(
        members
          .map((w) => old.get(w.id)?.family_id)
          .filter((x) => x && !claimedFamilies.has(x)),
      ),
    ].sort();
    let family = existing[0] || `paper:${members.map((w) => w.id).sort()[0]}`;
    if (claimedFamilies.has(family))
      family += `:split:${digest(members.map((w) => w.id).sort()).slice(0, 10)}`;
    claimedFamilies.add(family);
    for (const previous of existing.slice(1))
      db.prepare("INSERT OR REPLACE INTO family_redirects VALUES (?,?)").run(
        previous,
        family,
      );
    for (const w of members)
      if (
        old.get(w.id)?.family_id !== family ||
        old.get(w.id)?.canonical_work_id !== members[0].id
      )
        insert.run(
          w.id,
          family,
          members[0].id,
          members.length > 1
            ? "Publisher/API, curator, or automatic abstract-version evidence"
            : "Single manifestation; no equivalence inferred",
        );
  }
  db.prepare(
    `UPDATE duplicate_candidates SET status='review'
    WHERE status='auto_resolved' AND EXISTS(SELECT 1 FROM paper_families a JOIN paper_families b ON a.family_id!=b.family_id
    WHERE a.work_id=duplicate_candidates.left_id AND b.work_id=duplicate_candidates.right_id)`,
  ).run();
  db.prepare(
    `UPDATE duplicate_candidates SET status='auto_resolved'
    WHERE status='review' AND EXISTS(SELECT 1 FROM paper_families a JOIN paper_families b ON a.family_id=b.family_id
    WHERE a.work_id=duplicate_candidates.left_id AND b.work_id=duplicate_candidates.right_id)`,
  ).run();
  return {
    manifestations: works.length,
    papers: groups.size,
    linkedVersions: works.length - groups.size,
    automaticPreprintLinks: automatic.plan.length,
    automaticFamilyLinks: generalized.links.length,
    automaticallyDistinct: generalized.distinct.length,
  };
}

function manifestationRank(w, context) {
  return publicationRank(w, context);
}

export function syncFamilyForRecord(db, id) {
  const w = db.prepare("SELECT * FROM works WHERE id=?").get(id);
  if (w.review_status === "excluded") return;
  const related = db
    .prepare(
      "SELECT r.from_id,i.work_id to_id FROM work_relations r JOIN identifiers i ON i.kind='doi' AND i.value=r.to_identifier WHERE (r.from_id=? OR r.to_identifier=?) AND r.kind IN ('published_as','is-preprint-of','is-version-of')",
    )
    .all(id, w.doi || "");
  const ids = new Set([id]);
  for (const r of related) {
    const rejection = db
      .prepare(
        "SELECT 1 FROM family_reviews WHERE decision='rejected' AND ((from_id=? AND to_id=?) OR (from_id=? AND to_id=?))",
      )
      .get(r.from_id, r.to_id, r.to_id, r.from_id);
    if (!rejection) {
      ids.add(r.from_id);
      ids.add(r.to_id);
    }
  }
  const existing = [];
  for (const work of [...ids]) {
    const f = db
      .prepare("SELECT * FROM paper_families WHERE work_id=?")
      .get(work);
    if (f) {
      existing.push(f.family_id);
      for (const m of db
        .prepare("SELECT work_id FROM paper_families WHERE family_id=?")
        .all(f.family_id))
        ids.add(m.work_id);
    }
  }
  const members = [...ids]
    .map((x) =>
      db
        .prepare(
          "SELECT id,type,published,journal,review_status FROM works WHERE id=?",
        )
        .get(x),
    )
    .filter((x) => x && x.review_status !== "excluded");
  const publicationContext = loadPublicationContext(
    db,
    members.map((m) => m.id),
  );
  members.sort(
    (a, b) =>
      manifestationRank(b, publicationContext) -
        manifestationRank(a, publicationContext) ||
      String(b.published).localeCompare(String(a.published)) ||
      a.id.localeCompare(b.id),
  );
  const family = existing.sort()[0] || `paper:${id}`;
  for (const old of new Set(existing))
    if (old !== family)
      db.prepare("INSERT OR REPLACE INTO family_redirects VALUES (?,?)").run(
        old,
        family,
      );
  for (const m of members)
    db.prepare(
      "INSERT INTO paper_families VALUES (?,?,?,?) ON CONFLICT(work_id) DO UPDATE SET family_id=excluded.family_id,canonical_work_id=excluded.canonical_work_id,basis=excluded.basis",
    ).run(
      m.id,
      family,
      members[0].id,
      members.length > 1
        ? "Explicit publisher/API relationship"
        : "Single manifestation",
    );
}

export function queueDuplicates(db) {
  const buckets = new Map();
  for (const w of db
    .prepare(
      "SELECT w.id,w.title,w.authors,w.year,f.family_id FROM works w LEFT JOIN paper_families f ON f.work_id=w.id WHERE review_status!='excluded'",
    )
    .all()) {
    const title = normalizeName(w.title);
    if (title.length < 30) continue;
    if (!buckets.has(title)) buckets.set(title, []);
    buckets.get(title).push(w);
  }
  let n = 0;
  for (const rows of buckets.values())
    for (let i = 0; i < rows.length; i++)
      for (let j = i + 1; j < rows.length; j++) {
        const a = rows[i],
          b = rows[j];
        if (a.family_id && a.family_id === b.family_id) continue;
        if (a.year && b.year && Math.abs(a.year - b.year) > 5) continue;
        const names = new Set(
          JSON.parse(a.authors).map((x) => normalizeName(x.name)),
        );
        if (
          !JSON.parse(b.authors).some((x) => names.has(normalizeName(x.name)))
        )
          continue;
        const [left, right] = [a.id, b.id].sort();
        db.prepare(
          "INSERT OR IGNORE INTO duplicate_candidates(left_id,right_id,basis) VALUES (?,?,?)",
        ).run(
          left,
          right,
          "Same normalized title and at least one shared printed author name; review required, not automatic equivalence",
        );
        n++;
      }
  return n;
}

export function indexWorkKnowledge(db, workId, record, source, observationId) {
  indexObservation(db, workId, source, record.raw || record, observationId);
  const row = db.prepare("SELECT authors FROM works WHERE id=?").get(workId);
  indexAuthors(db, workId, JSON.parse(row.authors));
}

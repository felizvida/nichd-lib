import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { captureWorkMetadata } from "./metadata-projector.mjs";
import { openDb } from "./db.mjs";
import {
  authorFingerprint,
  identifyAuthor,
  roleCategory,
  publicationIdentifierCandidates,
} from "./knowledge.mjs";
import {
  cleanText,
  digest,
  isNichdAffiliation,
  normalizeOrcid,
} from "./metadata-utils.mjs";
import { directoryNameMatcher, hasExpandedGivenName } from "./author-names.mjs";
import { CLUSTER_LABELS } from "./role-clusters.mjs";
import { HAS_DIR_HISTORY_SQL, DIR_ALUM_SQL } from "./alumni.mjs";

const recognizedRoles = new Set([
  ...Object.keys(CLUSTER_LABELS),
  "alumni",
  "dir_alumni",
]);
export const ROLE_REVIEW_RULE = "expanded-name-nichd-clusters-v2";

function directoryDate(db) {
  const row = db
    .prepare(
      "SELECT value FROM settings WHERE key IN ('directory-role-clusters','directory') ORDER BY CASE key WHEN 'directory-role-clusters' THEN 0 ELSE 1 END LIMIT 1",
    )
    .get();
  try {
    return JSON.parse(row?.value || "{}").asOf || "unknown date";
  } catch {
    return "unknown date";
  }
}

function completeFullName(name) {
  return hasExpandedGivenName(name);
}

export function buildRoleReviewPlan(db, { workIds = null } = {}) {
  const asOf = directoryDate(db);
  const works = db
    .prepare(
      "SELECT id,authors FROM works WHERE review_status!='excluded' ORDER BY id",
    )
    .all()
    .filter((work) => workIds === null || workIds.has(work.id));
  const matchName = directoryNameMatcher(db);
  const person = db.prepare(
    `SELECT p.id,p.name,p.status,p.role,p.is_pi,p.is_dir,p.source_date,${HAS_DIR_HISTORY_SQL} has_dir_history,${DIR_ALUM_SQL} dir_alum FROM people p WHERE p.id=?`,
  );
  const claim = db.prepare(
    "SELECT * FROM person_role_claims WHERE person_id=? ORDER BY as_of DESC LIMIT 1",
  );
  const cluster = db.prepare(
    "SELECT * FROM person_research_role_groups WHERE person_id=? ORDER BY as_of DESC LIMIT 1",
  );
  const knownOrcids = db.prepare(
    "SELECT value FROM person_identity_keys WHERE person_id=? AND kind='orcid'",
  );
  const review = db.prepare(
    "SELECT person_id,decision FROM identity_reviews WHERE work_id=? AND position=?",
  );
  const binding = db.prepare(
    "SELECT author_fingerprint FROM identity_review_bindings WHERE work_id=? AND position=?",
  );
  const identityKey = db.prepare(
    "SELECT DISTINCT person_id FROM person_identity_keys WHERE kind='orcid' AND value=?",
  );
  const authorship = db.prepare(
    "SELECT person_id,identity_status FROM authorships WHERE work_id=? AND position=?",
  );
  const counts = {
    works: works.length,
    authorOccurrences: 0,
    explicitNichdAffiliations: 0,
    incompleteNames: 0,
    noDirectoryMatch: 0,
    ambiguousDirectoryMatch: 0,
    conflictingIdentity: 0,
    unrecognizedRole: 0,
    existingReview: 0,
    alreadyVerified: 0,
    repeatedPersonOnWork: 0,
    eligible: 0,
  };
  const roleCounts = {};
  const plan = [];

  for (const work of works) {
    const authors = JSON.parse(work.authors);
    const personOccurrences = new Map();
    for (const author of authors) {
      if (!(author.affiliations || []).some(isNichdAffiliation)) continue;
      const ids = matchName(author.name);
      if (ids.length === 1)
        personOccurrences.set(
          ids[0].person_id,
          (personOccurrences.get(ids[0].person_id) || 0) + 1,
        );
    }
    for (const [position, author] of authors.entries()) {
      counts.authorOccurrences += 1;
      if (!(author.affiliations || []).some(isNichdAffiliation)) continue;
      counts.explicitNichdAffiliations += 1;
      if (!completeFullName(author.name)) {
        counts.incompleteNames += 1;
        continue;
      }
      const candidates = matchName(author.name);
      if (!candidates.length) {
        counts.noDirectoryMatch += 1;
        continue;
      }
      if (candidates.length !== 1) {
        counts.ambiguousDirectoryMatch += 1;
        continue;
      }
      const personRow = person.get(candidates[0].person_id);
      if (!personRow) {
        counts.noDirectoryMatch += 1;
        continue;
      }
      const indexed = authorship.get(work.id, position);
      const orcid = normalizeOrcid(author.orcid);
      const keys = orcid ? identityKey.all(orcid) : [];
      const identifierPeople = publicationIdentifierCandidates(db, author);
      const ownOrcids = knownOrcids
        .all(personRow.id)
        .map((row) => normalizeOrcid(row.value));
      if (
        (indexed?.identity_status === "verified" &&
          indexed.person_id !== personRow.id) ||
        keys.some((key) => key.person_id !== personRow.id) ||
        [...identifierPeople].some((id) => id !== personRow.id) ||
        (orcid && ownOrcids.length && !ownOrcids.includes(orcid))
      ) {
        counts.conflictingIdentity += 1;
        continue;
      }
      if (
        personOccurrences.get(personRow.id) > 1 ||
        db
          .prepare(
            "SELECT 1 FROM authorships WHERE work_id=? AND person_id=? AND identity_status='verified' AND position!=? LIMIT 1",
          )
          .get(work.id, personRow.id, position)
      ) {
        counts.repeatedPersonOnWork += 1;
        continue;
      }
      const role = roleCategory(
        personRow,
        claim.get(personRow.id),
        cluster.get(personRow.id),
      );
      if (!recognizedRoles.has(role)) {
        counts.unrecognizedRole += 1;
        continue;
      }
      const oldReview = review.get(work.id, position);
      if (oldReview) {
        const oldBinding = binding.get(work.id, position);
        if (
          oldReview.decision === "verified" &&
          oldReview.person_id === personRow.id &&
          oldBinding?.author_fingerprint === authorFingerprint(author)
        )
          counts.alreadyVerified += 1;
        else counts.existingReview += 1;
        continue;
      }
      if (
        indexed?.identity_status === "verified" &&
        indexed.person_id === personRow.id
      ) {
        counts.alreadyVerified += 1;
        continue;
      }
      const basis =
        `Evidence-based bulk review: the publication reports a per-author NICHD affiliation and the expanded name, with compatible middle names/initials, has one unique match in the imported NICHD directory or independently reviewed publication-name evidence; directory snapshot dated ${asOf}; ` +
        `latest directory category ${role}. This establishes the latest observed directory role/status, not the role at publication.`;
      plan.push({
        workId: work.id,
        position,
        personId: personRow.id,
        authorName: author.name,
        role,
        basis,
        fingerprint: authorFingerprint(author),
        metadataHash: digest(author),
      });
      counts.eligible += 1;
      roleCounts[role] = (roleCounts[role] || 0) + 1;
    }
  }
  return {
    rule: ROLE_REVIEW_RULE,
    directoryAsOf: asOf,
    counts,
    roleCounts,
    plan,
  };
}

export function roleCoverage(db) {
  const rows = db
    .prepare(
      `SELECT a.work_id,a.identity_status,a.role,a.affiliations
       FROM authorships a JOIN works w ON w.id=a.work_id
       WHERE w.review_status!='excluded'`,
    )
    .all();
  const rolePapers = new Set();
  const affiliationPapers = new Set();
  const unresolvedAffiliationPapers = new Set();
  const roleCounts = {};
  let roleOccurrences = 0;
  let affiliationOccurrences = 0;
  let unresolvedAffiliationOccurrences = 0;
  for (const row of rows) {
    const roleVerified =
      row.identity_status === "verified" && recognizedRoles.has(row.role);
    if (roleVerified) {
      roleOccurrences += 1;
      roleCounts[row.role] = (roleCounts[row.role] || 0) + 1;
      rolePapers.add(row.work_id);
    }
    const explicit = JSON.parse(row.affiliations || "[]").some(
      isNichdAffiliation,
    );
    if (!explicit) continue;
    affiliationOccurrences += 1;
    affiliationPapers.add(row.work_id);
    if (!roleVerified) {
      unresolvedAffiliationOccurrences += 1;
      unresolvedAffiliationPapers.add(row.work_id);
    }
  }
  return {
    visiblePapers: db
      .prepare("SELECT count(*) n FROM works WHERE review_status!='excluded'")
      .get().n,
    indexedAuthorships: rows.length,
    roleOccurrences,
    rolePapers: rolePapers.size,
    roleCounts,
    affiliationOccurrences,
    affiliationPapers: affiliationPapers.size,
    unresolvedAffiliationOccurrences,
    unresolvedAffiliationPapers: unresolvedAffiliationPapers.size,
    affiliationPapersWithoutRole: [...affiliationPapers].filter(
      (id) => !rolePapers.has(id),
    ).length,
  };
}

export function applyRoleReviewPlan(db, result, { transaction = true } = {}) {
  const insertReview = db.prepare(
    "INSERT INTO identity_reviews(work_id,position,person_id,decision,basis,reviewed_at) VALUES (?,?,?,'verified',?,CURRENT_TIMESTAMP)",
  );
  const insertBinding = db.prepare(
    "INSERT INTO identity_review_bindings(work_id,position,author_fingerprint) VALUES (?,?,?)",
  );
  const workAuthors = db.prepare(
    "SELECT authors,review_status FROM works WHERE id=?",
  );
  const touched = new Set();
  if (transaction) db.exec("BEGIN IMMEDIATE");
  try {
    // Recompute the decisions under the write lock. Bind source metadata as
    // well as the displayed name/ORCID; an affiliation change invalidates a plan.
    const fresh = buildRoleReviewPlan(db, {
      workIds: new Set(result.plan.map((item) => item.workId)),
    });
    const eligible = new Map(
      fresh.plan.map((item) => [`${item.workId}:${item.position}`, item]),
    );
    for (const item of result.plan) {
      const current = eligible.get(`${item.workId}:${item.position}`);
      if (
        !current ||
        current.personId !== item.personId ||
        current.fingerprint !== item.fingerprint ||
        current.metadataHash !== item.metadataHash ||
        current.role !== item.role
      )
        throw Error("stale_role_identity_plan");
    }
    for (const item of result.plan) {
      insertReview.run(item.workId, item.position, item.personId, item.basis);
      insertBinding.run(item.workId, item.position, item.fingerprint);
      touched.add(item.workId);
      const author = JSON.parse(workAuthors.get(item.workId).authors)[
        item.position
      ];
      const evidence = identifyAuthor(db, item.workId, item.position, author);
      if (evidence.status !== "verified" || evidence.personId !== item.personId)
        throw Error("role_review_identity_mismatch");
      const authorId = `person:${item.personId}`;
      db.prepare(
        "INSERT OR IGNORE INTO research_authors(id,name,orcid) VALUES (?,?,?)",
      ).run(authorId, cleanText(author.name), evidence.orcid);
      const old = db
        .prepare("SELECT 1 FROM authorships WHERE work_id=? AND position=?")
        .get(item.workId, item.position);
      if (old)
        db.prepare(
          "UPDATE authorships SET author_id=?,person_id=?,identity_status='verified',basis=?,role=?,role_as_of=? WHERE work_id=? AND position=?",
        ).run(
          authorId,
          item.personId,
          evidence.basis,
          evidence.role,
          evidence.roleAsOf,
          item.workId,
          item.position,
        );
      else
        db.prepare(
          "INSERT INTO authorships VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        ).run(
          item.workId,
          item.position,
          authorId,
          item.personId,
          cleanText(author.name),
          evidence.orcid,
          JSON.stringify(author.affiliations || []),
          "verified",
          evidence.basis,
          evidence.role,
          evidence.roleAsOf,
        );
    }
    for (const id of touched) captureWorkMetadata(db, id);
    if (transaction) db.exec("COMMIT");
  } catch (error) {
    if (transaction) db.exec("ROLLBACK");
    throw error;
  }
  return { reviewed: result.plan.length, touchedWorks: touched.size };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const mode = process.argv[2] || "audit";
  if (!new Set(["audit", "apply"]).has(mode))
    throw new Error(
      "Usage: node server/review-role-identities.mjs [audit|apply]",
    );
  const filename = path.resolve(
    process.env.DATA_DIR || "data",
    "nichd-pub.sqlite",
  );
  const db =
    mode === "apply"
      ? openDb(filename)
      : new DatabaseSync(filename, { readOnly: true });
  try {
    const result = buildRoleReviewPlan(db);
    const output = {
      mode,
      directoryAsOf: result.directoryAsOf,
      counts: result.counts,
      roleCounts: result.roleCounts,
      sample: result.plan
        .slice(0, 20)
        .map(({ basis: _basis, ...item }) => item),
      before: roleCoverage(db),
    };
    if (mode === "apply") {
      output.applied = applyRoleReviewPlan(db, result);
      output.after = roleCoverage(db);
    }
    console.log(JSON.stringify(output, null, 2));
  } finally {
    db.close();
  }
}

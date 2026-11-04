import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { openDb } from "./db.mjs";
import { isNichdAffiliation } from "./metadata-utils.mjs";
import { pruneSemanticIndex } from "./semantic-index.mjs";

export const AFFILIATION_CULL_RULE = "complete-author-affiliations-v1";

function authorsFor(work) {
  try {
    const value = JSON.parse(work.authors || "[]");
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function manifestationEvidence(db, work) {
  const authors = authorsFor(work);
  const explicitNichd = authors.some((author) =>
    (author.affiliations || []).some(isNichdAffiliation),
  );
  const verifiedIdentity = Boolean(
    db
      .prepare(
        "SELECT 1 FROM authorships WHERE work_id=? AND identity_status='verified' LIMIT 1",
      )
      .get(work.id),
  );
  const completeAffiliations =
    authors.length > 0 &&
    authors.every(
      (author) =>
        String(author.name || "").trim() &&
        Array.isArray(author.affiliations) &&
        author.affiliations.some((value) => String(value || "").trim()),
    );
  return {
    workId: work.id,
    title: work.title,
    reviewStatus: work.review_status,
    authorCount: authors.length,
    explicitNichd,
    verifiedIdentity,
    completeAffiliations,
  };
}

export function buildAffiliationAudit(db) {
  const works = db
    .prepare(
      `SELECT w.id,w.title,w.authors,w.review_status,
              coalesce(f.family_id,'paper:'||w.id) family_id
       FROM works w
       LEFT JOIN paper_families f ON f.work_id=w.id
       WHERE w.review_status!='excluded'
       ORDER BY family_id,w.id`,
    )
    .all();
  const families = new Map();
  for (const work of works) {
    if (!families.has(work.family_id)) families.set(work.family_id, []);
    families.get(work.family_id).push(manifestationEvidence(db, work));
  }

  const decisions = [];
  for (const [familyId, members] of families) {
    let decision = "unresolved";
    let basis = "incomplete_author_affiliations";
    if (members.some((member) => member.reviewStatus === "included")) {
      decision = "retain";
      basis = "curator_included";
    } else if (members.some((member) => member.explicitNichd)) {
      decision = "retain";
      basis = "explicit_nichd_affiliation";
    } else if (members.some((member) => member.verifiedIdentity)) {
      decision = "retain";
      basis = "verified_nichd_identity";
    } else if (members.every((member) => member.completeAffiliations)) {
      decision = "exclude";
      basis = "all_authors_have_non_nichd_affiliations";
    } else if (members.every((member) => member.authorCount === 0)) {
      basis = "no_authors";
    }
    decisions.push({ familyId, decision, basis, members });
  }

  const summary = {
    rule: AFFILIATION_CULL_RULE,
    scannedFamilies: decisions.length,
    scannedManifestations: works.length,
    retainFamilies: decisions.filter((item) => item.decision === "retain")
      .length,
    retainManifestations: decisions
      .filter((item) => item.decision === "retain")
      .reduce((count, item) => count + item.members.length, 0),
    excludeFamilies: decisions.filter((item) => item.decision === "exclude")
      .length,
    excludeManifestations: decisions
      .filter((item) => item.decision === "exclude")
      .reduce((count, item) => count + item.members.length, 0),
    unresolvedFamilies: decisions.filter(
      (item) => item.decision === "unresolved",
    ).length,
    unresolvedManifestations: decisions
      .filter((item) => item.decision === "unresolved")
      .reduce((count, item) => count + item.members.length, 0),
    bases: Object.fromEntries(
      [...new Set(decisions.map((item) => item.basis))]
        .sort()
        .map((basis) => [
          basis,
          decisions.filter((item) => item.basis === basis).length,
        ]),
    ),
  };
  return { summary, decisions };
}

export function applyAffiliationAudit(db, audit) {
  const update = db.prepare(
    "UPDATE works SET review_status='excluded',updated_at=CURRENT_TIMESTAMP WHERE id=? AND review_status!='excluded'",
  );
  const record = db.prepare(
    "INSERT OR REPLACE INTO exceptions(id,kind,detail,created_at) VALUES (?,'non_nichd_affiliation',?,CURRENT_TIMESTAMP)",
  );
  let excluded = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const family of audit.decisions) {
      if (family.decision !== "exclude") continue;
      for (const member of family.members) {
        excluded += Number(update.run(member.workId).changes);
        record.run(
          `affiliation-cull:${AFFILIATION_CULL_RULE}:${member.workId}`,
          JSON.stringify({
            rule: AFFILIATION_CULL_RULE,
            familyId: family.familyId,
            workId: member.workId,
            decision: "excluded",
            basis: family.basis,
            authorCount: member.authorCount,
            completeAffiliations: member.completeAffiliations,
            explicitNichd: member.explicitNichd,
            verifiedIdentity: member.verifiedIdentity,
          }),
        );
      }
    }
    db.prepare(
      "INSERT INTO settings(key,value) VALUES ('affiliation_cull',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    ).run(
      JSON.stringify({
        rule: AFFILIATION_CULL_RULE,
        appliedAt: new Date().toISOString(),
        ...audit.summary,
      }),
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return { excluded, prunedSemanticDocuments: pruneSemanticIndex(db) };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const mode = process.argv[2] || "audit";
  if (!new Set(["audit", "apply"]).has(mode))
    throw new Error("Usage: node server/audit-affiliations.mjs [audit|apply]");
  const filename = path.resolve(
    process.env.DATA_DIR || "data",
    "nichd-pub.sqlite",
  );
  const db =
    mode === "apply"
      ? openDb(filename)
      : new DatabaseSync(filename, { readOnly: true });
  try {
    const audit = buildAffiliationAudit(db);
    const output = {
      mode,
      ...audit.summary,
      excludeSample: audit.decisions
        .filter((item) => item.decision === "exclude")
        .slice(0, 20)
        .map((item) => ({
          familyId: item.familyId,
          works: item.members.map(({ workId, title }) => ({ workId, title })),
        })),
      unresolvedSample: audit.decisions
        .filter((item) => item.decision === "unresolved")
        .slice(0, 10)
        .map((item) => ({
          familyId: item.familyId,
          basis: item.basis,
          works: item.members.map(({ workId, title }) => ({ workId, title })),
        })),
    };
    if (mode === "apply") output.applied = applyAffiliationAudit(db, audit);
    console.log(JSON.stringify(output, null, 2));
  } finally {
    db.close();
  }
}

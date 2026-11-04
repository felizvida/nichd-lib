import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { annotateAuthors } from "./db.mjs";
import { buildRoleReviewPlan } from "./review-role-identities.mjs";

export function auditColorCoverage(db) {
  const counts = {
    activeManifestations: 0,
    canonicalPapers: 0,
    roleColored: 0,
    affiliationOnly: 0,
    directoryCandidateOnly: 0,
    noColor: 0,
    canonicalNoColor: 0,
    noAuthors: 0,
    blankAuthorEntries: 0,
    missingAbstracts: 0,
    storedXmlWithoutAuthors: 0,
    storedXmlWithoutAbstract: 0,
  };
  const noColorReasons = {},
    venues = {},
    rows = [];
  for (const w of db
    .prepare(
      `SELECT w.id,w.title,w.abstract,w.authors,w.journal,
    coalesce(f.canonical_work_id,w.id) canonical_id,
    EXISTS(SELECT 1 FROM files x WHERE x.work_id=w.id AND x.media_type='application/xml') stored_xml
    FROM works w LEFT JOIN paper_families f ON f.work_id=w.id WHERE w.review_status!='excluded' ORDER BY w.id`,
    )
    .iterate()) {
    const authors = annotateAuthors(db, w.id, JSON.parse(w.authors));
    const named = authors.filter((a) => a.name?.trim());
    const role = named.some(
      (a) => a.identity?.status === "verified" && a.identity.role !== "unknown",
    );
    const aff = named.some((a) =>
      ["affiliation", "verified_identity"].includes(a.nichdEvidence?.kind),
    );
    const candidate = named.some(
      (a) => a.nichdEvidence?.kind === "directory_candidate",
    );
    const canonical = w.id === w.canonical_id;
    const reason = role
      ? "roleColored"
      : aff
        ? "affiliationOnly"
        : candidate
          ? "directoryCandidateOnly"
          : !named.length
            ? "missing_authors"
            : named.some((a) => !(a.affiliations || []).some((x) => x.trim()))
              ? "incomplete_author_affiliations"
              : "no_nichd_evidence_in_listed_authors";
    counts.activeManifestations++;
    counts.canonicalPapers += Number(canonical);
    counts.noAuthors += Number(!named.length);
    counts.blankAuthorEntries += authors.length - named.length;
    counts.missingAbstracts += Number(!w.abstract?.trim());
    counts.storedXmlWithoutAuthors += Number(w.stored_xml && !named.length);
    counts.storedXmlWithoutAbstract += Number(
      w.stored_xml && !w.abstract?.trim(),
    );
    if (role || aff || candidate) counts[reason]++;
    else {
      counts.noColor++;
      counts.canonicalNoColor += Number(canonical);
      noColorReasons[reason] = (noColorReasons[reason] || 0) + 1;
    }
    const venue = w.journal || "unrecorded";
    if (!venues[venue])
      venues[venue] = { papers: 0, noAuthors: 0, missingAbstract: 0 };
    venues[venue].papers++;
    venues[venue].noAuthors += Number(!named.length);
    venues[venue].missingAbstract += Number(!w.abstract?.trim());
    rows.push({
      id: w.id,
      canonicalId: w.canonical_id,
      title: w.title,
      reason,
      authors: named.length,
      blankAuthors: authors.length - named.length,
      abstractMissing: !w.abstract?.trim(),
      storedXml: Boolean(w.stored_xml),
    });
  }
  const rolePlan = buildRoleReviewPlan(db);
  return {
    scannedAt: new Date().toISOString(),
    scope:
      "Every active manifestation and canonical family, independent of page/offset",
    counts,
    noColorReasons,
    missingMetadataByVenue: Object.entries(venues)
      .filter(([, v]) => v.noAuthors || v.missingAbstract)
      .sort((a, b) => b[1].noAuthors - a[1].noAuthors)
      .map(([venue, data]) => ({ venue, ...data })),
    remainingRoleAssignments: rolePlan.counts,
    rows,
  };
}
if (import.meta.url === `file://${process.argv[1]}`) {
  const db = new DatabaseSync(
    path.resolve(process.env.DATA_DIR || "data", "nichd-pub.sqlite"),
    { readOnly: true },
  );
  try {
    console.log(JSON.stringify(auditColorCoverage(db)));
  } finally {
    db.close();
  }
}

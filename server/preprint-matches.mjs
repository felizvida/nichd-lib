import { cleanText, normalizeName, normalizeOrcid } from "./metadata-utils.mjs";
import { acceptedStudyEvidence, studyPairHash } from "./preprint-semantics.mjs";
import {
  isPreprintManifestation,
  loadPublicationContext,
  publicationKind,
} from "./publication-stage.mjs";
export { isPreprintManifestation } from "./publication-stage.mjs";

export const PREPRINT_MATCH_RULE = "near-identical-abstract-v1";

export function tokens(text) {
  return (
    cleanText(text)
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) || []
  );
}
function bigrams(words) {
  return new Set(words.slice(1).map((word, i) => `${words[i]} ${word}`));
}
export function dice(a, b) {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const item of a) if (b.has(item)) shared++;
  return (2 * shared) / (a.size + b.size);
}
function authorKeys(author) {
  const parts = normalizeName(author.name).split(" ").filter(Boolean);
  const keys = [];
  const orcid = normalizeOrcid(author.orcid);
  if (orcid) keys.push(`orcid:${orcid}`);
  if (parts.length < 2) return keys;
  // PubMed can print Surname AB; publisher/preprint records often expand names.
  const initialsLast = /^[A-Z]{1,4}$/.test(
    cleanText(author.name).split(/\s+/).at(-1)?.replaceAll(".", ""),
  );
  const surname = initialsLast ? parts[0] : parts.at(-1);
  const initial = initialsLast ? parts.at(-1)[0] : parts[0][0];
  if (surname.length > 1) keys.push(`name:${surname}:${initial}`);
  return keys;
}
export function authorEvidence(a, b) {
  const left = JSON.parse(a.authors || "[]"),
    right = JSON.parse(b.authors || "[]");
  // Bipartite matching prevents repeated names/keys from counting twice.
  const adjacency = left.map((author) => {
    const keys = new Set(authorKeys(author));
    return right
      .map((other, i) =>
        authorKeys(other).some((key) => keys.has(key)) ? i : -1,
      )
      .filter((i) => i >= 0);
  });
  const assigned = new Map();
  const visit = (i, seen) => {
    for (const j of adjacency[i]) {
      if (seen.has(j)) continue;
      seen.add(j);
      if (!assigned.has(j) || visit(assigned.get(j), seen)) {
        assigned.set(j, i);
        return true;
      }
    }
    return false;
  };
  for (const [i] of left.entries()) visit(i, new Set());
  const shared = assigned.size;
  return {
    sharedAuthors: shared,
    authorOverlap: shared / Math.max(1, Math.min(left.length, right.length)),
    authorCoverage: shared / Math.max(1, left.length, right.length),
    sufficient:
      shared >= (left.length === 1 && right.length === 1 ? 1 : 2) &&
      shared / Math.max(1, Math.min(left.length, right.length)) >= 0.5,
  };
}
function dateBounds(value) {
  if (!/^\d{4}(?:-\d{2})?(?:-\d{2})?$/.test(value || "")) return null;
  const [year, month, day] = value.split("-").map(Number);
  return [
    Date.UTC(year, (month || 1) - 1, day || 1),
    day
      ? Date.UTC(year, month - 1, day)
      : month
        ? Date.UTC(year, month, 0)
        : Date.UTC(year, 11, 31),
  ];
}
export function preprintCandidateEvidence(preprint, journal) {
  if (
    !isPreprintManifestation(preprint) ||
    !["article", "journal-article"].includes(journal.type) ||
    !journal.journal ||
    isPreprintManifestation(journal)
  )
    return null;
  const preDate = dateBounds(preprint.published),
    journalDate = dateBounds(journal.published);
  if (!preDate || !journalDate || journalDate[0] < preDate[1]) return null;
  const titleLeft = tokens(preprint.title),
    titleRight = tokens(journal.title);
  const titleSimilarity = dice(new Set(titleLeft), new Set(titleRight));
  // Numerical distinctions in gene names, cohorts or interventions matter.
  const numericTitle = (words) =>
    words
      .filter((word) => /\d/.test(word))
      .sort()
      .join("|");
  if (
    titleSimilarity < 0.8 ||
    numericTitle(titleLeft) !== numericTitle(titleRight)
  )
    return null;
  const authors = authorEvidence(preprint, journal);
  if (!authors.sufficient) return null;
  const left = tokens(preprint.abstract),
    right = tokens(journal.abstract);
  if (Math.min(left.length, right.length) < 80) return null;
  const abstractLengthRatio =
    Math.min(left.length, right.length) / Math.max(left.length, right.length);
  const abstractSimilarity = dice(bigrams(left), bigrams(right));
  return {
    rule: PREPRINT_MATCH_RULE,
    titleSimilarity,
    abstractSimilarity,
    abstractLengthRatio,
    sharedAuthors: authors.sharedAuthors,
    authorOverlap: authors.authorOverlap,
  };
}
export function comparePreprintJournal(preprint, journal) {
  const evidence = preprintCandidateEvidence(preprint, journal);
  return evidence &&
    evidence.abstractLengthRatio >= 0.85 &&
    evidence.abstractSimilarity >= 0.9
    ? evidence
    : null;
}

export function buildAutomaticPreprintPlan(db) {
  const works = db
    .prepare(
      `SELECT w.id,w.title,w.abstract,w.authors,w.type,w.journal,w.published,
      coalesce(f.family_id,'paper:'||w.id) family_id,coalesce(f.canonical_work_id,w.id) canonical_work_id
      FROM works w LEFT JOIN paper_families f ON f.work_id=w.id WHERE w.review_status!='excluded'`,
    )
    .all();
  const preprints = works.filter(isPreprintManifestation);
  const publicationContext = loadPublicationContext(db);
  const journals = works.filter(
    (w) =>
      ["article", "journal-article"].includes(w.type) &&
      !isPreprintManifestation(w) &&
      w.journal &&
      publicationKind(w, publicationContext) === "article" &&
      w.canonical_work_id === w.id,
  );
  const byId = new Map(works.map((w) => [w.id, w]));
  const index = new Map();
  for (const journal of journals)
    for (const author of JSON.parse(journal.authors))
      for (const key of authorKeys(author)) {
        if (!index.has(key)) index.set(key, new Set());
        index.get(key).add(journal.id);
      }
  const rejected = new Set(
    db
      .prepare(
        "SELECT from_id,to_id FROM family_reviews WHERE decision='rejected'",
      )
      .all()
      .map((row) =>
        [byId.get(row.from_id)?.family_id, byId.get(row.to_id)?.family_id]
          .sort()
          .join("|"),
      ),
  );
  const semanticDecisions = new Map(
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE name='semantic_version_decisions'",
      )
      .get()
      ? db
          .prepare(
            "SELECT source_hash,result_json FROM semantic_version_decisions WHERE status='complete'",
          )
          .all()
          .map((row) => [row.source_hash, JSON.parse(row.result_json)])
      : [],
  );
  const semanticCandidates = [];
  const plan = [],
    ambiguous = [];
  const automaticPreprints = new Set(
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE name='automatic_preprint_links'",
      )
      .get()
      ? db
          .prepare("SELECT preprint_id FROM automatic_preprint_links")
          .all()
          .map((row) => row.preprint_id)
      : [],
  );
  let alreadyLinked = 0;
  for (const preprint of preprints) {
    // Explicit publisher/review links already provide the desired presentation.
    const preferred = byId.get(preprint.canonical_work_id);
    if (
      preferred &&
      !isPreprintManifestation(preferred) &&
      !automaticPreprints.has(preprint.id)
    ) {
      alreadyLinked++;
      continue;
    }
    const candidates = new Set();
    for (const author of JSON.parse(preprint.authors))
      for (const key of authorKeys(author))
        for (const id of index.get(key) || []) candidates.add(id);
    const matches = [];
    const unresolvedAlternatives = [];
    for (const id of candidates) {
      const journal = byId.get(id);
      if (
        rejected.has([preprint.family_id, journal.family_id].sort().join("|"))
      )
        continue;
      const candidate = preprintCandidateEvidence(preprint, journal);
      if (!candidate) continue;
      const literal = comparePreprintJournal(preprint, journal);
      const hash = studyPairHash(preprint, journal);
      const semantic = acceptedStudyEvidence(
        semanticDecisions.get(hash) || {},
        preprint,
        journal,
      );
      if (!literal)
        semanticCandidates.push({
          preprintId: preprint.id,
          journalId: journal.id,
          sourceHash: hash,
          titleSimilarity: candidate.titleSimilarity,
          evaluated: semanticDecisions.has(hash),
        });
      if (
        !literal &&
        !semantic &&
        !semanticDecisions
          .get(hash)
          ?.assessments?.every((a) => a.verdict === "different_study")
      )
        unresolvedAlternatives.push(journal.id);
      const evidence = literal || (semantic && { ...candidate, ...semantic });
      if (evidence)
        matches.push({
          preprintId: preprint.id,
          journalId: journal.id,
          preprintTitle: preprint.title,
          journalTitle: journal.title,
          ...evidence,
        });
    }
    if (
      matches.some((m) => m.rule !== PREPRINT_MATCH_RULE) &&
      unresolvedAlternatives.length
    )
      ambiguous.push({
        preprintId: preprint.id,
        journalIds: [
          ...matches.map((m) => m.journalId),
          ...unresolvedAlternatives,
        ],
        reason: "unresolved competing same-study candidate",
      });
    else if (matches.length === 1) plan.push(matches[0]);
    else if (matches.length > 1)
      ambiguous.push({
        preprintId: preprint.id,
        journalIds: matches.map((m) => m.journalId),
      });
  }
  return {
    rule: PREPRINT_MATCH_RULE,
    scannedManifestations: works.length,
    scannedPreprints: preprints.length,
    alreadyLinked,
    ambiguous,
    semanticCandidates,
    plan,
  };
}

export function refreshAutomaticPreprintLinks(db) {
  const result = buildAutomaticPreprintPlan(db);
  db.prepare(
    "UPDATE automatic_preprint_links SET status='stale',updated_at=CURRENT_TIMESTAMP WHERE status='active'",
  ).run();
  const insert =
    db.prepare(`INSERT INTO automatic_preprint_links(preprint_id,journal_id,rule,evidence_json,status)
    VALUES (?,?,?,?,'active') ON CONFLICT(preprint_id,journal_id) DO UPDATE SET
    rule=excluded.rule,evidence_json=excluded.evidence_json,status='active',updated_at=CURRENT_TIMESTAMP`);
  for (const item of result.plan)
    insert.run(
      item.preprintId,
      item.journalId,
      item.rule,
      JSON.stringify(item),
    );
  return result;
}

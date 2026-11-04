import {
  cleanText,
  digest,
  normalizeName,
  normalizeDoi,
} from "./metadata-utils.mjs";
import { authorEvidence, tokens, dice } from "./preprint-matches.mjs";
import {
  loadPublicationContext,
  publicationKind,
} from "./publication-stage.mjs";
import {
  acceptedStudyEvidence,
  studyPairHash,
  studySource,
} from "./preprint-semantics.mjs";
export const VERSION_HEURISTIC_RULE = "publication-family-v1";
const pairKey = (a, b) => [a, b].sort().join("|");
const titleKey = (w) => tokens(w.title).join(" ");
const compactTitle = (w) => titleKey(w).replaceAll(" ", "");
const wordPairs = (w) => {
  const words = tokens(w.abstract);
  return new Set(words.slice(1).map((x, i) => `${words[i]} ${x}`));
};
const year = (w) => Number(String(w.published).slice(0, 4)) || null;
export function distinctTitleEvidence(a, b) {
  for (const [label, re] of [
    ["different numbered parts", /\bpart\s+([ivx]+|\d+)\b/i],
    ["different disease types", /\btype\s+([ivx]+|\d+)\b/i],
  ]) {
    const left = cleanText(a.title).match(re)?.[1]?.toLowerCase(),
      right = cleanText(b.title).match(re)?.[1]?.toLowerCase();
    const number = (x) =>
      ({
        i: "1",
        ii: "2",
        iii: "3",
        iv: "4",
        v: "5",
        vi: "6",
        vii: "7",
        viii: "8",
        ix: "9",
        x: "10",
      })[x] || x;
    if (left && right && number(left) !== number(right)) return label;
  }
  const years = (w) =>
    [...cleanText(w.title).matchAll(/\b(?:19|20)\d{2}\b/g)]
      .map((m) => m[0])
      .join("|");
  if (years(a) && years(b) && years(a) !== years(b))
    return "different explicitly named years";
  return null;
}
export function duplicateReviewClue(a, b, context) {
  const kinds = [publicationKind(a, context), publicationKind(b, context)];
  if (kinds.includes("retracted"))
    return {
      blocker:
        "A version is marked retracted; a valid replacement is not established.",
      reviewHint:
        "Check the retraction or republication notice for an explicit replacement link. Similar abstracts alone are not enough.",
    };
  if (kinds.includes("notice"))
    return {
      blocker:
        "The correction or notice lacks a confirmed link to the same original paper.",
      reviewHint:
        "Check the notice’s original-paper DOI or PMID; do not group separate papers merely because their correction titles match.",
    };
  const contrast = distinctTitleEvidence(a, b);
  if (contrast)
    return {
      blocker: `Titles name ${contrast}.`,
      reviewHint:
        "Check whether these are separate annual reports, numbered parts or study populations rather than revisions of one paper.",
    };
  if (!authorEvidence(a, b).sufficient)
    return {
      blocker: "Author overlap does not corroborate a shared paper.",
      reviewHint:
        "Check the full author lists and publisher version links; a similar title alone does not establish the same study.",
    };
  if (Math.min(tokens(a.abstract).length, tokens(b.abstract).length) < 60)
    return {
      blocker:
        "Abstract evidence is missing or too short, and metadata does not establish version lineage.",
      reviewHint:
        "Check publisher version links, publication types and study identifiers. A poster or meeting abstract must not replace a full preprint.",
    };
  return {
    blocker:
      "Available evidence has not established a single shared study or an unambiguous version relationship.",
    reviewHint:
      "Compare cohort or trial identifiers, experimental material and main results, then check publisher version links. A shared topic is not enough.",
  };
}
export function buildAutomaticVersionPlan(db) {
  const works = db
    .prepare(
      `SELECT w.*,f.family_id,f.canonical_work_id FROM works w LEFT JOIN paper_families f ON f.work_id=w.id WHERE w.review_status!='excluded'`,
    )
    .all();
  const byId = new Map(works.map((w) => [w.id, w])),
    byPmid = new Map(
      works.filter((w) => w.pmid).map((w) => [String(w.pmid), w]),
    );
  const context = loadPublicationContext(db),
    links = new Map(),
    distinct = new Map(),
    semanticCandidates = [];
  const prior = new Set(
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE name='automatic_family_links'",
      )
      .get()
      ? db
          .prepare("SELECT left_id,right_id FROM automatic_family_links")
          .all()
          .map((r) => pairKey(r.left_id, r.right_id))
      : [],
  );
  const rejections = db
    .prepare(
      "SELECT from_id,to_id FROM family_reviews WHERE decision='rejected'",
    )
    .all();
  const rejected = (a, b) =>
    rejections.some(
      (r) =>
        ([r.from_id, r.to_id].includes(a.id) &&
          [r.from_id, r.to_id].includes(b.id)) ||
        (byId.get(r.from_id)?.family_id &&
          byId.get(r.from_id)?.family_id === a.family_id &&
          byId.get(r.to_id)?.family_id === b.family_id) ||
        (byId.get(r.from_id)?.family_id &&
          byId.get(r.from_id)?.family_id === b.family_id &&
          byId.get(r.to_id)?.family_id === a.family_id),
    );
  const fingerprints = (a, b) =>
    digest({
      rule: VERSION_HEURISTIC_RULE,
      a: studySource(a),
      b: studySource(b),
      context: [context.get(a.id), context.get(b.id)],
    });
  const link = (a, b, basis, evidence = {}) => {
    if (a.id === b.id || rejected(a, b)) return;
    const [left, right] = [a, b].sort((x, y) => x.id.localeCompare(y.id));
    links.set(pairKey(a.id, b.id), {
      leftId: left.id,
      rightId: right.id,
      rule: VERSION_HEURISTIC_RULE,
      sourceHash: fingerprints(left, right),
      basis,
      evidence,
    });
  };
  const sourceLinks = new Set();
  // Use captured NLM/Europe PMC relationships rather than guessing from names.
  for (const a of works)
    for (const r of context.get(a.id)?.relations || []) {
      const b = byPmid.get(r.pmid);
      if (!b) continue;
      if (
        [
          "erratumfor",
          "erratumin",
          "correctedandrepublishedin",
          "correctedandrepublishedfrom",
          "republishedin",
          "republishedfrom",
          "updatein",
          "updateof",
        ].includes(r.kind)
      ) {
        // One notice correcting multiple primary works must not join those studies.
        if (
          publicationKind(a, context) === "notice" &&
          new Set(
            (context.get(a.id)?.relations || [])
              .filter((x) => x.kind === "erratumfor")
              .map((x) => x.pmid),
          ).size > 1
        )
          continue;
        link(a, b, `Source-reported ${r.kind}`, {
          source: r.source,
          pmid: r.pmid,
          preferredId:
            /^(updatein|republishedin|correctedandrepublishedin)$/.test(r.kind)
              ? b.id
              : /^(updateof|republishedfrom|correctedandrepublishedfrom)$/.test(
                    r.kind,
                  )
                ? a.id
                : null,
          supersededId:
            /^(updatein|republishedin|correctedandrepublishedin)$/.test(r.kind)
              ? a.id
              : /^(updateof|republishedfrom|correctedandrepublishedfrom)$/.test(
                    r.kind,
                  )
                ? b.id
                : null,
        });
        sourceLinks.add(pairKey(a.id, b.id));
      }
    }
  const pairs = new Map(),
    buckets = new Map();
  for (const w of works) {
    const key = normalizeName(w.title);
    if (key.length < 30) continue;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(w);
  }
  for (const rows of buckets.values())
    for (let i = 0; i < rows.length; i++)
      for (let j = i + 1; j < rows.length; j++)
        pairs.set(pairKey(rows[i].id, rows[j].id), [rows[i], rows[j]]);
  for (const r of db
    .prepare(
      "SELECT left_id,right_id FROM duplicate_candidates WHERE status IN ('review','auto_distinct')",
    )
    .all())
    if (byId.has(r.left_id) && byId.has(r.right_id))
      pairs.set(pairKey(r.left_id, r.right_id), [
        byId.get(r.left_id),
        byId.get(r.right_id),
      ]);
  const cache = new Map(
    db
      .prepare(
        "SELECT source_hash,result_json FROM semantic_version_decisions WHERE status='complete'",
      )
      .all()
      .map((r) => [r.source_hash, JSON.parse(r.result_json)]),
  );
  for (const [key, pair] of pairs) {
    const [a, b] = pair.sort((x, y) => x.id.localeCompare(y.id));
    if (rejected(a, b) || sourceLinks.has(key)) continue;
    if (a.family_id && a.family_id === b.family_id && !prior.has(key)) continue;
    const authors = authorEvidence(a, b);
    const separate = distinctTitleEvidence(a, b);
    const kinds = [publicationKind(a, context), publicationKind(b, context)];
    const separateComment =
      kinds.includes("commentary") && kinds.some((k) => k !== "commentary");
    if (separate || separateComment) {
      distinct.set(key, {
        leftId: a.id,
        rightId: b.id,
        sourceHash: fingerprints(a, b),
        basis:
          separate || "Source identifies a commentary, not the original paper",
      });
      continue;
    }
    const sameTitle =
      titleKey(a) === titleKey(b) || compactTitle(a) === compactTitle(b);
    const review = (w) =>
      (context.get(w.id)?.types || []).some((t) => /^review$/i.test(t));
    if (
      sameTitle &&
      a.doi !== b.doi &&
      ((review(a) !== review(b) && authors.authorCoverage < 0.5) ||
        (review(a) &&
          review(b) &&
          (authors.authorCoverage < 0.8 ||
            ((!a.abstract || !b.abstract) &&
              normalizeName(a.journal) !== normalizeName(b.journal) &&
              Math.abs((year(a) || 0) - (year(b) || 0)) >= 1))))
    ) {
      distinct.set(key, {
        leftId: a.id,
        rightId: b.id,
        sourceHash: fingerprints(a, b),
        basis:
          "Source-classified separate review/commentary publications; no demonstrated version lineage",
      });
      continue;
    }
    if (!authors.sufficient) continue;
    if (
      kinds.every((k) => k === "notice") &&
      sameTitle &&
      authors.authorCoverage >= 0.8
    ) {
      const targets = (w) => [
        ...new Set(
          (context.get(w.id)?.relations || [])
            .filter((r) => r.kind === "erratumfor")
            .map((r) => r.pmid),
        ),
      ];
      const left = targets(a),
        right = targets(b);
      if (left.length === 1 && right.length === 1 && left[0] === right[0]) {
        link(
          a,
          b,
          "Separate correction notices for the same source-identified primary paper",
          { primaryPmid: left[0] },
        );
        continue;
      }
    }
    if (
      kinds.includes("notice") ||
      kinds.includes("retracted") ||
      kinds.includes("commentary")
    )
      continue;
    const words = [tokens(a.abstract), tokens(b.abstract)];
    const minimum = Math.min(...words.map((w) => w.length));
    const similarity = dice(wordPairs(a), wordPairs(b));
    const titleSimilarity = dice(
      new Set(tokens(a.title)),
      new Set(tokens(b.title)),
    );
    if (
      sameTitle &&
      authors.authorCoverage >= 0.9 &&
      minimum >= 40 &&
      similarity >= 0.4 &&
      [a, b].every(
        (w) =>
          /^10\.1002\/047114/i.test(w.doi || "") &&
          /^current protocols in /i.test(w.journal),
      ) &&
      Math.abs((year(a) || 0) - (year(b) || 0)) <= 1
    ) {
      link(
        a,
        b,
        "Same named Current Protocols method, author and substantially shared protocol abstract across manuals",
        { ...authors, abstractWordPairDice: similarity },
      );
      continue;
    }
    const cochrane = (w) =>
      normalizeDoi(w.doi).match(/^(10\.1002\/14651858\.cd\d+)\.pub\d+$/)?.[1];
    if (
      sameTitle &&
      authors.authorCoverage >= 0.5 &&
      cochrane(a) &&
      cochrane(a) === cochrane(b)
    ) {
      link(a, b, "Same Cochrane review identifier, different update editions", {
        ...authors,
      });
      continue;
    }
    if (
      sameTitle &&
      authors.authorCoverage >= 0.8 &&
      minimum >= 40 &&
      similarity >= 0.92
    ) {
      link(
        a,
        b,
        "Matching title, strongly corroborating authors and substantially identical abstract",
        { ...authors, abstractWordPairDice: similarity },
      );
      continue;
    }
    if (
      sameTitle &&
      authors.authorCoverage >= 0.9 &&
      JSON.parse(a.authors).length >= 3 &&
      ((kinds.every((k) => k === "preprint") &&
        Math.abs((year(a) || 0) - (year(b) || 0)) <= 2) ||
        (normalizeName(a.journal) === normalizeName(b.journal) &&
          (!a.doi || !b.doi) &&
          Math.abs((year(a) || 0) - (year(b) || 0)) <= 1)) &&
      minimum === 0
    ) {
      link(
        a,
        b,
        "Exact specific title and near-complete author agreement with corroborating version/venue evidence",
        { ...authors, missingAbstract: true },
      );
      continue;
    }
    if (minimum < 60 || titleSimilarity < 0.8) continue;
    // Numerical-title differences route to evidence-based semantics, not a merge veto.
    const hash = studyPairHash(a, b),
      result = cache.get(hash);
    const semantic = acceptedStudyEvidence(result || {}, a, b);
    if (semantic)
      link(a, b, "Two source-verified same-study abstract assessments", {
        ...authors,
        ...semantic,
      });
    else if (result?.assessments?.every((x) => x.verdict === "different_study"))
      distinct.set(key, {
        leftId: a.id,
        rightId: b.id,
        sourceHash: fingerprints(a, b),
        basis:
          "Both source-verified abstract assessments identify different studies",
      });
    else
      semanticCandidates.push({
        preprintId: a.id,
        journalId: b.id,
        sourceHash: hash,
        titleSimilarity,
        evaluated: !!result,
      });
  }
  return {
    rule: VERSION_HEURISTIC_RULE,
    scannedManifestations: works.length,
    links: [...links.values()],
    distinct: [...distinct.values()],
    semanticCandidates,
    noticeIds: works
      .filter((w) => publicationKind(w, context) === "notice")
      .map((w) => w.id),
  };
}
export function refreshAutomaticVersionLinks(db) {
  const plan = buildAutomaticVersionPlan(db);
  db.prepare("UPDATE automatic_family_links SET status='stale'").run();
  const insert =
    db.prepare(`INSERT INTO automatic_family_links(left_id,right_id,source_hash,evidence_json,status)
    VALUES (?,?,?,?,'active') ON CONFLICT(left_id,right_id) DO UPDATE SET source_hash=excluded.source_hash,evidence_json=excluded.evidence_json,status='active'`);
  for (const item of plan.links)
    insert.run(
      item.leftId,
      item.rightId,
      item.sourceHash,
      JSON.stringify(item),
    );
  db.prepare(
    "UPDATE duplicate_candidates SET status='review' WHERE status='auto_distinct'",
  ).run();
  db.prepare("UPDATE automatic_duplicate_decisions SET status='stale'").run();
  for (const item of plan.distinct) {
    db.prepare(
      "UPDATE duplicate_candidates SET status='auto_distinct' WHERE status IN ('review','auto_distinct') AND left_id=? AND right_id=?",
    ).run(item.leftId, item.rightId);
    db.prepare(
      `INSERT INTO automatic_duplicate_decisions(left_id,right_id,source_hash,evidence_json,status) VALUES (?,?,?,?,'active')
      ON CONFLICT(left_id,right_id) DO UPDATE SET source_hash=excluded.source_hash,evidence_json=excluded.evidence_json,status='active'`,
    ).run(item.leftId, item.rightId, item.sourceHash, JSON.stringify(item));
  }
  return plan;
}

// Deterministic, local retrieval. Section labels are inferred from indexed
// headings, not represented as publisher-verified JATS structure.
export const RETRIEVAL_VERSION = "section-query-v2";
const stopWords = new Set(
  "a an and are as at be by can describe described did do does evidence explicitly for from has have how in into is it of on or paper reported supplied that the their these this to was were what when where which with would".split(
    " ",
  ),
);
const terms = (value) => [
  ...new Set(
    (
      String(value)
        .toLowerCase()
        .match(/[\p{L}\p{N}]{3,}/gu) || []
    )
      .filter((word) => !stopWords.has(word))
      .map((word) => word.replace(/s$/, "")),
  ),
];
const sectionRules = [
  ["abstract", /^(?:abstract|objective|objectives|background)$/i],
  ["introduction", /^(?:introduction|background and aims)$/i],
  [
    "methods",
    /^(?:(?:materials|patients|subjects) and methods|methods(?: and materials)?|methodology|experimental procedures|statistical analys[ie]s)$/i,
  ],
  ["results", /^results(?: and discussion)?$/i],
  ["discussion", /^discussion(?: and conclusions?)?$/i],
  [
    "limitations",
    /^(?:(?:study|strengths and) )?limitations?(?: and future directions)?$/i,
  ],
  ["conclusion", /^conclusions?(?: and perspectives)?$/i],
  [
    "backmatter",
    /^(?:references|bibliography|acknowledg(?:e)?ments|funding|ethics statement|consent|conflicts? of interest|competing interests|author contributions|data availability(?: statement)?|supporting information|supplementary materials?|associated data)$/i,
  ],
];

export function annotatePassages(rows) {
  let section = rows[0]?.source === "abstract" ? "abstract" : "body";
  return rows.map((row) => {
    const heading = row.text.trim().replace(/^\d+(?:\.\d+)*[.)]?\s*/, "");
    const match = sectionRules.find(([, pattern]) => pattern.test(heading));
    if (match) section = match[0];
    return {
      ...row,
      section,
      headingOnly:
        !!match ||
        /^\d+(?:\.\d+)*[.]?$/.test(row.text.trim()) ||
        /^(?:figure|table)\s+\d+$/i.test(row.text.trim()),
    };
  });
}

function spreadOrder(rows, limit) {
  if (!rows.length) return [];
  const pool = [...rows],
    ordered = [pool.shift()];
  while (pool.length && ordered.length < limit) {
    // Farthest-first spacing avoids replacing a front-of-paper bias with a
    // last-paragraph bias. Tie-break on source position for reproducibility.
    pool.sort((a, b) => {
      const distance = (r) =>
        Math.min(...ordered.map((p) => Math.abs(p.position - r.position)));
      return distance(b) - distance(a) || a.position - b.position;
    });
    ordered.push(pool.shift());
  }
  return ordered;
}

export function selectPaperPassages(rows, query = "", limit = 18) {
  const count = Math.max(0, Math.min(36, Math.floor(limit)));
  if (!count || !rows.length) return [];
  const fulltext = rows.filter((p) => p.source === "fulltext");
  const annotated = annotatePassages(fulltext.length ? fulltext : rows);
  const queryTerms = terms(query).slice(0, 32);
  const backmatterQuestion =
    /\b(funding|funder|grant|ethics|consent|conflict|competing|reference|bibliography|acknowledg|availability)/i.test(
      query,
    );
  const pool = annotated.filter(
    (p) => !p.headingOnly && (p.section !== "backmatter" || backmatterQuestion),
  );
  // Short table cells and headings should not consume the whole context.
  const prose = pool.filter(
    (p) => p.text.length >= 90 || /[.!?]$/.test(p.text.trim()),
  );
  const candidates = prose.length ? prose : pool;
  const words = new Map(candidates.map((p) => [p.id, new Set(terms(p.text))]));
  const frequencies = new Map(
    queryTerms.map((term) => [
      term,
      candidates.filter((r) => words.get(r.id).has(term)).length,
    ]),
  );
  const methodsQuestion =
    /\b(method|technique|protocol|statistic|analysis|analyses)/i.test(query);
  const limitationsQuestion =
    /\b(limit|weakness|caveat|constraint|challenge)/i.test(query);
  const score = (p) => {
    let value = 0;
    for (const term of queryTerms) {
      if (!words.get(p.id).has(term)) continue;
      const frequency = frequencies.get(term);
      value += 1 + Math.log(1 + candidates.length / (1 + frequency));
    }
    if (methodsQuestion && p.section === "methods") value += 5;
    if (
      limitationsQuestion &&
      /\blimitation|\bcaveat|\bconstraint|\bchallenge/i.test(p.text)
    )
      value += 6;
    if (
      limitationsQuestion &&
      ["discussion", "limitations"].includes(p.section)
    )
      value += 2;
    return value;
  };
  const scores = new Map(candidates.map((p) => [p.id, score(p)]));
  const ranked = [...candidates].sort(
    (a, b) => scores.get(b.id) - scores.get(a.id) || a.position - b.position,
  );
  const selected = new Map();
  const add = (p) => {
    if (selected.size < count) selected.set(p.id, p);
  };
  // Use half the slots for question relevance; reserve the rest for section
  // diversity, including evidence that could qualify or contradict an answer.
  if (queryTerms.length)
    ranked
      .filter((p) => scores.get(p.id) > 0)
      .slice(0, Math.ceil(count / 2))
      .forEach(add);
  const sectionOrder = [
    "abstract",
    "methods",
    "results",
    "discussion",
    "limitations",
    "conclusion",
    "introduction",
    "body",
    "backmatter",
  ];
  const queues = sectionOrder.map((section) => {
    const items = candidates.filter((p) => p.section === section);
    const ordered = spreadOrder(items, count);
    // Explicit limitations are useful counter-evidence even in a summary.
    const limitations = items.filter((p) =>
      /\b(?:limitations?|caveats?)\b/i.test(p.text),
    );
    return [
      ...new Map([...limitations, ...ordered].map((p) => [p.id, p])).values(),
    ];
  });
  while (selected.size < count && queues.some((q) => q.length))
    for (const queue of queues) {
      while (queue.length && selected.has(queue[0].id)) queue.shift();
      if (queue.length) add(queue.shift());
    }
  return [...selected.values()].sort((a, b) => a.position - b.position);
}

export function keywordPassages(db, query, workId, limit = 12) {
  if (workId) {
    const rows = db
      .prepare(
        "SELECT p.* FROM passages p JOIN works w ON w.id=p.work_id WHERE p.work_id=? AND w.review_status!='excluded' ORDER BY p.source,p.position",
      )
      .all(workId);
    return selectPaperPassages(rows, query, limit);
  }
  const tokens = terms(query).slice(0, 16);
  if (!tokens.length) return [];
  // FTS prefix matching accommodates the simple singular normalization above.
  const fts = tokens.map((t) => `"${t}"*`).join(" OR ");
  const hits = db
    .prepare(
      "SELECT p.* FROM passage_search s JOIN passages p ON p.id=s.id JOIN works w ON w.id=p.work_id WHERE passage_search MATCH ? AND w.review_status!='excluded' ORDER BY bm25(passage_search) LIMIT ?",
    )
    .all(fts, limit * 3);
  const annotations = new Map();
  for (const id of new Set(hits.map((p) => p.work_id))) {
    const rows = db
      .prepare(
        "SELECT * FROM passages WHERE work_id=? ORDER BY source,position",
      )
      .all(id);
    for (const source of new Set(rows.map((p) => p.source)))
      for (const p of annotatePassages(rows.filter((r) => r.source === source)))
        annotations.set(p.id, p);
  }
  const backmatterQuestion =
    /\b(funding|funder|grant|ethics|consent|conflict|reference|bibliography|availability)/i.test(
      query,
    );
  return hits
    .map((p) => annotations.get(p.id))
    .filter(
      (p) =>
        !p.headingOnly && (p.section !== "backmatter" || backmatterQuestion),
    )
    .slice(0, limit);
}

export function evidenceCoverage(db, passages) {
  const papers = [...new Set(passages.map((p) => p.work_id))].map((workId) => {
    const selected = passages.filter((p) => p.work_id === workId);
    const sources = new Set(selected.map((p) => p.source));
    const available = db
      .prepare(
        "SELECT * FROM passages WHERE work_id=? ORDER BY source,position",
      )
      .all(workId)
      .filter((p) => sources.has(p.source));
    const sections = [...new Set(selected.map((p) => p.section))];
    const allSections = [
      ...new Set(
        [...sources].flatMap((source) =>
          annotatePassages(available.filter((p) => p.source === source))
            .filter((p) => !p.headingOnly && p.section !== "backmatter")
            .map((p) => p.section),
        ),
      ),
    ];
    return {
      workId,
      selectedPassages: selected.length,
      availablePassages: available.length,
      selectedCharacters: selected.reduce((n, p) => n + p.text.length, 0),
      availableCharacters: available.reduce((n, p) => n + p.text.length, 0),
      sections,
      omittedSections: allSections.filter(
        (section) => !sections.includes(section),
      ),
    };
  });
  return {
    excerptsOnly: true,
    selectionMethod: RETRIEVAL_VERSION,
    sectionBasis:
      "Inferred from indexed headings; not verified publisher structure",
    papers,
  };
}

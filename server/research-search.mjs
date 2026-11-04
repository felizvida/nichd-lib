import { abstractIndexModel, validateEmbedding } from "./semantic-index.mjs";
import { normalizeOrcid } from "./metadata-utils.mjs";
import { inclusionEnabled } from "./library-policy.mjs";
import { authorGroupWorkIds } from "./research-metadata.mjs";
import { keywordClause } from "./keyword-search.mjs";

export const RESEARCH_SEARCH_VERSION = "research-hybrid-v1";
const topicLimit = 100;
const registered = new WeakSet();
const embeddingCaches = new WeakMap();
const nameCaches = new WeakMap();
const catalogueCaches = new WeakMap();
const normalizedNames = new Map();
const stopWords = new Set(
  "a an and are as at be by for from how in into is it of on or that the their these this to was were what which with paper papers article articles publication publications research study studies find show me all about concerning regarding authored written published work works please".split(
    " ",
  ),
);
const error = (message) => Object.assign(new Error(message), { status: 400 });
const tokens = (value) =>
  [...String(value).matchAll(/[\p{L}\p{N}]+/gu)].map((m) => ({
    text: m[0].normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase(),
    start: m.index,
    end: m.index + m[0].length,
  }));
export const searchName = (value) => {
  const raw = String(value || "");
  if (normalizedNames.has(raw)) return normalizedNames.get(raw);
  const normalized = tokens(raw)
    .map((t) => t.text)
    .join(" ");
  // Only this pure string conversion is memoized; source eligibility and
  // identity evidence are always evaluated from the current database.
  if (normalizedNames.size >= 100000)
    normalizedNames.delete(normalizedNames.keys().next().value);
  normalizedNames.set(raw, normalized);
  return normalized;
};

function register(db) {
  if (registered.has(db)) return;
  db.function("research_name", { deterministic: true }, searchName);
  registered.add(db);
}

function visibleWhere(db) {
  return `w.review_status!='excluded'
    AND NOT EXISTS(SELECT 1 FROM paper_families f WHERE f.work_id=w.id AND f.canonical_work_id!=w.id)
    ${inclusionEnabled(db) ? "AND EXISTS(SELECT 1 FROM library_scope s WHERE s.work_id=w.id AND s.verified_author_count>0 AND s.policy_excluded=0)" : ""}`;
}

// Read publication names only. Private directory aliases, employment and lab
// records are deliberately not a name-search catalogue.
export function publicationNames(db) {
  const revision = `${db.prepare("PRAGMA data_version").get().data_version}:${db.prepare("SELECT total_changes() n").get().n}`;
  const previous = nameCaches.get(db);
  if (previous?.revision === revision) return previous.names;
  const names = Object.freeze(
    db
      .prepare(
        `SELECT DISTINCT json_extract(a.value,'$.name') name
    FROM works v LEFT JOIN paper_families f ON f.work_id=v.id
    JOIN works w ON w.id=coalesce(f.canonical_work_id,v.id)
    JOIN json_each(v.authors) a
    WHERE ${visibleWhere(db)} AND v.review_status!='excluded'
      AND json_extract(a.value,'$.name') IS NOT NULL`,
      )
      .all()
      .map((r) => r.name),
  );
  nameCaches.set(db, { revision, names });
  return names;
}

function authorCatalogue(names) {
  if (Object.isFrozen(names) && catalogueCaches.has(names))
    return catalogueCaches.get(names);
  const catalogue = new Map();
  for (const name of names) {
    const key = searchName(name);
    const parts = key.split(" ");
    if (!key || parts.length > 8) continue;
    const aliases = [key];
    // A comma explicitly marks surname-first names. Two-part names also
    // support the familiar surname, given-name query without fuzzy matching.
    if (parts.length === 2) aliases.push(`${parts[1]} ${parts[0]}`);
    else if (name.includes(",")) {
      const [last, first] = name.split(",", 2);
      aliases.push(searchName(`${first} ${last}`));
    }
    // Omitting middle initials is a publication-name search, not an identity
    // link. Keep the full given name and surname literal; never expand a first
    // initial, drop a written-out name, or relax an explicitly supplied initial.
    const ordered = name.includes(",")
      ? searchName(name.split(",", 2).reverse().join(" ")).split(" ")
      : parts;
    if (
      ordered.length > 2 &&
      ordered[0].length > 1 &&
      ordered.at(-1).length > 1 &&
      ordered.slice(1, -1).every((part) => /^\p{L}$/u.test(part))
    ) {
      aliases.push(`${ordered[0]} ${ordered.at(-1)}`);
      aliases.push(`${ordered.at(-1)} ${ordered[0]}`);
    }
    for (const alias of aliases) {
      const group = catalogue.get(alias) || [];
      if (!group.some((n) => n.key === key)) group.push({ name, key });
      catalogue.set(alias, group);
    }
  }
  if (Object.isFrozen(names)) catalogueCaches.set(names, catalogue);
  return catalogue;
}

export function interpretResearchQuery(
  query,
  names = [],
  { allowBoolean = false } = {},
) {
  let rest = query.trim();
  const plan = {
    query: rest,
    authors: [],
    topic: "",
    yearFrom: null,
    yearTo: null,
    identifiers: [],
    warnings: [],
    clarification: null,
  };
  const catalogue = authorCatalogue(names);
  const addAuthor = (name) => {
    const key = searchName(name);
    if (!key) throw error("Enter an author name after author: or by.");
    const matches = catalogue.get(key) || [{ name: name.trim(), key }];
    const keys = matches.map((m) => m.key);
    if (!plan.authors.some((a) => a.keys.join() === keys.join()))
      plan.authors.push({
        name: matches.find((m) => m.key === key)?.name || name.trim(),
        keys,
      });
  };
  const setYears = (from, to) => {
    if (from !== null) plan.yearFrom = Math.max(plan.yearFrom ?? from, from);
    if (to !== null) plan.yearTo = Math.min(plan.yearTo ?? to, to);
  };
  rest = rest.replace(
    /\bauthor:\s*(?:"([^"]+)"|'([^']+)'|([^;]+?)(?=\s+(?:on|about|year:|published|since|after|before|between)\b|;|$))/gi,
    (_, a, b, c) => {
      addAuthor(a || b || c);
      return " ";
    },
  );
  // Explicit author requests must never dissolve into a topical query when
  // the requested name is absent from this particular collection.
  rest = rest.replace(
    /\b(?:papers?|articles?|publications?|research|work|works|authored|written)\s+by\s+(.+?)(?=\s+(?:on|about|in|concerning|regarding|published|since|after|before|between|from|report|reporting|investigate|investigating|examine|examining|that|which)\b|$)/gi,
    (_, value) => {
      for (const name of value
        .replace(/[?.]+$/, "")
        .split(allowBoolean ? /\s+(?:and|or)\s+/i : /\s+and\s+/i))
        addAuthor(name);
      return " ";
    },
  );

  const qTokens = tokens(rest),
    hits = [];
  for (let i = 0; i < qTokens.length; i++) {
    for (let size = Math.min(8, qTokens.length - i); size >= 2; size--) {
      const key = qTokens
        .slice(i, i + size)
        .map((t) => t.text)
        .join(" ");
      const match = catalogue.get(key);
      if (!match) continue;
      hits.push({
        start: qTokens[i].start,
        end: qTokens[i + size - 1].end,
        name: rest.slice(qTokens[i].start, qTokens[i + size - 1].end),
      });
      i += size - 1;
      break;
    }
  }
  for (const hit of hits) addAuthor(hit.name);
  for (const hit of hits.reverse()) {
    rest =
      rest.slice(0, hit.start) +
      " " +
      rest.slice(hit.end).replace(/^[’']s\b/i, "");
  }
  if (plan.authors.length > 5)
    throw error("Search for at most five authors together.");
  if (!allowBoolean && /\bor\b/i.test(rest) && plan.authors.length > 1)
    throw error(
      "For multiple authors, use 'and' to find papers they coauthored, or search each name separately.",
    );

  rest = rest.replace(
    /(?:https?:\/\/(?:dx\.)?doi\.org\/|\bdoi:\s*)?(10\.\d{4,9}\/[^\s]+)(?=\s|$)/gi,
    (_, value) => {
      plan.identifiers.push({
        kind: "doi",
        value: value.replace(/[.,;]$/, "").toLowerCase(),
      });
      return " ";
    },
  );
  rest = rest.replace(
    /(?:https?:\/\/pubmed\.ncbi\.nlm\.nih\.gov\/|\bpmid:\s*)(\d+)\/?/gi,
    (_, value) => {
      plan.identifiers.push({ kind: "pmid", value });
      return " ";
    },
  );
  if (/^\d{5,9}$/.test(rest.trim())) {
    plan.identifiers.push({ kind: "pmid", value: rest.trim() });
    rest = "";
  }
  rest = rest.replace(
    /(?:https?:\/\/(?:www\.)?orcid\.org\/|\borcid:\s*)?(\d{4}-\d{4}-\d{4}-\d{3}[\dX])/gi,
    (_, value) => {
      const id = normalizeOrcid(value);
      if (!id) throw error("The ORCID identifier has an invalid check digit.");
      plan.identifiers.push({ kind: "orcid", value: id });
      return " ";
    },
  );
  rest = rest.replace(
    /\byear:\s*((?:18|19|20)\d{2})(?:\s*[-–]\s*((?:18|19|20)\d{2}))?/gi,
    (_, a, b) => {
      setYears(Number(a), Number(b || a));
      return " ";
    },
  );
  rest = rest.replace(
    /\b(?:published\s+)?(?:between|from)\s+((?:18|19|20)\d{2})\s+(?:and|to|through)\s+((?:18|19|20)\d{2})\b/gi,
    (_, a, b) => {
      setYears(Number(a), Number(b));
      return " ";
    },
  );
  rest = rest.replace(
    /\b(?:published\s+)?(since|after|before|through|until|in|during)\s+((?:18|19|20)\d{2})\b/gi,
    (whole, op, year, offset, text) => {
      // Do not reinterpret a study's recruitment/birth/data years as a
      // publication constraint. The interpretation remains visible in the UI.
      if (
        /\b(?:born|births?|diagnosed|enrolled|recruited|collected|data|cohort)\s*$/i.test(
          text.slice(0, offset),
        )
      )
        return whole;
      const y = Number(year),
        kind = op.toLowerCase();
      if (kind === "since") setYears(y, null);
      else if (kind === "after") setYears(y + 1, null);
      else if (kind === "before") setYears(null, y - 1);
      else if (["through", "until"].includes(kind)) setYears(null, y);
      else setYears(y, y);
      return " ";
    },
  );
  if (
    plan.yearFrom !== null &&
    plan.yearTo !== null &&
    plan.yearFrom > plan.yearTo
  )
    throw error(
      "The publication-year limits conflict. Enter an increasing year range.",
    );
  if (/\b(?:around|approximately|circa)\s+(?:18|19|20)\d{2}\b/i.test(rest))
    throw error(
      "Enter a precise publication-year range, for example year:2005-2009.",
    );

  const significant = tokens(rest).filter((t) => !stopWords.has(t.text));
  if (
    !plan.authors.length &&
    !plan.identifiers.length &&
    significant.length === 1
  ) {
    const surname = significant[0].text;
    const choices = [
      ...new Set(
        names.filter((n) => {
          const parts = searchName(n).split(" ");
          return (
            parts.length > 1 &&
            (parts.at(-1) === surname ||
              (n.includes(",") && parts[0] === surname))
          );
        }),
      ),
    ].sort();
    if (choices.length)
      plan.clarification = {
        message: `Use a full author name for “${rest.trim()}”, or add research-topic words.`,
        choices: choices.slice(0, 12),
        more: Math.max(0, choices.length - 12),
      };
  }
  // Keep scientific wording (including negation, gene symbols and numbers)
  // intact; remove only leading/trailing search instructions and separators.
  rest = rest.replace(
    /^\s*(?:please\s+)?(?:find|show|give|list)(?:\s+me)?\s+/i,
    "",
  );
  rest = rest.replace(
    /^\s*(?:(?:all|the|latest)\s+)?(?:papers?|articles?|publications?|research|studies|work|works)\b\s*/i,
    "",
  );
  rest = rest
    .replace(/^[\s,;:'’]+|[\s,;?.]+$/g, "")
    .replace(/^(?:(?:and|on|about|concerning|regarding)\s+)+/i, "")
    .replace(/\s+(?:and|on|about|published)\s*$/i, "")
    .trim();
  plan.topic = tokens(rest).some((t) => !stopWords.has(t.text)) ? rest : "";
  if (plan.authors.length)
    plan.warnings.push(
      "Author matches use printed publication names; identical names do not establish the same person.",
    );
  if (
    plan.authors.some((author) =>
      author.keys.some(
        (key) =>
          key.split(" ").length > searchName(author.name).split(" ").length,
      ),
    )
  )
    plan.warnings.push(
      "Names entered without middle initials also match printed middle-initial variants. Include the initials to narrow the search.",
    );
  if (
    /\b(?:recent|latest)\b/i.test(query) &&
    plan.yearFrom === null &&
    plan.yearTo === null
  )
    plan.warnings.push(
      "No publication-year range was specified for ‘recent’ or ‘latest’.",
    );
  return plan;
}

function candidateQuery(db, plan, filters) {
  const where = [visibleWhere(db)],
    params = [];
  const groupIds = authorGroupWorkIds(db, plan);
  if (groupIds !== null) {
    where.push("w.id IN(SELECT value FROM json_each(?))");
    params.push(JSON.stringify(groupIds));
  }
  const matchingFamilies = (
    condition,
  ) => `w.id IN(SELECT coalesce(f.canonical_work_id,v.id)
    FROM works v LEFT JOIN paper_families f ON f.work_id=v.id
    WHERE v.review_status!='excluded' AND (${condition}))`;
  const orcids = plan.identifiers.filter((id) => id.kind === "orcid");
  if (orcids.length && plan.authors.length > 1)
    throw error(
      "Use one author name with an ORCID to disambiguate that author, or search the coauthor names without an ORCID.",
    );
  if (plan.authors.length) {
    const conditions = plan.authors.map((author) => {
      params.push(JSON.stringify(author.keys));
      const constraints = [
        "research_name(json_extract(a.value,'$.name')) IN (SELECT value FROM json_each(?))",
      ];
      for (const id of orcids) {
        constraints.push(
          "upper(replace(replace(json_extract(a.value,'$.orcid'),'https://orcid.org/',''),'http://orcid.org/',''))=?",
        );
        params.push(id.value);
      }
      return `EXISTS(SELECT 1 FROM json_each(v.authors) a WHERE ${constraints.join(" AND ")})`;
    });
    // All requested coauthors must occur together on the same source version.
    where.push(
      matchingFamilies(
        conditions.join(plan.authorMode === "any" ? " OR " : " AND "),
      ),
    );
  }
  for (const author of plan.excludedAuthors || []) {
    where.push(
      `NOT (${matchingFamilies("EXISTS(SELECT 1 FROM json_each(v.authors) a WHERE research_name(json_extract(a.value,'$.name')) IN (SELECT value FROM json_each(?)))")})`,
    );
    params.push(JSON.stringify(author.keys));
  }
  if (plan.literal) {
    // Same indexed phrase clause as the Library keyword filter.
    const keyword = keywordClause(db, plan.literal);
    where.push(keyword.sql);
    params.push(...keyword.params);
  }
  for (const id of plan.identifiers) {
    if (id.kind === "orcid") {
      if (plan.authors.length) continue;
      where.push(
        matchingFamilies(`EXISTS(SELECT 1 FROM json_each(v.authors) a
        WHERE upper(replace(replace(json_extract(a.value,'$.orcid'),'https://orcid.org/',''),'http://orcid.org/',''))=?)`),
      );
      params.push(id.value);
    } else {
      where.push(
        matchingFamilies(`lower(v.${id.kind})=?
        OR v.id IN(SELECT i.work_id FROM identifiers i WHERE i.kind=? AND lower(i.value)=?)`),
      );
      params.push(id.value, id.kind, id.value);
    }
  }
  if (plan.yearFrom !== null) {
    where.push("w.year>=?");
    params.push(plan.yearFrom);
  }
  if (plan.yearTo !== null) {
    where.push("w.year<=?");
    params.push(plan.yearTo);
  }
  if (filters.year) {
    where.push("w.year=?");
    params.push(Number(filters.year));
  }
  if (filters.review === "included") where.push("w.review_status='included'");
  if (filters.access === "open") where.push("w.oa=1");
  if (filters.access === "local")
    where.push(
      matchingFamilies("EXISTS(SELECT 1 FROM files x WHERE x.work_id=v.id)"),
    );
  if (filters.topic) {
    where.push(`(${matchingFamilies("EXISTS(SELECT 1 FROM paper_terms t WHERE t.work_id=v.id AND t.label=?)")}
      OR EXISTS(SELECT 1 FROM json_each(w.topics) WHERE value=?))`);
    params.push(filters.topic, filters.topic);
  }
  if (filters.ids) {
    where.push(matchingFamilies("v.id IN(SELECT value FROM json_each(?))"));
    params.push(JSON.stringify(filters.ids));
  }
  if (filters.author) {
    where.push(
      matchingFamilies(
        "EXISTS(SELECT 1 FROM authorships a WHERE a.work_id=v.id AND a.author_id=?)",
      ),
    );
    params.push(filters.author);
  }
  return { where: where.join(" AND "), params };
}

export function researchCandidates(db, plan, filters = {}) {
  register(db);
  const scope = candidateQuery(db, plan, filters);
  return db
    .prepare(
      `SELECT w.id,w.title,w.published FROM works w WHERE ${scope.where} ORDER BY w.published DESC,w.title,w.id`,
    )
    .all(...scope.params);
}

async function cachedEmbedding(db, topic, embed) {
  let cache = embeddingCaches.get(db);
  if (!cache) {
    cache = new Map();
    embeddingCaches.set(db, cache);
  }
  const key = `${abstractIndexModel()}:${topic}`;
  const existing = cache.get(key);
  if (existing && existing.expires > Date.now()) return existing.promise;
  const entry = {
    expires: Date.now() + 30 * 60_000,
    promise: Promise.resolve().then(() => embed(db, topic)),
  };
  cache.delete(key);
  cache.set(key, entry);
  if (cache.size > 32) cache.delete(cache.keys().next().value);
  try {
    return await entry.promise;
  } catch (e) {
    if (cache.get(key) === entry) cache.delete(key);
    throw e;
  }
}

export async function researchSearch(
  db,
  { query, filters = {}, offset = 0, limit = 30 },
  { embed, canUseAI = true, plan: preparedPlan } = {},
) {
  register(db);
  const plan = preparedPlan
    ? structuredClone(preparedPlan)
    : interpretResearchQuery(query, publicationNames(db));
  const base = {
    version: RESEARCH_SEARCH_VERSION,
    plan,
    offset,
    limit,
    total: 0,
    candidateCount: 0,
    indexedCount: 0,
    unindexedCount: 0,
    capped: false,
    items: [],
    mode: plan.topic ? "hybrid" : "metadata",
  };
  if (plan.clarification) return base;
  let candidates = researchCandidates(db, plan, filters);
  const joint = () =>
    new Set(
      plan.preferJoint && plan.authors.length > 1
        ? researchCandidates(db, { ...plan, authorMode: "all" }, filters).map(
            (r) => r.id,
          )
        : [],
    );
  base.candidateCount = candidates.length;
  if (!candidates.length) return base;
  if (!plan.topic) {
    const preferred = joint();
    if (preferred.size)
      candidates.sort(
        (a, b) => Number(preferred.has(b.id)) - Number(preferred.has(a.id)),
      );
    base.total = candidates.length;
    base.items = candidates
      .slice(offset, offset + limit)
      .map((w) => ({ workId: w.id }));
    return base;
  }
  if (!canUseAI)
    throw Object.assign(
      new Error(
        "Topic search requires AI access. Author, date and identifier searches remain available.",
      ),
      { status: 403 },
    );
  if (!embed)
    throw new Error("A semantic query embedding provider is required.");
  const ids = JSON.stringify(candidates.map((w) => w.id));
  const documents = db
    .prepare(
      `SELECT d.id,d.work_id FROM semantic_documents d
    WHERE d.work_id IN(SELECT value FROM json_each(?)) AND d.model=? AND d.dimensions=3072 AND d.schema_version='abstract-v1'`,
    )
    .all(ids, abstractIndexModel());
  base.indexedCount = documents.length;
  base.unindexedCount = candidates.length - documents.length;
  if (!documents.length)
    throw Object.assign(
      new Error(
        "These papers have no compatible title-and-abstract index. Remove the topic to browse the metadata matches.",
      ),
      { status: 503 },
    );
  const vector = validateEmbedding(
    await cachedEmbedding(db, plan.topic, embed),
  );
  // The candidate restriction applies before distance ranking. A global
  // nearest-neighbour cutoff would lose small author/year subsets.
  // vec0's native scan avoids thousands of individual large-BLOB reads.
  // Its k limit is 4096: partition the eligible IDs, request every member
  // of each partition, then merge exact distances. No global cutoff is used.
  const byId = new Map(documents.map((d) => [d.id, d.work_id]));
  const nearest = db.prepare(`SELECT rowid,distance FROM semantic_vectors_v1
    WHERE embedding MATCH ? AND rowid IN(SELECT value FROM json_each(?)) AND k=?
    ORDER BY distance`);
  const semantic = [];
  for (let start = 0; start < documents.length; start += 2048) {
    const batch = documents.slice(start, start + 2048).map((d) => d.id);
    for (const row of nearest.all(vector, JSON.stringify(batch), batch.length))
      semantic.push({ work_id: byId.get(row.rowid), distance: row.distance });
  }
  semantic.sort(
    (a, b) => a.distance - b.distance || a.work_id.localeCompare(b.work_id),
  );
  const words = [
    ...new Set(
      tokens(plan.lexicalTopic || plan.topic)
        .map((t) => t.text)
        .filter((t) => !stopWords.has(t)),
    ),
  ].slice(0, 40);
  const lexical = words.length
    ? db
        .prepare(
          `SELECT p.work_id FROM passage_search s
    JOIN passages p ON p.id=s.id WHERE passage_search MATCH ? AND p.source='abstract'
      AND p.work_id IN(SELECT value FROM json_each(?))
    ORDER BY bm25(passage_search),p.work_id LIMIT 1000`,
        )
        .all(words.map((w) => `"${w}"`).join(" OR "), ids)
    : [];
  const ranked = new Map();
  const fuse = (list, kind) => {
    const seen = new Set();
    for (const row of list) {
      if (seen.has(row.work_id)) continue;
      seen.add(row.work_id);
      const item = ranked.get(row.work_id) || {
        workId: row.work_id,
        score: 0,
        semantic: false,
        keyword: false,
      };
      item.score += 1 / (60 + seen.size);
      item[kind] = true;
      ranked.set(row.work_id, item);
    }
  };
  fuse(semantic, "semantic");
  fuse(lexical, "keyword");
  // Recheck after the asynchronous provider request: a curator may have
  // excluded a paper or changed its metadata while the query was in flight.
  candidates = researchCandidates(db, plan, filters);
  base.candidateCount = candidates.length;
  const current = new Set(candidates.map((w) => w.id));
  const results = [...ranked.values()]
    .filter((r) => current.has(r.workId))
    .sort((a, b) => b.score - a.score || a.workId.localeCompare(b.workId));
  const preferred = joint();
  if (plan.sortNewest) {
    const order = new Map(candidates.map((paper, index) => [paper.id, index]));
    results.sort((a, b) => order.get(a.workId) - order.get(b.workId));
  }
  if (preferred.size)
    results.sort(
      (a, b) =>
        Number(preferred.has(b.workId)) - Number(preferred.has(a.workId)),
    );
  base.capped = results.length > topicLimit;
  base.total = Math.min(results.length, topicLimit);
  base.items = results.slice(0, topicLimit).slice(offset, offset + limit);
  base.plan.warnings.push(
    "Topic results rank titles and abstracts; relevance is not a verified finding or a complete literature review.",
  );
  if (base.unindexedCount)
    base.plan.warnings.push(
      `${base.unindexedCount} metadata matches lack a compatible abstract index; keyword matches can still appear.`,
    );
  return base;
}

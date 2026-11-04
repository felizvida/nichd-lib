import { createHash, randomBytes } from "node:crypto";
import { getSetting } from "./db.mjs";
import {
  publicationNames,
  researchSearch,
  researchCandidates,
  searchName,
} from "./research-search.mjs";
import {
  buildResearchPlan,
  plannedSearchSchema,
  validateInterpretation,
  PLAN_VERSION,
} from "./research-plan.mjs";
import {
  interpretResearchPlan,
  INTERPRETATION_VERSION,
} from "./research-interpretation.mjs";
import { authorGroupExplanation } from "./research-metadata.mjs";
import { assertMetadataReady } from "./metadata-state.mjs";

const registries = new WeakMap(),
  catalogueHashes = new WeakMap();
const hash = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const ttl = 30 * 60_000,
  maxEntries = 128;
const noPublicationNames = Object.freeze([]);
function needsPublicationNames(plan) {
  if (plan.literal || plan.clarification?.kind === "author-group") return false;
  return !!(
    plan.authors.length ||
    plan.excludedAuthors.length ||
    plan.topic ||
    plan.routingReasons.length
  );
}
function registry(db, now) {
  let store = registries.get(db);
  if (!store) {
    store = { plans: new Map(), interpretations: new Map() };
    registries.set(db, store);
  }
  for (const cache of [store.plans, store.interpretations])
    for (const [key, entry] of cache)
      if (entry.expires <= now) cache.delete(key);
  return store;
}
function catalogueRevision(names) {
  if (!catalogueHashes.has(names)) catalogueHashes.set(names, hash(names));
  return catalogueHashes.get(names);
}
function trim(cache) {
  while (cache.size > maxEntries) cache.delete(cache.keys().next().value);
}

export function resolveResearchPlan(
  db,
  ref,
  { accessScope = "reader", now = Date.now() } = {},
) {
  const entry = registry(db, now).plans.get(ref);
  if (!entry || entry.accessScope !== accessScope)
    throw Object.assign(
      new Error("This search has expired. Run it again to refresh its scope."),
      { status: 409 },
    );
  if (
    entry.catalogueRevision !== null &&
    catalogueRevision(publicationNames(db)) !== entry.catalogueRevision
  )
    throw Object.assign(
      new Error(
        "Publication names changed since this search. Run the search again.",
      ),
      { status: 409 },
    );
  return structuredClone(entry);
}

function empty(plan, input, status, message) {
  return {
    version: PLAN_VERSION,
    status,
    message,
    mode: plan.literal ? "literal" : plan.topic ? "hybrid" : "metadata",
    plan,
    total: 0,
    candidateCount: 0,
    indexedCount: 0,
    unindexedCount: 0,
    capped: false,
    offset: input.offset,
    limit: input.limit,
    items: [],
    diagnostics: [],
  };
}

async function assisted(db, plan, names, options, store, now) {
  const {
    interpret = interpretResearchPlan,
    canUseAI = true,
    interpretationEnabled = process.env.RESEARCH_INTERPRETATION_ENABLED ===
      "true",
  } = options;
  if (!canUseAI || !interpretationEnabled)
    throw Object.assign(
      new Error(
        "This wording needs assisted interpretation, which is unavailable. Edit the topic in Search details or try again later.",
      ),
      { status: 503 },
    );
  const key = hash({
    version: INTERPRETATION_VERSION,
    model: process.env.OPENAI_MODEL,
    query: plan.query,
    authors: plan.authors,
    exclusions: plan.excludedAuthors,
    relation: plan.authorMode,
    years: [plan.yearFrom, plan.yearTo],
    identifiers: plan.identifiers,
    topic: plan.topic,
    authorGroups: plan.authorGroups,
    excludedAuthorGroups: plan.excludedAuthorGroups,
    authorGroupMode: plan.authorGroupMode,
    authorDirectoryStatus: plan.authorDirectoryStatus,
    context: plan.contextQuery,
    catalogue: catalogueRevision(names),
  });
  let cached = store.interpretations.get(key);
  if (!cached) {
    cached = {
      expires: now + ttl,
      promise: Promise.resolve().then(async () => {
        const raw = await interpret(db, {
          query: plan.query,
          plan,
        });
        return validateInterpretation(raw, plan, names);
      }),
    };
    store.interpretations.set(key, cached);
    trim(store.interpretations);
  }
  try {
    const interpreted = structuredClone(await cached.promise);
    // Scope is current even when the language interpretation is reused.
    return { ...interpreted, filters: plan.filters, edits: plan.edits };
  } catch (error) {
    if (store.interpretations.get(key) === cached)
      store.interpretations.delete(key);
    throw error;
  }
}

function diagnostics(db, plan) {
  const results = [],
    count = (p, filters = plan.filters) =>
      researchCandidates(db, { ...p, topic: "" }, filters).length;
  if (plan.authors.length > 1 && plan.authorMode === "all") {
    results.push({
      label: "Either author",
      count: count({ ...plan, authorMode: "any" }),
      edits: { authorMode: "any" },
    });
    for (const author of plan.authors)
      results.push({
        label: author.name,
        count: count({ ...plan, authors: [author] }),
        edits: { authors: [author.name] },
      });
  }
  if (plan.yearFrom !== null || plan.yearTo !== null || plan.filters.year) {
    const filters = { ...plan.filters };
    delete filters.year;
    results.push({
      label: "All publication years",
      count: count({ ...plan, yearFrom: null, yearTo: null }, filters),
      edits: { yearFrom: null, yearTo: null },
      clearYear: true,
    });
  }
  if (plan.filters.access) {
    const filters = { ...plan.filters };
    delete filters.access;
    results.push({
      label: "All access types",
      count: count(plan, filters),
      clearAccess: true,
    });
  }
  return results;
}

function matchExplanation(db, id, plan) {
  const groupMatch = authorGroupExplanation(db, id, plan);
  if (groupMatch) return groupMatch;
  const versions = db
    .prepare(
      `SELECT v.id,v.title,v.abstract,v.authors FROM works v
    LEFT JOIN paper_families f ON f.work_id=v.id
    WHERE coalesce(f.canonical_work_id,v.id)=? AND v.review_status!='excluded'
    ORDER BY CASE WHEN v.id=? THEN 0 ELSE 1 END,v.id`,
    )
    .all(id, id);
  const terms = [
    ...new Set(
      (plan.lexicalTopic || plan.topic || plan.literal || "")
        .toLowerCase()
        .match(/[\p{L}\p{N}]{4,}/gu) || [],
    ),
  ].slice(0, 30);
  let best;
  for (const version of versions) {
    const printed = JSON.parse(version.authors || "[]");
    const matched = plan.authors.filter((a) =>
      printed.some((p) => a.keys.includes(searchName(p.name))),
    );
    if (matched.length && (!best || matched.length > best.score))
      best = {
        text: `Author match: ${matched.map((a) => a.name).join(" · ")}`,
        source: "authors",
        sourceWorkId: version.id,
        score: matched.length,
      };
    for (const source of ["title", "abstract"]) {
      const text = version[source] || "",
        lower = text.toLowerCase();
      const hits = terms.filter((t) => lower.includes(t));
      if (!hits.length || (best && hits.length <= best.score)) continue;
      const first = lower.indexOf(hits[0]),
        boundary = text.lastIndexOf(". ", first);
      const start = boundary < 0 ? 0 : boundary + 2;
      const end = Math.min(text.length, start + 320);
      best = {
        text: text.slice(start, end),
        source,
        sourceWorkId: version.id,
        start,
        end,
        sourceHash: createHash("sha256").update(text).digest("hex"),
        score: hits.length,
      };
    }
  }
  if (!best)
    return plan.identifiers.length
      ? {
          text: "Matched the requested source identifier",
          source: "identifier",
        }
      : null;
  const { score: _score, ...reason } = best;
  return reason;
}

export async function searchWithPlan(db, request, options = {}) {
  const input = plannedSearchSchema.parse(request),
    now = options.now ?? Date.now();
  const accessScope = options.accessScope || "reader",
    store = registry(db, now);
  let names = noPublicationNames,
    revision = null;
  let plan, ref, prior;
  if (input.planRef) {
    prior = resolveResearchPlan(db, input.planRef, { accessScope, now });
    if (
      hash({
        query: input.query,
        filters: input.filters,
        edits: input.edits,
        mode: input.mode,
      }) !== prior.requestHash
    )
      throw Object.assign(
        new Error("The search scope changed. Submit the revised search."),
        { status: 409 },
      );
    plan = prior.plan;
    revision = prior.catalogueRevision;
    ref = input.planRef;
  } else {
    if (input.previousPlanRef)
      prior = resolveResearchPlan(db, input.previousPlanRef, {
        accessScope,
        now,
      });
    const provisional = buildResearchPlan(input.query, noPublicationNames, {
      ...input,
      previous: prior?.plan,
    });
    if (needsPublicationNames(provisional)) {
      names = publicationNames(db);
      revision = catalogueRevision(names);
      plan = buildResearchPlan(input.query, names, {
        ...input,
        previous: prior?.plan,
      });
    } else plan = provisional;
    if (
      !plan.clarification &&
      (plan.authorGroups?.length ||
        plan.excludedAuthorGroups?.length ||
        plan.authorDirectoryStatus)
    ) {
      try {
        assertMetadataReady(db);
      } catch (error) {
        return {
          ...empty(plan, input, "unavailable", error.message),
          reason: "metadata_updating",
        };
      }
    }
    if (plan.routingReasons.length && !plan.clarification) {
      try {
        plan = await assisted(db, plan, names, options, store, now);
      } catch (error) {
        return empty(
          plan,
          input,
          "unavailable",
          error.status === 503
            ? error.message
            : "The interpretation could not preserve all search conditions. Review the topic in Search details before searching again.",
        );
      }
      if (revision !== catalogueRevision(publicationNames(db)))
        return empty(
          plan,
          input,
          "unavailable",
          "Publication metadata changed during interpretation. Submit the search again.",
        );
    }
    ref = randomBytes(24).toString("hex");
    store.plans.set(ref, {
      plan,
      requestHash: hash({
        query: input.query,
        filters: input.filters,
        edits: input.edits,
        mode: input.mode,
      }),
      request: input,
      catalogueRevision: revision,
      accessScope,
      expires: now + ttl,
      createdAt: new Date(now).toISOString(),
    });
    trim(store.plans);
  }
  if (plan.clarification)
    return {
      ...empty(plan, input, "clarification", plan.clarification.message),
      planRef: ref,
    };
  let result;
  try {
    result = await researchSearch(
      db,
      {
        query: plan.query,
        filters: plan.filters,
        offset: input.offset,
        limit: options.internalLimit || input.limit,
      },
      { embed: options.embed, canUseAI: options.canUseAI, plan },
    );
  } catch (error) {
    if (error.status === 403 || error.status === 503)
      return {
        ...empty(plan, input, "unavailable", error.message),
        ...(error.code === "METADATA_UPDATING"
          ? { reason: "metadata_updating" }
          : {}),
        planRef: ref,
      };
    throw error;
  }
  plan.warnings = [...new Set(result.plan.warnings)];
  const items = result.items.map((item) => ({
    ...item,
    matchReason: matchExplanation(db, item.workId, plan),
  }));
  const sourceRevision = {
    publicationNames: revision,
    candidates: result.candidateCount,
    indexed: result.indexedCount,
    inclusion: getSetting(db, "library_inclusion_policy"),
    pageSources: hash(
      db
        .prepare(
          `SELECT v.id,v.title,v.abstract,v.authors,v.published,v.doi,v.pmid FROM works v
      LEFT JOIN paper_families f ON f.work_id=v.id
      WHERE coalesce(f.canonical_work_id,v.id) IN(SELECT value FROM json_each(?)) AND v.review_status!='excluded' ORDER BY v.id`,
        )
        .all(JSON.stringify(items.map((i) => i.workId))),
    ),
    pageIndex: hash(
      db
        .prepare(
          `SELECT work_id,model,dimensions,schema_version,source_hash,indexed_at FROM semantic_documents
      WHERE work_id IN(SELECT value FROM json_each(?)) ORDER BY work_id,model`,
        )
        .all(JSON.stringify(items.map((i) => i.workId))),
    ),
  };
  return {
    ...result,
    version: PLAN_VERSION,
    status: "ready",
    mode: plan.literal ? "literal" : result.mode,
    plan,
    planRef: ref,
    items,
    diagnostics: result.total ? [] : diagnostics(db, plan),
    receipt: {
      query: input.query,
      contextQuery: plan.contextQuery || null,
      version: PLAN_VERSION,
      interpretation: plan.interpretation,
      acceptedPlan: {
        authors: plan.authors,
        excludedAuthors: plan.excludedAuthors,
        authorMode: plan.authorMode,
        identifiers: plan.identifiers,
        yearFrom: plan.yearFrom,
        yearTo: plan.yearTo,
        topic: plan.topic,
        literal: plan.literal,
        preferJoint: plan.preferJoint,
        sortNewest: !!plan.sortNewest,
        authorGroups: plan.authorGroups || [],
        excludedAuthorGroups: plan.excludedAuthorGroups || [],
        authorGroupMode: plan.authorGroupMode || "all",
        authorDirectoryStatus: plan.authorDirectoryStatus || "",
        provenance: plan.provenance,
      },
      filters: plan.filters,
      executedAt: new Date(now).toISOString(),
      sourceRevision,
      sourceRevisionKind:
        "observed catalogue and page-source/index fingerprints; not a frozen corpus hash",
      candidateCount: result.candidateCount,
      rankedCount: result.total,
      capped: result.capped,
      pagePaperIds: result.items.map((i) => i.workId),
      pageHash: hash(result.items.map((i) => i.workId)),
      request: {
        query: plan.contextQuery || input.query,
        mode: input.mode,
        filters: input.filters,
        edits: plan.contextQuery
          ? {
              ...input.edits,
              authors: plan.authors.map((a) => a.name),
              excludedAuthors: plan.excludedAuthors.map((a) => a.name),
              authorMode: plan.authorMode,
              preferJoint: plan.preferJoint,
              topic: plan.topic,
              yearFrom: plan.yearFrom,
              yearTo: plan.yearTo,
              authorGroups: plan.authorGroups,
              excludedAuthorGroups: plan.excludedAuthorGroups,
              authorGroupMode: plan.authorGroupMode,
              authorDirectoryStatus: plan.authorDirectoryStatus,
            }
          : input.edits,
      },
    },
  };
}

export async function researchPlanScope(db, ref, options = {}) {
  const entry = resolveResearchPlan(db, ref, options);
  if (entry.plan.clarification)
    throw Object.assign(
      new Error("Resolve the search question before asking about its papers."),
      { status: 400 },
    );
  const result = await searchWithPlan(
    db,
    { ...entry.request, planRef: ref, offset: 0 },
    { ...options, internalLimit: 100000 },
  );
  if (result.status !== "ready")
    throw Object.assign(new Error(result.message), { status: 503 });
  return {
    ids: result.items.map((i) => i.workId),
    plan: entry.plan,
    receipt: result.receipt,
  };
}

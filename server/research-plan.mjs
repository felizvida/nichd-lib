import { z } from "zod";
import { interpretResearchQuery, searchName } from "./research-search.mjs";
import {
  AUTHOR_GROUP_KEYS,
  AUTHOR_GROUP_OPTIONS,
  extractAuthorGroups,
} from "./research-metadata.mjs";

export const PLAN_VERSION = "research-plan-v2";
export const searchFiltersSchema = z
  .object({
    year: z
      .string()
      .regex(/^(?:|(?:18|19|20)\d{2})$/)
      .optional(),
    access: z.enum(["", "local", "open"]).optional(),
    review: z.enum(["", "included"]).optional(),
    topic: z.string().max(300).optional(),
    ids: z.array(z.string().max(100)).max(5000).optional(),
    author: z.string().max(150).optional(),
  })
  .strict();
export const planEditsSchema = z
  .object({
    authorMode: z.enum(["all", "any"]).optional(),
    authors: z.array(z.string().trim().min(2).max(150)).max(5).optional(),
    excludedAuthors: z
      .array(z.string().trim().min(2).max(150))
      .max(5)
      .optional(),
    preferJoint: z.boolean().optional(),
    topic: z.string().max(1500).optional(),
    yearFrom: z.number().int().min(1800).max(2099).nullable().optional(),
    yearTo: z.number().int().min(1800).max(2099).nullable().optional(),
    yearSource: z.enum(["query", "filter"]).optional(),
    recency: z.enum(["newest", "five-years"]).optional(),
    scientificMode: z.literal("topic").optional(),
    authorGroups: z.array(z.enum(AUTHOR_GROUP_KEYS)).max(8).optional(),
    excludedAuthorGroups: z.array(z.enum(AUTHOR_GROUP_KEYS)).max(8).optional(),
    authorGroupMode: z.enum(["all", "any"]).optional(),
    authorDirectoryStatus: z.enum(["", "current", "alumni"]).optional(),
  })
  .strict();
export const plannedSearchSchema = z
  .object({
    version: z.literal(PLAN_VERSION),
    query: z.string().trim().min(2).max(1500),
    offset: z.number().int().min(0).max(100000).default(0),
    limit: z.number().int().min(1).max(100).default(30),
    filters: searchFiltersSchema.default({}),
    mode: z.enum(["research", "literal"]).default("research"),
    edits: planEditsSchema.default({}),
    planRef: z
      .string()
      .regex(/^[a-f0-9]{48}$/)
      .optional(),
    previousPlanRef: z
      .string()
      .regex(/^[a-f0-9]{48}$/)
      .optional(),
  })
  .strict();

const fail = (message) => Object.assign(new Error(message), { status: 400 });
const strip = (value) =>
  value
    .replace(/^[\s,;:?]+|[\s,;?.]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
const words = (text) =>
  [...text.matchAll(/[\p{L}\p{N}]+/gu)].map((m) => ({
    text: searchName(m[0]),
    start: m.index,
    end: m.index + m[0].length,
  }));
const taskWords = new Set(
  "a an the and or either both who what which where when why how is are was were be been by of on in to for from with about concerning regarding show find give list me please papers paper articles article publications publication research studies study work works did do does have has their these those they them published publish authored written together jointly coauthored especially preferably prefer focus focusing interested that this it using use used evidence look looking investigate investigated whether describe described only since after before between through until during year not without exclude excluding".split(
    " ",
  ),
);
for (const word of ["we", "us", "our", "can", "could", "would"])
  taskWords.add(word);

export function resolveAuthor(text, names) {
  const clean = text
    .replace(/^\s*(?:either|both)\s+/i, "")
    .replace(/^['"]|['"]$/g, "")
    .trim();
  if (!clean || clean.includes('"'))
    throw fail("Enter a publication author name.");
  const parsed = interpretResearchQuery(`author:"${clean}"`, names, {
    allowBoolean: true,
  });
  return parsed.authors[0];
}

function clarification(kind, message, options = [], choices = []) {
  return { kind, message, options, choices, more: 0 };
}

export function sourceSpan(query, value) {
  const expected = words(value).map((w) => w.text),
    actual = words(query);
  for (let i = 0; i <= actual.length - expected.length; i++) {
    if (expected.every((word, j) => actual[i + j].text === word)) {
      const start = actual[i].start,
        end = actual[i + expected.length - 1].end;
      return { start, end, text: query.slice(start, end) };
    }
  }
  return null;
}

function topicWithoutInstructions(text, hasAuthors) {
  let rest = text.replace(
    /^\s*(?:which|what)\s+(?:papers?|articles?|studies)\s+(?:did|do|have|has)\b/i,
    "",
  );
  if (hasAuthors)
    rest = rest.replace(
      /\b(?:papers?|articles?|publications?|by|authored|written|published|publish|did|do|have|has|they|together|jointly|coauthored|either|both)\b/gi,
      " ",
    );
  rest = strip(rest).replace(
    /^(?:(?:and|or|on|about|concerning|regarding)\s+)+/i,
    "",
  );
  return words(rest).some((w) => !taskWords.has(w.text)) ? rest : "";
}

export function buildResearchPlan(
  query,
  names,
  {
    filters = {},
    edits = {},
    mode = "research",
    previous,
    year = Number(
      new Intl.DateTimeFormat("en", {
        timeZone: "America/New_York",
        year: "numeric",
      }).format(new Date()),
    ),
  } = {},
) {
  edits = planEditsSchema.parse(edits);
  const suppliedFilters = searchFiltersSchema.parse(filters);
  if (mode === "literal")
    return {
      version: PLAN_VERSION,
      query,
      authors: [],
      authorMode: "all",
      excludedAuthors: [],
      identifiers: [],
      yearFrom: null,
      yearTo: null,
      topic: "",
      literal: query,
      lexicalTopic: "",
      preferJoint: false,
      warnings: [],
      clarification: null,
      unresolved: [],
      routingReasons: [],
      provenance: [
        {
          field: "literal",
          source: "user",
          span: { start: 0, end: query.length, text: query },
        },
      ],
      filters: suppliedFilters,
      interpretation: "literal",
      edits,
    };
  const groupQuery = extractAuthorGroups(query);
  let parseText = groupQuery.text,
    excludedAuthors = [];
  // Exclude only an identifiable publication name here. Scientific negation
  // remains in the topic and is never implemented as a NOT-word filter.
  parseText = parseText.replace(
    /\b(?:excluding|but not|without)\s+(?:author:\s*)?("[^"]+"|[^;]+?)(?=\s+(?:on|about|since|after|before|year:)\b|;|$)/gi,
    (whole, name) => {
      const candidate = resolveAuthor(name, names);
      if (
        !candidate.keys.some((key) => names.some((n) => searchName(n) === key))
      )
        return whole;
      excludedAuthors.push(candidate);
      return " ";
    },
  );
  const preference =
    /\b(?:prefer(?:ably)?|especially|prioriti[sz]e)\b[^;]*\b(?:joint|collaborations?|coauthored|together)\b/i;
  const preferJoint = preference.test(parseText);
  parseText = parseText
    .replace(preference, " ")
    .replace(/\b(?:either|both)\s+(?=author:|papers? by)/gi, "");
  parseText = parseText.replace(/\bby\s+(?:either|both)\s+/gi, "by ");
  const base = interpretResearchQuery(parseText, names, { allowBoolean: true });
  base.topic = topicWithoutInstructions(base.topic, base.authors.length > 0);
  const nameSpans = base.authors
    .map((a) => sourceSpan(query, a.name))
    .filter(Boolean)
    .sort((a, b) => a.start - b.start);
  const connectors = nameSpans
    .slice(1)
    .map((span, i) => query.slice(nameSpans[i].end, span.start));
  const anyAuthors =
    connectors.some((text) => /\bor\b/i.test(text)) ||
    /^\s*(?:papers? by\s+)?either\b/i.test(query);
  const allAuthors =
    connectors.some((text) => /\band\b/i.test(text)) ||
    /\b(?:both|together|jointly|coauthored)\b/i.test(parseText);
  const followup =
    /^(?:only\s+)?(?:since|after|before|through|until|in|during|year:)\s*\d{4}(?:\s*[-–]\s*\d{4})?[?.]?$/i.test(
      query.trim(),
    );
  let plan = {
    ...base,
    query,
    version: PLAN_VERSION,
    authorMode: anyAuthors && base.authors.length > 1 ? "any" : "all",
    excludedAuthors,
    preferJoint,
    literal: "",
    lexicalTopic: base.topic,
    filters: { ...suppliedFilters },
    edits,
    unresolved: [],
    routingReasons: [],
    provenance: [],
    interpretation: "rules",
    authorGroups: groupQuery.include,
    excludedAuthorGroups: groupQuery.exclude,
    authorGroupMode: groupQuery.mode,
    authorDirectoryStatus: groupQuery.status,
    authorGroupOptions: AUTHOR_GROUP_OPTIONS,
  };
  if (previous && followup) {
    plan = {
      ...structuredClone(previous),
      query,
      filters: { ...suppliedFilters },
      edits,
      clarification: null,
      routingReasons: [],
      yearFrom: base.yearFrom,
      yearTo: base.yearTo,
      contextQuery: previous.contextQuery || previous.query,
      interpretation: "follow-up",
      provenance: [
        ...previous.provenance,
        {
          field: "publicationYears",
          source: "user",
          span: { start: 0, end: query.length, text: query },
        },
      ],
    };
  } else {
    for (const author of [...plan.authors, ...excludedAuthors])
      plan.provenance.push({
        field: "author",
        source: "rules",
        span: sourceSpan(query, author.name),
      });
    if (base.yearFrom !== null || base.yearTo !== null)
      plan.provenance.push({
        field: "publicationYears",
        source: "rules",
        value: [base.yearFrom, base.yearTo],
      });
    for (const id of base.identifiers)
      plan.provenance.push({ field: id.kind, source: "user", value: id.value });
  }
  if (edits.authors) {
    plan.authors = edits.authors.map((a) => resolveAuthor(a, names));
    if (base.clarification && !base.authors.length) {
      plan.topic = "";
      plan.lexicalTopic = "";
    }
    plan.clarification = null;
  }
  if (edits.excludedAuthors)
    plan.excludedAuthors = edits.excludedAuthors.map((a) =>
      resolveAuthor(a, names),
    );
  for (const field of [
    "authorMode",
    "preferJoint",
    "topic",
    "yearFrom",
    "yearTo",
    "authorGroups",
    "excludedAuthorGroups",
    "authorGroupMode",
    "authorDirectoryStatus",
  ])
    if (edits[field] !== undefined) plan[field] = edits[field];
  if (edits.topic !== undefined) plan.lexicalTopic = edits.topic;
  if (
    plan.authorGroups?.length ||
    plan.excludedAuthorGroups?.length ||
    plan.authorDirectoryStatus
  ) {
    plan.warnings.push(
      "Author-group filters use current or last-known records, not roles at publication. Missing evidence is excluded.",
    );
    plan.provenance.push(
      ...groupQuery.spans.map((span) => ({
        field: "authorGroups",
        source: "rules",
        span,
      })),
    );
    if (
      [...(plan.authorGroups || []), ...(plan.excludedAuthorGroups || [])].some(
        (key) => ["dir_alumni", "all_alumni"].includes(key),
      )
    )
      plan.warnings.push(
        "Author-group alumni flags preserve recorded history, independently of current status.",
      );
  }
  for (const [field, value] of Object.entries(edits))
    plan.provenance.push({ field, source: "user-control", value });
  if (plan.authors.length + plan.excludedAuthors.length > 5)
    throw fail("Search for at most five author names at a time.");
  if (
    plan.yearFrom !== null &&
    plan.yearTo !== null &&
    plan.yearFrom > plan.yearTo
  )
    throw fail("Enter an increasing publication-year range.");
  if (plan.clarification)
    plan.clarification = { ...plan.clarification, kind: "author", options: [] };
  for (let i = 0; i < plan.authors.length; i++) {
    const author = plan.authors[i],
      parts = searchName(author.name).split(" ");
    if (parts.length !== 1) continue;
    const choices = names.filter((name) => {
      const p = searchName(name).split(" ");
      return p.at(-1) === parts[0] || (name.includes(",") && p[0] === parts[0]);
    });
    if (choices.length)
      plan.clarification = {
        ...clarification(
          "author",
          `Choose the printed author name for “${author.name}”.`,
          choices.slice(0, 12).map((name) => ({
            label: name,
            edits: {
              authors: plan.authors.map((a, j) => (j === i ? name : a.name)),
            },
          })),
        ),
        more: Math.max(0, choices.length - 12),
      };
  }
  if (
    plan.authors.length > 1 &&
    !edits.authorMode &&
    !previous &&
    ((!anyAuthors && !allAuthors) ||
      (connectors.some((text) => /\band\b/i.test(text)) &&
        connectors.some((text) => /\bor\b/i.test(text))))
  ) {
    plan.clarification = clarification(
      "author-relation",
      "Papers by these authors together, or by either author?",
      [
        { label: "Together", edits: { authorMode: "all" } },
        { label: "Either author", edits: { authorMode: "any" } },
      ],
    );
  }
  if (
    /\b(?:recent|latest)\b/i.test(query) &&
    base.yearFrom === null &&
    base.yearTo === null &&
    !edits.recency &&
    edits.yearFrom === undefined &&
    !suppliedFilters.year
  ) {
    plan.clarification = clarification(
      "recency",
      "Choose the publication period for this search.",
      [
        { label: "Newest first, all years", edits: { recency: "newest" } },
        { label: `${year - 4}–${year}`, edits: { recency: "five-years" } },
      ],
    );
  }
  if (edits.recency) {
    plan.warnings = plan.warnings.filter(
      (w) => !w.startsWith("No publication-year range"),
    );
    plan.sortNewest = edits.recency === "newest";
    plan.topic = strip(plan.topic.replace(/\b(?:recent|latest)\b/gi, ""));
    if (edits.recency === "five-years") {
      plan.yearFrom = year - 4;
      plan.yearTo = year;
    }
  }
  if (
    suppliedFilters.year &&
    ((plan.yearFrom !== null && Number(suppliedFilters.year) < plan.yearFrom) ||
      (plan.yearTo !== null && Number(suppliedFilters.year) > plan.yearTo))
  ) {
    if (edits.yearSource === "query") delete plan.filters.year;
    else if (edits.yearSource === "filter") {
      plan.yearFrom = null;
      plan.yearTo = null;
    } else
      plan.clarification = clarification(
        "year-conflict",
        "The typed publication period conflicts with the year filter.",
        [
          { label: "Use typed range", edits: { yearSource: "query" } },
          { label: "Use filter year", edits: { yearSource: "filter" } },
        ],
      );
  }
  if (!plan.clarification) {
    if (/[()]/.test(query) && plan.authors.length > 1)
      plan.routingReasons.push("nested-author-expression");
    if (
      /\b(?:only|exclude|excluding|except|without|not|no|must|require|rather than)\b/i.test(
        plan.topic,
      )
    )
      plan.routingReasons.push("scientific-condition");
    if (
      /\b(?:they|their|those|these|previous|above|same)\b/i.test(query) &&
      !followup
    )
      plan.routingReasons.push("contextual-reference");
    if (
      /\b(?:last|past)\s+(?:\d+|one|two|three|five|ten)\s+years?\b/i.test(query)
    )
      plan.routingReasons.push("relative-period");
    if (
      /^(?:which|what|how|where|who|can|could|is|are|does|do)\b/i.test(query) &&
      plan.topic
    )
      plan.routingReasons.push("research-question");
    if (plan.excludedAuthors.length && !plan.authors.length && !plan.topic)
      plan.routingReasons.push("exclusion-only");
  }
  if (edits.scientificMode === "topic") {
    plan.routingReasons = [];
    plan.warnings.push(
      "Scientific conditions are topic wording for screening; they are not verified filters.",
    );
  }
  if (edits.topic !== undefined) plan.routingReasons = [];
  if (groupQuery.clarification) {
    plan.clarification = clarification(
      "author-group",
      groupQuery.clarification,
      groupQuery.clarificationType === "group-relation"
        ? [
            { label: "Every group", edits: { authorGroupMode: "all" } },
            { label: "Any group", edits: { authorGroupMode: "any" } },
          ]
        : groupQuery.clarificationType === "broad-role"
          ? [
              {
                label: "Use the Trainee group",
                edits: {
                  authorGroups: groupQuery.include,
                  excludedAuthorGroups: groupQuery.exclude,
                },
              },
            ]
          : [],
    );
    if (
      (groupQuery.clarificationType === "group-relation" &&
        edits.authorGroupMode) ||
      (groupQuery.clarificationType === "broad-role" && edits.authorGroups)
    )
      plan.clarification = null;
  }
  plan.lexicalTopic = plan.lexicalTopic || plan.topic;
  return plan;
}

const spanSchema = z
  .object({ text: z.string(), start: z.number().int(), end: z.number().int() })
  .strict();
export const interpretationSchema = z
  .object({
    authors: z.array(
      spanSchema.extend({ action: z.enum(["include", "exclude"]) }),
    ),
    authorMode: z.enum(["all", "any"]),
    topicSpans: z.array(spanSchema),
    unsupported: z.array(spanSchema),
    references: z.array(
      z.object({ reference: spanSchema, antecedent: spanSchema }).strict(),
    ),
    clarification: z.string().nullable(),
    task: z.enum(["search", "question", "comparison"]),
  })
  .strict();

export function validateInterpretation(raw, base, names) {
  const result = interpretationSchema.parse(raw);
  const all = [...result.authors, ...result.topicSpans, ...result.unsupported];
  const references = result.references;
  if (
    result.authors.length > 5 ||
    result.topicSpans.length > 8 ||
    result.unsupported.length > 4 ||
    references.length > 8 ||
    (result.clarification?.length || 0) > 300
  )
    throw fail("The interpretation exceeds the supported search limits.");
  for (const span of [
    ...all,
    ...references.flatMap((r) => [r.reference, r.antecedent]),
  ])
    if (
      span.start < 0 ||
      span.end <= span.start ||
      span.end > base.query.length ||
      base.query.slice(span.start, span.end) !== span.text
    )
      throw fail("The interpretation changed the original wording.");
  // The model may resolve a reference inside this same question, but cannot
  // supply an antecedent from memory or use a reference to drop topic wording.
  for (const { reference, antecedent } of references) {
    if (
      !/^(?:they|their|those|these|previous|above|same)$/i.test(
        reference.text,
      ) ||
      antecedent.end > reference.start ||
      !words(antecedent.text).some((w) => !taskWords.has(w.text))
    )
      throw fail("A reference needs an earlier subject in this question.");
  }
  for (let i = 1; i < result.topicSpans.length; i++) {
    if (result.topicSpans[i].start < result.topicSpans[i - 1].end)
      throw fail(
        "The interpretation reordered or duplicated the topic wording.",
      );
  }
  const metadataSpans = base.provenance
    .filter((p) => p.field === "authorGroups" && p.span)
    .map((p) => p.span);
  if (
    result.topicSpans.some((topic) =>
      metadataSpans.some(
        (group) => topic.start < group.end && topic.end > group.start,
      ),
    )
  )
    throw fail(
      "The interpretation moved an author-group filter into the topic.",
    );
  const included = result.authors
    .filter((a) => a.action === "include")
    .map((a) => resolveAuthor(a.text, names));
  const excluded = result.authors
    .filter((a) => a.action === "exclude")
    .map((a) => resolveAuthor(a.text, names));
  const keys = (authors) =>
    authors
      .map((a) => [...a.keys].sort().join("|"))
      .sort()
      .join(";");
  if (
    keys(included) !== keys(base.authors) ||
    keys(excluded) !== keys(base.excludedAuthors) ||
    result.authorMode !== base.authorMode
  )
    throw fail(
      "The interpretation changed an author condition. Edit the author controls explicitly.",
    );
  // Every meaningful original word must survive in a source-bound field. This
  // guards against losing genes, qualifiers or scientific negation in a rewrite.
  const protectedWords = words(base.topic).filter(
    (w) =>
      !taskWords.has(w.text) ||
      /^(?:no|not|without|negative|null|only|exclude|excluding|except|must|require)$/.test(
        w.text,
      ),
  );
  const kept = new Set(all.flatMap((s) => words(s.text).map((w) => w.text)));
  if (protectedWords.some((w) => !kept.has(w.text)))
    throw fail("The interpretation omitted part of the research question.");
  const plan = structuredClone(base);
  if (
    base.routingReasons.includes("scientific-condition") &&
    !result.unsupported.length &&
    !result.clarification
  )
    throw fail(
      "A scientific requirement cannot silently become a topic preference.",
    );
  if (base.routingReasons.includes("relative-period") && !result.clarification)
    throw fail("Choose an explicit publication period.");
  if (
    base.routingReasons.includes("nested-author-expression") &&
    !result.clarification
  )
    throw fail("Choose a supported author relationship explicitly.");
  if (
    base.routingReasons.includes("contextual-reference") &&
    !base.contextQuery &&
    !base.authors.length &&
    !result.clarification &&
    words(base.query)
      .filter((w) =>
        /^(?:they|their|those|these|previous|above|same)$/.test(w.text),
      )
      .some(
        (word) =>
          !references.some(
            (r) =>
              r.reference.start === word.start && r.reference.end === word.end,
          ),
      )
  )
    throw fail("Specify the papers or authors referred to in this question.");
  plan.interpretation = "assisted";
  plan.task = result.task;
  plan.unresolved = result.unsupported;
  plan.provenance.push(
    ...all.map((span) => ({ field: "interpretation", source: "model", span })),
    ...references.map(({ reference, antecedent }) => ({
      field: "reference",
      source: "model",
      span: reference,
      antecedent,
    })),
  );
  plan.topic = result.topicSpans
    .map((s) => s.text)
    .join(" ")
    .trim();
  if (
    !plan.topic &&
    base.topic &&
    !result.unsupported.length &&
    !result.clarification
  )
    throw fail("The interpretation removed the research topic.");
  if (result.unsupported.length || result.clarification)
    plan.clarification = clarification(
      "unsupported-condition",
      result.clarification ||
        "This collection cannot enforce every scientific condition. Keep those conditions as topic wording for screening?",
      [
        {
          label: "Use topic wording for screening",
          edits: { scientificMode: "topic" },
        },
      ],
    );
  return plan;
}

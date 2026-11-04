import { AUTHOR_GROUP_LABELS } from "./metadata-groups.mjs";
import { assertMetadataReady } from "./metadata-state.mjs";
export {
  AUTHOR_GROUP_LABELS,
  AUTHOR_GROUP_KEYS,
  AUTHOR_GROUP_OPTIONS,
  identityGroups,
} from "./metadata-groups.mjs";

const expressions = [
  [
    "dir_alumni",
    /\b(?:DIR\s+alumn(?:i|us|a)|former\s+DIR\s+(?:authors?|staff|researchers?))\b/gi,
  ],
  ["dir_other", /\bDIR[– -]other\b/gi],
  ["dir", /\b(?:DIR|Division of Intramural Research)\b/gi],
  ["der", /\b(?:DER|Division of Extramural Research)\b/gi],
  ["dea", /\b(?:DEA|Division of Extramural Activities)\b/gi],
  [
    "ncmrr",
    /\b(?:NCMRR|National Center for Medical Rehabilitation Research)\b/gi,
  ],
  ["nichd_other", /\bNICHD[– -]other\b/gi],
  ["staff_scientist", /\b(?:staff scientists?|staff clinicians?)\b/gi],
  ["pi", /\b(?:PIs?|principal investigators?|research leaders?)\b/gi],
  [
    "trainee",
    /\b(?:trainees?|postdocs?|postdoctoral fellows?|postbacs?|postbaccalaureate fellows?)\b/gi,
  ],
  [
    "special_volunteer",
    /\b(?:special volunteers?|volunteers?|emerit(?:us|a|i))\b/gi,
  ],
  ["research_support_staff", /\bresearch support staff\b/gi],
  ["administrative_staff", /\badministrative staff\b/gi],
  ["contractor", /\bcontractors?\b/gi],
  ["alumni", /\bother\s+alumn(?:i|us|a)\b/gi],
  ["all_alumni", /\balumn(?:i|us|a)\b/gi],
];

// Recognize author metadata only with an authorship cue. PI signaling and other
// scientific acronym uses remain topic text. No model or directory names needed.
export function extractAuthorGroups(query) {
  const result = {
    text: query,
    include: [],
    exclude: [],
    mode: "all",
    spans: [],
    clarification: null,
    clarificationType: null,
    status: "",
  };
  if (
    !/\b(?:papers?|articles?|publications?|authors?|staff|researchers?|division:|role:)\b/i.test(
      query,
    )
  )
    return result;
  if (
    /\b(?:DIR|DER|DEA|NCMRR|NICHD)[ -]+(?:funded|supported)\b|\b(?:funded|supported)\s+by\s+(?:DIR|DER|DEA|NCMRR|NICHD)\b/i.test(
      query,
    )
  ) {
    result.clarification =
      "Funding classifications are not available. Specify verified authors' recorded divisions or roles instead.";
    result.clarificationType = "unsupported";
    return result;
  }
  let spans = [];
  const statusSpans = [
    ...query.matchAll(
      /\b(active|current|inactive)\b(?=\s+(?:(?:DIR|DER|DEA|NCMRR)\s+)?(?:authors?|staff|researchers?|alumni|papers?))/gi,
    ),
  ].map((m) => ({
    start: m.index,
    end: m.index + m[0].length,
    status: m[1].toLowerCase() === "inactive" ? "alumni" : "current",
  }));
  if (
    statusSpans.some((s) =>
      /\b(?:without|excluding|not)\s*$/i.test(query.slice(0, s.start)),
    )
  ) {
    result.clarification =
      "Choose the author directory status explicitly in Search details; this status exclusion is ambiguous.";
    result.clarificationType = "unsupported";
    return result;
  }
  if (new Set(statusSpans.map((s) => s.status)).size > 1) {
    result.clarification =
      "Choose one author directory status, or leave status unrestricted.";
    result.clarificationType = "unsupported";
    return result;
  }
  result.status = statusSpans[0]?.status || "";
  for (const [key, pattern] of expressions) {
    for (const match of query.matchAll(pattern)) {
      const start = match.index,
        end = start + match[0].length;
      if (spans.some((s) => start < s.end && end > s.start)) continue;
      const before = query.slice(0, start),
        after = query.slice(end);
      if (
        /\bby\s*$/i.test(before) &&
        /^(?:Dir|Der|Dea|Ncmrr|Pi|Pis)$/.test(match[0])
      )
        continue;
      const authorPosition =
        /(?:\bby|\bfrom|\bwith|\binvolving|\bwithout|\bexcluding|\bexcept|\bbut not|\bnot|\bnon[-\s]+|division:|role:)\s*(?:(?:the|a|an|any|verified|at least one|one)\s+)*$/i.test(
          before,
        ) ||
        /^\s*(?:(?:(?:and|or|,)\s*)?(?:DIR|DER|DEA|NCMRR|trainees?|staff scientists?|PIs?)\s+)*(?:papers?|articles?|publications?|authors?|staff|researchers?)\b/i.test(
          after,
        );
      const prefix = query
        .slice(0, start)
        .match(
          /\b(?:excluding|without|except|but not|not|non[-\s]+)\s*(?:(?:the|a|an|any|verified)\s+)*$/i,
        );
      spans.push({
        key,
        start,
        end,
        removeStart: prefix ? start - prefix[0].length : start,
        excluded: !!prefix,
        eligible: authorPosition,
      });
    }
  }
  spans.sort((a, b) => a.start - b.start);
  const adjacent = (a, b) =>
    /^\s*(?:and|or|,)\s*$/i.test(query.slice(a.end, b.start));
  for (let i = 1; i < spans.length; i++)
    if (spans[i - 1].eligible && adjacent(spans[i - 1], spans[i]))
      spans[i].eligible = true;
  for (let i = spans.length - 2; i >= 0; i--)
    if (spans[i + 1].eligible && adjacent(spans[i], spans[i + 1]))
      spans[i].eligible = true;
  spans = spans.filter((s) => s.eligible);
  for (const field of query.matchAll(/\b(?:division|role):\s*([^\s;,]+)/gi)) {
    const end = field.index + field[0].length;
    if (!spans.some((s) => s.start < end && s.end > field.index)) {
      result.clarification =
        "That division or role is not a supported recorded author group. Choose a group in Search details.";
      result.clarificationType = "unsupported";
      return result;
    }
  }
  for (let i = 1; i < spans.length; i++)
    if (
      spans[i - 1].excluded &&
      /^\s*(?:and|or|,)\s*$/i.test(
        query.slice(spans[i - 1].end, spans[i].start),
      )
    )
      spans[i].excluded = true;
  if (!spans.length && !statusSpans.length) return result;
  if (
    /\b(?:funded|funding|grants?|awards?|supported by|at publication|at the time|formerly|former\s+(?:DER|DEA|NCMRR))\b/i.test(
      query,
    )
  ) {
    result.clarification =
      "This search supports verified authors' recorded divisions and roles, not funding classifications or their role at publication. Specify an author-based scope.";
    result.clarificationType = "unsupported";
    return result;
  }
  const included = spans.filter((s) => !s.excluded);
  const connectors = included
    .slice(1)
    .map((s, i) => query.slice(included[i].end, s.start));
  const any = connectors.some((s) => /\bor\b/i.test(s)),
    all = connectors.some((s) => /\band\b/i.test(s));
  if (included.length > 1 && ((any && all) || /[()]/.test(query))) {
    result.clarification =
      "Choose whether papers must include every author group or any of the groups.";
    result.clarificationType = "group-relation";
  }
  if (
    spans.some(
      (s) =>
        s.key === "trainee" &&
        !/^trainees?$/i.test(query.slice(s.start, s.end)),
    )
  ) {
    result.clarification =
      "The recorded Trainee group includes several appointment types. Use that broader group, or specify a different scope?";
    result.clarificationType = "broad-role";
  }
  result.mode = any ? "any" : "all";
  result.include = [...new Set(included.map((s) => s.key))];
  result.exclude = [
    ...new Set(spans.filter((s) => s.excluded).map((s) => s.key)),
  ];
  result.spans = spans.map((s) => ({
    start: s.start,
    end: s.end,
    text: query.slice(s.start, s.end),
  }));
  result.spans.push(
    ...statusSpans.map((s) => ({
      start: s.start,
      end: s.end,
      text: query.slice(s.start, s.end),
    })),
  );
  if (result.include.length + result.exclude.length > 8) {
    result.clarification = "Choose at most eight author groups per search.";
    result.clarificationType = "unsupported";
  }
  const removals = [
    ...spans.map((s) => ({ start: s.removeStart, end: s.end })),
    ...statusSpans,
  ];
  for (let i = 1; i < spans.length; i++)
    if (
      /^\s*(?:and|or|,)\s*$/i.test(
        query.slice(spans[i - 1].end, spans[i].start),
      )
    )
      removals.push({ start: spans[i - 1].end, end: spans[i].start });
  for (const span of removals.sort((a, b) => b.start - a.start))
    result.text =
      result.text.slice(0, span.start) + " " + result.text.slice(span.end);
  result.text = result.text
    .replace(/\b(?:division|role):\s*/gi, " ")
    .replace(/\b(?:verified\s+)?(?:authors?|staff|researchers?)\b/gi, " ")
    .replace(/\b(?:by|from|with)\s+(?:the\s+)?(?:and|or)\s+/gi, "by ")
    .replace(
      /\b(?:by|from|with|involving)\s*(?:(?:the|a|an|any|verified|at least one|one)\s*)?(?=(?:on|about|since|after|before|between|during|in\s+\d{4}|$))/gi,
      " ",
    )
    .replace(/\s+/g, " ")
    .trim();
  return result;
}

export function authorGroupWorkIds(db, plan) {
  const include = plan.authorGroups || [],
    exclude = plan.excludedAuthorGroups || [],
    status = plan.authorDirectoryStatus || "";
  if (!include.length && !exclude.length && !status) return null;
  assertMetadataReady(db);
  const conditions = ["p.eligible=1"],
    params = [];
  if (include.length) {
    const groupConditions = include.map((key) => {
      params.push(key, status);
      return "p.work_id IN(SELECT work_id FROM metadata_paper_groups WHERE group_key=? AND directory_status=?)";
    });
    conditions.push(
      "(" +
        groupConditions.join(
          plan.authorGroupMode === "any" ? " OR " : " AND ",
        ) +
        ")",
    );
  } else if (status) {
    conditions.push(
      "p.work_id IN(SELECT work_id FROM metadata_paper_groups WHERE directory_status=?)",
    );
    params.push(status);
  }
  for (const key of exclude) {
    conditions.push(
      "p.work_id NOT IN(SELECT work_id FROM metadata_paper_groups WHERE group_key=? AND directory_status=?)",
    );
    params.push(key, status);
  }
  return db
    .prepare(
      "SELECT p.work_id FROM metadata_paper_facts p WHERE " +
        conditions.join(" AND "),
    )
    .all(...params)
    .map((r) => r.work_id);
}
export function authorGroupExplanation(db, workId, plan) {
  if (!plan.authorGroups?.length && !plan.authorDirectoryStatus) return null;
  const params = [workId],
    conditions = [
      "f.work_id=?",
      "f.identity_status='verified'",
      "f.person_id IS NOT NULL",
    ];
  if (plan.authorDirectoryStatus) {
    conditions.push("f.directory_status=?");
    params.push(plan.authorDirectoryStatus);
  }
  if (plan.authorGroups?.length) {
    conditions.push("g.group_key IN(SELECT value FROM json_each(?))");
    params.push(JSON.stringify(plan.authorGroups));
  }
  const rows = db
    .prepare(
      "SELECT f.position,f.author_name,f.directory_status,f.role_as_of,g.group_key FROM metadata_author_facts f JOIN metadata_author_groups g ON g.work_id=f.work_id AND g.position=f.position WHERE " +
        conditions.join(" AND ") +
        " ORDER BY f.position,g.group_key",
    )
    .all(...params);
  const authors = new Map();
  for (const row of rows) {
    if (!authors.has(row.position))
      authors.set(row.position, { ...row, groups: [] });
    if (plan.authorGroups?.length)
      authors.get(row.position).groups.push(AUTHOR_GROUP_LABELS[row.group_key]);
  }
  const matches = [...authors.values()].map(
    (a) =>
      a.author_name +
      ": " +
      (a.groups.length
        ? a.groups.join(", ")
        : a.directory_status === "current"
          ? "current directory status"
          : "inactive directory status") +
      (a.directory_status === "alumni"
        ? " (inactive; historical classification)"
        : "") +
      (a.role_as_of ? " (recorded " + a.role_as_of + ")" : ""),
  );
  return matches.length
    ? {
        text:
          "Verified author groups: " +
          matches.join(" · ") +
          ". Latest recorded classification, not classification at publication.",
        source: "authors",
        sourceWorkId: workId,
      }
    : null;
}

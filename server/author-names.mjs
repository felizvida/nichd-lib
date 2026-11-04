import { normalizeName } from "./metadata-utils.mjs";
import { directoryRevision } from "./identity-state.mjs";

function parts(name) {
  return normalizeName(name).split(" ").filter(Boolean);
}

// Printed-name compatibility is only supporting evidence. Initials must never
// establish a directory identity without a stable identifier or same-DOI metadata.
export function printedAuthorParts(value) {
  let raw = String(value || "").trim();
  // Directory display names may end in punctuated credentials. They are not
  // surname-first author initials (e.g. "Anup Dey, Ph.D.").
  const credential =
    /^(?:Ph\.?D\.?|M\.?D\.?|D\.?Sc\.?|M\.?Sc\.?|B\.?Sc\.?|MS|BS|DPhil|MBA)$/i;
  while (raw.includes(",")) {
    const at = raw.lastIndexOf(","),
      left = raw.slice(0, at),
      tail = raw.slice(at + 1).trim();
    if (!credential.test(tail.replace(/\s+/g, "")) || parts(left).length < 2)
      break;
    raw = left.trim();
  }
  const comma = raw.indexOf(",");
  if (comma >= 0) {
    const family = normalizeName(raw.slice(0, comma));
    const tail = raw.slice(comma + 1).trim();
    const given = /^[A-Z]{1,4}$/.test(tail)
      ? tail.toLowerCase().split("")
      : parts(tail);
    if (given.length)
      return { surname: family, given, fixedFamily: true, tokens: null };
    raw = raw.slice(0, comma);
  }
  const tokens = parts(raw);
  const suffix = raw.split(/\s+/).at(-1)?.replaceAll(".", "");
  if (tokens.length >= 2 && /^[A-Z]{1,4}$/.test(suffix || ""))
    return {
      surname: tokens.slice(0, -1).join(" "),
      given: suffix.toLowerCase().split(""),
      fixedFamily: true,
      tokens: null,
    };
  return {
    surname: tokens.at(-1) || "",
    given: tokens.slice(0, -1),
    fixedFamily: false,
    tokens,
  };
}
function givenAtFamily(p, family) {
  if (p.fixedFamily) return p.surname === family ? p.given : null;
  const f = family.split(" ");
  return p.tokens.slice(-f.length).join(" ") === family
    ? p.tokens.slice(0, -f.length)
    : null;
}
export function compatiblePrintedName(
  left,
  right,
  { requireExpanded = false } = {},
) {
  const a = printedAuthorParts(left),
    b = printedAuthorParts(right);
  for (const family of new Set([a.surname, b.surname])) {
    if (!family || family.replaceAll(" ", "").length < 2) continue;
    const x = givenAtFamily(a, family),
      y = givenAtFamily(b, family);
    if (!x?.length || !y?.length) continue;
    if (requireExpanded && (x[0].length < 2 || y[0].length < 2)) continue;
    if (x.length > 1 && y.length > 1 && x.length !== y.length) continue;
    if (
      x.every(
        (p, i) =>
          !y[i] ||
          p === y[i] ||
          ((p.length === 1 || y[i].length === 1) && p[0] === y[i][0]),
      ) &&
      y.every(
        (p, i) =>
          !x[i] ||
          p === x[i] ||
          ((p.length === 1 || x[i].length === 1) && p[0] === x[i][0]),
      )
    )
      return true;
  }
  return false;
}
export function hasExpandedGivenName(value) {
  return (printedAuthorParts(value).given[0]?.length || 0) > 1;
}

// Only expanded given-name/surname pairs qualify. Initials-only author names
// need an independent identifier; a unique directory surname is insufficient.
export function compatibleFullName(left, right) {
  return compatiblePrintedName(left, right, { requireExpanded: true });
}

// This directory-only comparison tolerates omitted middle names in either
// direction, but preserves their order and rejects a conflicting middle token.
// It is never sufficient identity evidence without an individual affiliation
// or a separately corroborated identifier. Citation-list alignment stays strict.
export function compatibleDirectoryName(
  left,
  right,
  { requireExpanded = true } = {},
) {
  const forms = (value) =>
    [
      ...new Set([
        String(value || ""),
        String(value || "").replace(/(?<=\p{L})[-‐‑](?=\p{L})/gu, ""),
      ]),
    ].map(printedAuthorParts);
  const token = (a, b) =>
    a === b || ((a.length === 1 || b.length === 1) && a[0] === b[0]);
  const subsequence = (small, large) => {
    let i = 0;
    for (const value of large)
      if (i < small.length && token(small[i], value)) i++;
    return i === small.length;
  };
  for (const a of forms(left))
    for (const b of forms(right))
      for (const family of new Set([a.surname, b.surname])) {
        if (!family || family.replaceAll(" ", "").length < 2) continue;
        const x = givenAtFamily(a, family),
          y = givenAtFamily(b, family);
        if (!x?.length || !y?.length || !token(x[0], y[0])) continue;
        if (requireExpanded && (x[0].length < 2 || y[0].length < 2)) continue;
        if (
          subsequence(x.slice(1), y.slice(1)) ||
          subsequence(y.slice(1), x.slice(1))
        )
          return true;
      }
  return false;
}

const matcherCache = new WeakMap();
export function cachedDirectoryNameMatcher(db) {
  const revision = directoryRevision(db);
  // An old read-only database has no revision triggers. Never reuse a cache
  // for that case; migrations create the state before runtime mutation.
  if (revision === null)
    return directoryNameMatcher(db, { strictMiddleNames: false });
  const dataVersion = db.prepare("PRAGMA data_version").get().data_version;
  const key = `${revision}:${dataVersion}`;
  const prior = matcherCache.get(db);
  if (prior?.key === key) return prior.match;
  const match = directoryNameMatcher(db, { strictMiddleNames: false });
  matcherCache.set(db, { key, match });
  return match;
}

// Only operator-reviewed source facts bound to an existing institutional key
// can bridge a published name to a different directory display name.
export function sourcedPublicationNames(
  db,
  personId = null,
  normalized = null,
) {
  if (
    !db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='publication_name_evidence'",
      )
      .get()
  )
    return [];
  return db
    .prepare(
      `SELECT DISTINCT e.person_id,e.name,e.normalized,e.source_url,p.name canonical_name,1 trusted_publication_name
    FROM publication_name_evidence e JOIN people p ON p.id=e.person_id
    JOIN person_identity_keys k ON k.person_id=e.person_id AND k.kind=e.identifier_kind AND k.value=e.identifier_digest
    WHERE NOT EXISTS (SELECT 1 FROM person_identity_keys conflict
      WHERE conflict.kind=e.identifier_kind AND conflict.value=e.identifier_digest
        AND conflict.person_id!=e.person_id)
      ${personId ? "AND e.person_id=?" : normalized ? "AND e.normalized=?" : ""}`,
    )
    .all(...(personId ? [personId] : normalized ? [normalized] : []));
}

export function matchesSourcedPublicationName(db, personId, name) {
  return sourcedPublicationNames(db, personId).some((e) =>
    compatiblePrintedName(name, e.name),
  );
}

export function exactSourcedPublicationCandidates(db, name) {
  const normalized = normalizeName(name);
  const source = sourcedPublicationNames(db, null, normalized);
  if (!source.length || !hasExpandedGivenName(name)) return [];
  const ids = new Set(source.map((e) => e.person_id));
  for (const a of db
    .prepare("SELECT person_id FROM aliases WHERE normalized=?")
    .all(normalized))
    ids.add(a.person_id);
  return [...ids].sort();
}

export function directoryNameMatcher(db, { strictMiddleNames } = {}) {
  if (strictMiddleNames === undefined) {
    try {
      strictMiddleNames =
        JSON.parse(
          db
            .prepare(
              "SELECT value FROM settings WHERE key='identity-resolution-policy'",
            )
            .get()?.value || "{}",
        ).enabled !== true;
    } catch {
      strictMiddleNames = true;
    }
  }
  const rows = db
    .prepare(
      "SELECT a.person_id,a.name,p.name canonical_name FROM aliases a JOIN people p ON p.id=a.person_id",
    )
    .all();
  rows.push(...sourcedPublicationNames(db));
  // A person absent from the imported library subset can still make a name
  // ambiguous. These alternatives are evidence, not newly imported people.
  if (
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='directory_name_guards'",
      )
      .get()
  )
    rows.push(
      ...db
        .prepare(
          `SELECT person_id,name,canonical_name FROM directory_name_guards g
      WHERE as_of=(SELECT MAX(as_of) FROM directory_name_guards WHERE source=g.source)`,
        )
        .all(),
    );
  const buckets = new Map();
  const hasLinks = db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='directory_identity_links'",
    )
    .get();
  const links = new Map(
    hasLinks
      ? db
          .prepare(
            "SELECT source_key,person_id FROM directory_identity_links WHERE source_system='appcost'",
          )
          .all()
          .map((r) => [r.source_key, r.person_id])
      : [],
  );
  for (const row of rows)
    row.person_id = links.get(row.person_id) || row.person_id;
  const forms = (name) => [
    ...new Set([
      name,
      String(name || "").replace(/(?<=\p{L})[-‐‑](?=\p{L})/gu, ""),
    ]),
  ];
  const compatible = strictMiddleNames
    ? compatibleFullName
    : compatibleDirectoryName;
  for (const row of rows) {
    for (const form of forms(row.name)) {
      const p = printedAuthorParts(form);
      const key = `${p.given[0]}:${p.surname.split(" ").at(-1)}`;
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(row);
    }
  }
  return (name) => {
    const p = printedAuthorParts(name);
    const candidates = new Set();
    const possible = new Set(
      forms(name).flatMap((form) => {
        const part = printedAuthorParts(form);
        return (
          buckets.get(`${part.given[0]}:${part.surname.split(" ").at(-1)}`) ||
          []
        );
      }),
    );
    for (const row of possible) {
      if (!compatible(name, row.name)) continue;
      // A shortened alias must not erase a conflicting canonical middle name.
      const c = printedAuthorParts(row.canonical_name);
      if (
        !row.trusted_publication_name &&
        p.given[0] === c.given[0] &&
        p.surname === c.surname &&
        !compatible(name, row.canonical_name)
      )
        continue;
      candidates.add(row.person_id);
    }
    return [...candidates].sort().map((person_id) => ({ person_id }));
  };
}

import { statfsSync } from "node:fs";
import path from "node:path";
import {
  cleanText,
  digest,
  normalizeDoi,
  normalizeOrcid,
  normalizeName,
  isNichdAffiliation,
} from "./metadata-utils.mjs";
import {
  compatiblePrintedName,
  hasExpandedGivenName,
  matchesSourcedPublicationName,
} from "./author-names.mjs";
import { indexAuthors, identifyAuthor } from "./knowledge.mjs";
import {
  refreshWorkScope,
  reconcileVisibleCanonicals,
} from "./library-policy.mjs";
import {
  buildRoleReviewPlan,
  applyRoleReviewPlan,
} from "./review-role-identities.mjs";
import { CLUSTER_LABELS } from "./role-clusters.mjs";

export const COAUTHOR_RULE = "same-doi-per-author-metadata-v1";
export const METADATA_RESERVE_BYTES = 2_000_000_000;
const titleKey = (value) =>
  cleanText(value)
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
const all = (value) =>
  value == null ? [] : Array.isArray(value) ? value : [value];
export const authorMetadataHash = (w) =>
  digest({
    id: w.id,
    doi: w.doi,
    title: w.title,
    authors: w.authors,
    review_status: w.review_status,
  });

export function needsCoauthorMetadata(work) {
  const authors =
    typeof work.authors === "string"
      ? JSON.parse(work.authors)
      : work.authors || [];
  return (
    !authors.length ||
    authors.some(
      (a) =>
        !hasExpandedGivenName(a.name) ||
        !(a.affiliations || []).some((x) => String(x).trim()),
    )
  );
}

// Keep bibliographic front matter only: no abstract, body, PDF, cookies or tokens.
export function crossrefAuthorMetadata(raw) {
  return {
    source: "crossref-author-metadata",
    doi: normalizeDoi(raw.DOI),
    title: cleanText(raw.title?.[0]),
    authors: all(raw.author)
      .map((a) => ({
        name: cleanText(
          [a.given, a.family].filter(Boolean).join(" ") || a.name,
        ),
        affiliations: all(a.affiliation)
          .map((x) => cleanText(x.name))
          .filter(Boolean),
        orcid: normalizeOrcid(a.ORCID),
      }))
      .filter((a) => a.name),
  };
}
export function europeAuthorMetadata(raw) {
  return {
    source: "europepmc-author-metadata",
    doi: normalizeDoi(raw.doi),
    pmid: raw.pmid || (raw.source === "MED" ? String(raw.id || "") : null),
    title: cleanText(raw.title),
    authors: all(raw.authorList?.author)
      .map((a) => ({
        name: cleanText(
          [a.firstName, a.lastName].filter(Boolean).join(" ") ||
            a.fullName ||
            a.collectiveName,
        ),
        affiliations: all(a.authorAffiliationDetailsList?.authorAffiliation)
          .map((x) => cleanText(x.affiliation))
          .filter(Boolean),
        orcid: normalizeOrcid(
          all(a.authorId).find((x) => x.type?.toUpperCase() === "ORCID")?.value,
        ),
      }))
      .filter((a) => a.name),
  };
}
export function corroborateMetadata(work, metadata) {
  if (work.doi && metadata.doi) {
    if (normalizeDoi(work.doi) !== normalizeDoi(metadata.doi))
      throw Error("metadata_doi_conflict");
  } else if (
    !work.pmid ||
    !metadata.pmid ||
    String(work.pmid) !== String(metadata.pmid)
  )
    throw Error("metadata_doi_conflict");
  if (
    !titleKey(work.title) ||
    titleKey(work.title) !== titleKey(metadata.title)
  )
    throw Error("metadata_title_conflict");
  if (!metadata.authors?.length) throw Error("metadata_has_no_authors");
}

async function boundedJSON(response, maxBytes = 1_000_000) {
  if (Number(response.headers?.get("content-length")) > maxBytes)
    throw Error("metadata_too_large");
  const reader = response.body?.getReader();
  if (!reader) throw Error("metadata_response_has_no_body");
  let size = 0;
  const chunks = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw Error("metadata_too_large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
export async function fetchCoauthorMetadata(
  work,
  {
    fetchImpl = fetch,
    timeoutMs = 10000,
    providers = ["crossref", "europepmc"],
  } = {},
) {
  if (
    !providers.length ||
    providers.some((p) => !["crossref", "europepmc"].includes(p))
  )
    throw Error("invalid_metadata_provider");
  const doi = normalizeDoi(work.doi);
  const validDoi = /^10\.\d{4,9}\/\S+$/i.test(doi),
    pmid = /^\d+$/.test(String(work.pmid || "")) ? String(work.pmid) : null;
  if (!validDoi && !pmid)
    return { metadata: null, attempts: [], reason: "missing_or_invalid_doi" };
  const urls = [
    ["crossref", `https://api.crossref.org/works/${encodeURIComponent(doi)}`],
    [
      "europepmc",
      `https://www.ebi.ac.uk/europepmc/webservices/rest/search?${new URLSearchParams({ query: validDoi ? `DOI:"${doi}"` : `EXT_ID:${pmid} AND SRC:MED`, format: "json", resultType: "core", pageSize: "5" })}`,
    ],
  ];
  const attempts = [];
  let partial = null;
  for (const [source, url] of urls) {
    if (!providers.includes(source) || (source === "crossref" && !validDoi))
      continue;
    try {
      const response = await fetchImpl(url, {
        headers: {
          Accept: "application/json",
          "User-Agent": "NICHD-Research-Library/author-metadata",
        },
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        attempts.push({
          source,
          status: response.status,
          retryAfter: response.headers.get("retry-after"),
        });
        continue;
      }
      const raw = await boundedJSON(response);
      let m;
      if (source === "crossref") m = crossrefAuthorMetadata(raw.message || {});
      else {
        const records = all(raw.resultList?.result).filter((r) =>
          validDoi
            ? normalizeDoi(r.doi) === doi
            : String(r.pmid || r.id) === pmid && r.source === "MED",
        );
        if (records.length !== 1)
          throw Error(
            records.length
              ? "ambiguous_same_doi_records"
              : "metadata_not_found",
          );
        m = europeAuthorMetadata(records[0]);
      }
      corroborateMetadata(work, m);
      attempts.push({ source, status: 200 });
      if (
        !partial ||
        m.authors.filter((a) => a.affiliations.length).length >
          partial.authors.filter((a) => a.affiliations.length).length
      )
        partial = m;
      if (
        m.authors.every(
          (a) => hasExpandedGivenName(a.name) && a.affiliations.length,
        )
      )
        return { metadata: m, attempts };
    } catch (e) {
      attempts.push({
        source,
        reason:
          e.name === "TimeoutError"
            ? "metadata_timeout"
            : String(e.message).slice(0, 160),
      });
    }
  }
  return {
    metadata: partial,
    attempts,
    reason: partial ? null : "no_corroborated_metadata",
  };
}

export function buildCoauthorMetadataPlan(db, work, metadata) {
  corroborateMetadata(work, metadata);
  if (
    db
      .prepare(
        "SELECT 1 FROM semantic_version_decisions WHERE (preprint_id=? OR journal_id=?) AND status='complete'",
      )
      .get(work.id, work.id)
  )
    throw Error("semantic_bound_author_list");
  const before = JSON.parse(work.authors);
  if (before.length !== metadata.authors.length)
    throw Error("author_count_conflict");
  const reviews = new Map(
    db
      .prepare("SELECT * FROM identity_reviews WHERE work_id=?")
      .all(work.id)
      .map((r) => [r.position, r]),
  );
  const mapping = [];
  const same = (a, b) =>
    normalizeName(a.name) === normalizeName(b.name) ||
    compatiblePrintedName(a.name, b.name);
  for (const a of before) {
    const candidates = metadata.authors
      .map((b, i) => (same(a, b) ? i : -1))
      .filter((i) => i >= 0);
    if (candidates.length !== 1) throw Error("ambiguous_author_alignment");
    const i = candidates[0],
      b = metadata.authors[i];
    if (before.filter((c) => same(c, b)).length !== 1 || mapping.includes(i))
      throw Error("ambiguous_author_alignment");
    const oldId = normalizeOrcid(a.orcid),
      newId = normalizeOrcid(b.orcid);
    if (oldId && newId && oldId !== newId) throw Error("author_orcid_conflict");
    mapping.push(i);
  }
  const counts = {
    namesExpanded: 0,
    affiliationsAdded: 0,
    orcidsAdded: 0,
    protectedReviews: reviews.size,
  };
  const authors = before.map((a, position) => {
    const b = metadata.authors[mapping[position]],
      review = reviews.get(position);
    // Keep author positions and review name/ORCID fingerprints unchanged.
    const name = review
      ? a.name
      : hasExpandedGivenName(b.name) && !hasExpandedGivenName(a.name)
        ? b.name
        : a.name;
    const orcid = review
      ? a.orcid || null
      : normalizeOrcid(a.orcid) || normalizeOrcid(b.orcid);
    const affiliations = [
      ...new Set([...(a.affiliations || []), ...(b.affiliations || [])]),
    ];
    const keys = normalizeOrcid(b.orcid)
      ? db
          .prepare(
            "SELECT DISTINCT person_id FROM person_identity_keys WHERE kind='orcid' AND value=?",
          )
          .all(normalizeOrcid(b.orcid))
      : [];
    if (
      keys.length > 1 ||
      (review?.decision === "verified" &&
        keys.some((k) => k.person_id !== review.person_id))
    )
      throw Error("directory_identifier_conflict");
    if (keys.length === 1) {
      const names = db
        .prepare("SELECT name FROM aliases WHERE person_id=?")
        .all(keys[0].person_id);
      const person = db
        .prepare("SELECT name FROM people WHERE id=?")
        .get(keys[0].person_id);
      if (
        !matchesSourcedPublicationName(db, keys[0].person_id, b.name) &&
        (!names.some((n) => compatiblePrintedName(b.name, n.name)) ||
          (person && !compatiblePrintedName(b.name, person.name)))
      )
        throw Error("directory_identifier_name_conflict");
    }
    counts.namesExpanded += Number(name !== a.name);
    counts.affiliationsAdded +=
      affiliations.length - (a.affiliations || []).length;
    counts.orcidsAdded += Number(!normalizeOrcid(a.orcid) && !!orcid);
    return { ...a, name, orcid, affiliations };
  });
  return {
    rule: COAUTHOR_RULE,
    id: work.id,
    beforeHash: authorMetadataHash(work),
    authors,
    metadata,
    counts,
    changed: JSON.stringify(authors) !== work.authors,
  };
}

export function applyCoauthorMetadataPlan(db, plan) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const work = db.prepare("SELECT * FROM works WHERE id=?").get(plan.id);
    if (!work || authorMetadataHash(work) !== plan.beforeHash)
      throw Error("stale_coauthor_metadata_plan");
    // Recheck exclusions/review bindings/source alignment at the write boundary.
    const fresh = buildCoauthorMetadataPlan(db, work, plan.metadata);
    if (!fresh.changed) {
      db.exec("COMMIT");
      return { changed: false };
    }
    const raw = JSON.stringify({
      rule: COAUTHOR_RULE,
      ...plan.metadata,
      recovery: {
        beforeAuthors: work.authors,
        beforeUpdatedAt: work.updated_at,
        beforeAuthorships: db
          .prepare(
            "SELECT * FROM authorships WHERE work_id=? ORDER BY position",
          )
          .all(work.id),
        beforeReviews: db
          .prepare("SELECT * FROM identity_reviews WHERE work_id=?")
          .all(work.id),
        beforeBindings: db
          .prepare("SELECT * FROM identity_review_bindings WHERE work_id=?")
          .all(work.id),
        beforeScope:
          db
            .prepare("SELECT * FROM library_scope WHERE work_id=?")
            .get(work.id) || null,
      },
    });
    db.prepare("INSERT OR IGNORE INTO observations VALUES (?,?,?,?,?,?,?)").run(
      digest(`${plan.id}:${raw}`),
      plan.id,
      plan.metadata.source,
      plan.metadata.doi,
      "Same-DOI author metadata only",
      new Date().toISOString(),
      raw,
    );
    db.prepare(
      "UPDATE works SET authors=?,updated_at=CURRENT_TIMESTAMP WHERE id=?",
    ).run(JSON.stringify(fresh.authors), plan.id);
    indexAuthors(db, plan.id, fresh.authors);
    refreshWorkScope(db, plan.id);
    db.exec("COMMIT");
    return { changed: true, ...fresh.counts };
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export function initCoauthorJobs(db) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS coauthor_metadata_jobs(work_id TEXT PRIMARY KEY REFERENCES works(id),status TEXT NOT NULL,last_attempt_at TEXT,retry_at TEXT,source_hash TEXT,reason TEXT)",
  );
}
export function enqueueCoauthorMetadata(db, workIds) {
  const get = db.prepare("SELECT * FROM works WHERE id=?"),
    insert = db.prepare(
      "INSERT OR IGNORE INTO coauthor_metadata_jobs(work_id,status) VALUES (?,'pending')",
    );
  for (const id of workIds) {
    const w = get.get(id);
    if (w?.doi && needsCoauthorMetadata(w)) insert.run(id);
  }
}
export function assertCoauthorStorage(
  root = path.resolve(process.env.DATA_DIR || "data"),
  statfs = statfsSync,
) {
  const space = statfs(root);
  if (Number(space.bavail) * Number(space.bsize) < METADATA_RESERVE_BYTES)
    throw Error(
      "Metadata storage reserve below 2 GB; coauthor enrichment paused",
    );
}
export async function runCoauthorEnrichment(
  db,
  {
    limit = 20,
    fetchMetadata = fetchCoauthorMetadata,
    checkStorage = assertCoauthorStorage,
    now = new Date(),
    workIds = null,
    renewLease = () => {},
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    maxRuntimeMs = 120000,
  } = {},
) {
  // No fetching, queue updates or source writes while below the same reserve.
  try {
    checkStorage();
  } catch (e) {
    return {
      status: "storage_blocked",
      attempted: 0,
      changed: 0,
      failures: [],
      reason: e.message,
    };
  }
  if (workIds) enqueueCoauthorMetadata(db, workIds);
  const rows = db
    .prepare(
      "SELECT j.work_id FROM coauthor_metadata_jobs j JOIN works w ON w.id=j.work_id WHERE w.review_status!='excluded' AND (j.status='pending' OR j.retry_at<=?) ORDER BY CASE j.status WHEN 'pending' THEN 0 ELSE 1 END,j.work_id LIMIT ?",
    )
    .all(now.toISOString(), Math.max(0, Math.min(100, limit)));
  const result = {
    status: "complete",
    attempted: 0,
    changed: 0,
    failures: [],
    workIds: [],
  };
  const started = performance.now();
  for (const row of rows) {
    if (performance.now() - started >= maxRuntimeMs)
      return { ...result, status: "time_budget_reached" };
    renewLease();
    try {
      checkStorage();
    } catch (e) {
      return { ...result, status: "storage_blocked", reason: e.message };
    }
    const work = db.prepare("SELECT * FROM works WHERE id=?").get(row.work_id);
    result.attempted++;
    let reason = null,
      status = "unresolved",
      sourceHash = null,
      retryMs = 7 * 86400000;
    let attempts = [];
    try {
      const found = await fetchMetadata(work);
      attempts = found.attempts || [];
      if (!found.metadata) throw Error(found.reason || "metadata_unavailable");
      const plan = buildCoauthorMetadataPlan(db, work, found.metadata);
      checkStorage();
      const applied = applyCoauthorMetadataPlan(db, plan);
      result.changed += Number(applied.changed);
      if (applied.changed) result.workIds.push(work.id);
      sourceHash = digest(found.metadata);
      status = needsCoauthorMetadata({
        ...work,
        authors: JSON.stringify(plan.authors),
      })
        ? "partial"
        : "complete";
      reason =
        status === "partial" ? "some_author_metadata_still_missing" : null;
      retryMs = status === "complete" ? 30 * 86400000 : 7 * 86400000;
    } catch (e) {
      reason = e.message;
      result.failures.push({ id: work.id, reason });
    }
    // A space drop after a response must not sneak in even a job-state write.
    try {
      checkStorage();
    } catch (e) {
      return { ...result, status: "storage_blocked", reason: e.message };
    }
    for (const attempt of attempts) {
      const value = attempt.retryAfter;
      if (value) {
        const delay = /^\d+$/.test(value)
          ? Number(value) * 1000
          : Date.parse(value) - now.getTime();
        if (Number.isFinite(delay) && delay > retryMs) retryMs = delay;
      }
    }
    db.prepare(
      "UPDATE coauthor_metadata_jobs SET status=?,last_attempt_at=?,retry_at=?,source_hash=?,reason=? WHERE work_id=?",
    ).run(
      status,
      now.toISOString(),
      new Date(now.getTime() + retryMs).toISOString(),
      sourceHash,
      reason ? JSON.stringify({ reason, attempts }) : null,
      work.id,
    );
    await sleep(500);
  }
  return {
    ...result,
    status: result.failures.length ? "partial_failure" : "complete",
  };
}

export function authorResolutionCoverage(
  db,
  { workIds = null, canonicalOnly = false, fromYear = null } = {},
) {
  if (fromYear !== null && (!Number.isInteger(fromYear) || fromYear < 1900))
    throw Error("A valid publication year is required");
  const knownRoles = new Set([
    ...Object.keys(CLUSTER_LABELS),
    "alumni",
    "dir_alumni",
  ]);
  const out = {
    works: 0,
    authors: 0,
    verifiedDirectory: 0,
    knownRole: 0,
    affiliationOnly: 0,
    reportedOtherInstitution: 0,
    unresolved: 0,
    staleOrRejected: 0,
    missingAffiliations: 0,
    initialOnly: 0,
    nichdAffiliated: 0,
  };
  for (const w of db
    .prepare(
      `SELECT w.id,w.authors,w.year FROM works w WHERE w.review_status!='excluded'
      ${canonicalOnly ? "AND NOT EXISTS(SELECT 1 FROM paper_families f WHERE f.work_id=w.id AND f.canonical_work_id!=w.id)" : ""}`,
    )
    .iterate()) {
    if (workIds && !workIds.has(w.id)) continue;
    if (fromYear !== null && (!Number.isInteger(w.year) || w.year < fromYear))
      continue;
    out.works++;
    const states = new Map(
      db
        .prepare("SELECT * FROM authorships WHERE work_id=?")
        .all(w.id)
        .map((a) => [a.position, a]),
    );
    JSON.parse(w.authors).forEach((a, i) => {
      out.authors++;
      const s = states.get(i);
      const aff = a.affiliations || [];
      if (!aff.length) out.missingAffiliations++;
      if (!hasExpandedGivenName(a.name)) out.initialOnly++;
      if (aff.some(isNichdAffiliation)) out.nichdAffiliated++;
      if (s?.identity_status === "verified") {
        out.verifiedDirectory++;
        if (knownRoles.has(s.role)) out.knownRole++;
      } else if (aff.some(isNichdAffiliation)) out.affiliationOnly++;
      else if (aff.length) out.reportedOtherInstitution++;
      else out.unresolved++;
      if (s && ["rejected", "review_stale"].includes(s.identity_status))
        out.staleOrRejected++;
    });
  }
  return out;
}

const identitySnapshot = (db, w) => ({
  authors: w.authors,
  resolved: JSON.parse(w.authors).map((a, position) => {
    const d = identifyAuthor(db, w.id, position, a);
    return {
      personId: d.personId,
      status: d.status,
      role: d.role,
      roleAsOf: d.roleAsOf,
    };
  }),
  indexed: db
    .prepare("SELECT * FROM authorships WHERE work_id=? ORDER BY position")
    .all(w.id),
  reviews: db
    .prepare("SELECT * FROM identity_reviews WHERE work_id=? ORDER BY position")
    .all(w.id),
  bindings: db
    .prepare(
      "SELECT * FROM identity_review_bindings WHERE work_id=? ORDER BY position",
    )
    .all(w.id),
});
export function buildCorroboratedIdentityRepair(db, { limit = 100 } = {}) {
  const rolePlan = buildRoleReviewPlan(db);
  const ids = new Set(rolePlan.plan.map((p) => p.workId));
  let identifierAssignments = 0;
  const withheld = [];
  for (const w of db
    .prepare("SELECT id,authors FROM works WHERE review_status!='excluded'")
    .iterate()) {
    const old = new Map(
      db
        .prepare("SELECT * FROM authorships WHERE work_id=?")
        .all(w.id)
        .map((a) => [a.position, a]),
    );
    for (const [position, a] of JSON.parse(w.authors).entries()) {
      const before = old.get(position),
        after = identifyAuthor(db, w.id, position, a);
      if (
        before?.identity_status === "verified" &&
        (after.status !== "verified" || before.person_id !== after.personId)
      ) {
        withheld.push({
          id: w.id,
          position,
          reason: "existing_verified_identity_would_change",
        });
        ids.delete(w.id);
        continue;
      }
      if (
        after.status === "verified" &&
        (before?.identity_status !== "verified" ||
          before.person_id !== after.personId ||
          before.role !== after.role)
      ) {
        ids.add(w.id);
        identifierAssignments++;
      }
    }
  }
  for (const item of withheld) ids.delete(item.id);
  const selected = [...ids].sort().slice(0, Math.max(0, Math.min(1000, limit)));
  const works = selected.map((id) => {
    const w = db.prepare("SELECT id,authors FROM works WHERE id=?").get(id);
    return { id, beforeHash: digest(identitySnapshot(db, w)) };
  });
  return {
    rule: "corroborated-cached-identity-repair-v1",
    candidateWorks: ids.size,
    identifierAssignments,
    sourceBackedRoleAssignments: rolePlan.plan.length,
    withheld,
    works,
    roles: {
      ...rolePlan,
      plan: rolePlan.plan.filter((p) => selected.includes(p.workId)),
    },
  };
}
export function applyCorroboratedIdentityRepair(db, plan) {
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const item of plan.works) {
      const w = db.prepare("SELECT * FROM works WHERE id=?").get(item.id);
      if (
        !w ||
        w.review_status === "excluded" ||
        digest(identitySnapshot(db, w)) !== item.beforeHash
      )
        throw Error("stale_identity_repair_plan");
      const recovery = identitySnapshot(db, w);
      const raw = JSON.stringify({ rule: plan.rule, recovery });
      db.prepare(
        "INSERT OR IGNORE INTO observations VALUES (?,?,?,?,?,?,?)",
      ).run(
        digest(`${w.id}:${raw}`),
        w.id,
        "corroborated-identity-repair",
        w.id,
        "Cached identifier/source evidence; no network",
        new Date().toISOString(),
        raw,
      );
    }
    const roles = applyRoleReviewPlan(db, plan.roles, { transaction: false });
    for (const item of plan.works) {
      const w = db.prepare("SELECT authors FROM works WHERE id=?").get(item.id);
      indexAuthors(db, item.id, JSON.parse(w.authors));
      refreshWorkScope(db, item.id);
    }
    reconcileVisibleCanonicals(
      db,
      plan.works.map((w) => w.id),
    );
    db.exec("COMMIT");
    return { works: plan.works.length, roleReviews: roles.reviewed };
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

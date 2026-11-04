import { randomUUID } from "node:crypto";
import {
  digest,
  cleanText,
  isNichdAffiliation,
  normalizeOrcid,
} from "./metadata-utils.mjs";
import { identifyAuthor, authorFingerprint } from "./knowledge.mjs";
import {
  cachedDirectoryNameMatcher,
  hasExpandedGivenName,
} from "./author-names.mjs";
import { directoryRevision, recordResolutionEvent } from "./identity-state.mjs";
import { REVIEW_PRIORITY_SQL, reviewPriorityCounts } from "./review-triage.mjs";
import {
  resolveAffiliatedDirectoryName,
  directoryResolutionEnabled,
  DIRECTORY_RESOLUTION_RULE,
} from "./directory-resolution.mjs";
import { publicationIdentifierCandidates } from "./public-identifiers.mjs";
import { fetchPubmedIdentityMetadata } from "./identity-metadata.mjs";
import {
  fetchCoauthorMetadata,
  corroborateMetadata,
  assertCoauthorStorage,
} from "./coauthor-metadata.mjs";
import {
  alignIdentityMetadata,
  buildInitialIdentityPlan,
  applyInitialIdentityPlan,
  cachedIdentityMetadata,
} from "./review-initial-identities.mjs";
import { refreshWorkScope } from "./library-policy.mjs";
import {
  enqueueDirectoryEvidence,
  collectDirectoryEvidence,
} from "./identity-directory.mjs";
import {
  enqueueSupplementalIdentityMetadata,
  collectSupplementalIdentityMetadata,
} from "./supplemental-identity-metadata.mjs";

export const IDENTITY_WORKFLOW_RULE = "complete-author-resolution-workflow-v1";
export const IDENTITY_STATUS_LABELS = {
  verified_directory: "Directory identity linked",
  verified_role_unknown: "Identity linked; cluster unassigned",
  needs_metadata: "Metadata evidence queued",
  needs_directory_context: "Directory context missing",
  needs_directory_history: "Historical directory evidence needed",
  needs_affiliation_evidence: "Individual affiliation missing",
  needs_identity_review: "Identity evidence needs review",
  blocked_review: "Prior review needs attention",
  blocked_identifier: "Conflicting identifiers",
  blocked_duplicate: "Repeated author in source",
  source_other_affiliation: "Other affiliation reported",
  source_incomplete: "Publication identifier missing",
  excluded: "Publication withheld",
  stale_source: "Source changed",
};
const knownStatuses = new Set(Object.keys(IDENTITY_STATUS_LABELS));
const metaHash = (w) =>
  digest({ doi: w.doi, pmid: w.pmid, title: w.title, authors: w.authors });
const activeWorkQuery =
  "SELECT w.* FROM works w WHERE w.review_status!='excluded'";
const clock = (now) => new Date(now || Date.now()).toISOString();

function classify(db, w, position, a, indexed) {
  const identity = identifyAuthor(db, w.id, position, a);
  const candidates = hasExpandedGivenName(a.name)
    ? cachedDirectoryNameMatcher(db)(a.name).map((x) => x.person_id)
    : [];
  const affiliated = (a.affiliations || []).some(isNichdAffiliation);
  const metadata = db
    .prepare(
      "SELECT status,reason,last_attempt_at,retry_at,attempts FROM identity_metadata_jobs WHERE work_id=?",
    )
    .get(w.id);
  const captured = metadata?.status === "complete";
  const evidence = {
    identityStatus: identity.status,
    role: identity.role,
    roleAsOf: identity.roleAsOf,
    orcid: normalizeOrcid(a.orcid),
    affiliationReported: affiliated,
    fingerprint: authorFingerprint(a),
    metadata: metadata || null,
    supplementalMetadata: db
      .prepare(
        "SELECT provider,status,reason,last_attempt_at,retry_at FROM identity_supplement_jobs WHERE work_id=? ORDER BY provider",
      )
      .all(w.id),
  };
  const base = {
    personId: identity.personId || null,
    candidates,
    evidence,
    identity,
  };
  const sourceConflict = db
    .prepare(
      "SELECT 1 FROM identity_source_conflicts WHERE work_id=? AND position=? AND source_hash=? AND active=1",
    )
    .get(w.id, position, digest(a));
  if (sourceConflict && !["rejected", "review_stale"].includes(identity.status))
    return {
      ...base,
      status:
        identity.status === "verified"
          ? "needs_identity_review"
          : "blocked_identifier",
      reason:
        identity.status === "verified"
          ? "verified_binding_has_source_identifier_conflict"
          : "conflicting_primary_metadata",
    };
  if (identity.status === "verified")
    return {
      ...base,
      status:
        identity.role === "unknown"
          ? "verified_role_unknown"
          : "verified_directory",
      reason:
        identity.role === "unknown"
          ? "directory_role_or_status_unavailable"
          : "corroborated_directory_identity",
    };
  if (["rejected", "review_stale"].includes(identity.status))
    return {
      ...base,
      status: "blocked_review",
      reason:
        identity.status === "rejected"
          ? "curator_rejected_match"
          : "review_does_not_bind_current_author",
    };
  if (metadata?.status === "conflict")
    return {
      ...base,
      status: "needs_identity_review",
      reason: metadata.reason || "source_metadata_conflict",
    };
  if (publicationIdentifierCandidates(db, a).size > 1)
    return {
      ...base,
      status: "blocked_identifier",
      reason: "identifier_has_multiple_directory_owners",
    };
  if (affiliated && hasExpandedGivenName(a.name)) {
    const named = resolveAffiliatedDirectoryName(db, w.id, position, a);
    if (named.reason === "conflicting_publication_identifier")
      return { ...base, status: "blocked_identifier", reason: named.reason };
    if (named.reason === "repeated_person_on_work")
      return { ...base, status: "blocked_duplicate", reason: named.reason };
    if (candidates.length > 1)
      return {
        ...base,
        status: "needs_identity_review",
        reason: "ambiguous_directory_name",
      };
    if (
      candidates.length === 1 &&
      !db.prepare("SELECT 1 FROM people WHERE id=?").get(candidates[0])
    )
      return {
        ...base,
        status: "needs_directory_context",
        reason: "matching_guard_record_not_imported",
      };
    if (named.reason === "directory_identity_unconfirmed")
      return {
        ...base,
        status: "needs_identity_review",
        reason: "directory_record_has_no_confirmed_username",
      };
    if (!candidates.length)
      return {
        ...base,
        status:
          captured || evidence.orcid
            ? "needs_directory_history"
            : "needs_metadata",
        reason:
          captured || evidence.orcid
            ? "no_supported_directory_record"
            : "primary_author_identifier_not_captured",
      };
    return { ...base, status: "needs_identity_review", reason: named.reason };
  }
  if (affiliated)
    return {
      ...base,
      status: captured ? "needs_directory_history" : "needs_metadata",
      reason: captured
        ? "expanded_name_or_linked_identifier_unavailable"
        : "initials_need_independent_metadata",
    };
  if (
    !(a.affiliations || []).some((x) => String(x).trim()) ||
    candidates.length
  )
    return {
      ...base,
      status: captured ? "needs_affiliation_evidence" : "needs_metadata",
      reason: captured
        ? "primary_metadata_did_not_corroborate_identity"
        : "individual_affiliation_or_identifier_missing",
    };
  if (indexed?.identity_status === "verified")
    return {
      ...base,
      status: "needs_identity_review",
      reason: "existing_indexed_identity_not_reproduced",
    };
  return {
    ...base,
    status: "source_other_affiliation",
    reason: "source_reports_other_affiliation_without_directory_identity",
  };
}

function saveCase(db, w, position, a, decision, at, revision) {
  const sourceHash = digest(a),
    before = db
      .prepare(
        "SELECT * FROM author_resolution_cases WHERE work_id=? AND position=?",
      )
      .get(w.id, position);
  const row = {
    sourceHash,
    revision,
    status: decision.status,
    reason: decision.reason,
    personId: decision.personId,
    candidates: decision.candidates,
    evidence: decision.evidence,
    active: 1,
  };
  if (!knownStatuses.has(row.status))
    throw Error("Unknown identity resolution state");
  const prior = before
    ? {
        sourceHash: before.source_hash,
        revision: before.directory_revision,
        status: before.status,
        reason: before.reason,
        personId: before.person_id,
        candidates: JSON.parse(before.candidates_json),
        evidence: JSON.parse(before.evidence_json),
        active: before.active,
      }
    : null;
  if (digest(prior) !== digest(row) || before?.active !== 1) {
    recordResolutionEvent(db, {
      id: digest({
        rule: IDENTITY_WORKFLOW_RULE,
        workId: w.id,
        position,
        row,
        previous: prior,
      }),
      workId: w.id,
      position,
      sourceHash,
      revision,
      event: "resolution_state",
      previous: prior,
      result: row,
      at,
    });
    db.prepare(
      `INSERT INTO author_resolution_cases VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(work_id,position) DO UPDATE SET source_hash=excluded.source_hash,directory_revision=excluded.directory_revision,status=excluded.status,reason=excluded.reason,person_id=excluded.person_id,candidates_json=excluded.candidates_json,evidence_json=excluded.evidence_json,active=1,updated_at=excluded.updated_at`,
    ).run(
      w.id,
      position,
      sourceHash,
      revision,
      row.status,
      row.reason,
      row.personId,
      JSON.stringify(row.candidates),
      JSON.stringify(row.evidence),
      1,
      before?.first_seen || at,
      at,
    );
  }
  return !before || digest(prior) !== digest(row);
}

function reconcileIndex(db, w, position, a, old, identity, at, revision) {
  if (!old) return false;
  const rawChanged =
    old.name !== cleanText(a.name) ||
    normalizeOrcid(old.orcid) !== normalizeOrcid(a.orcid) ||
    old.affiliations !== JSON.stringify(a.affiliations || []);
  const supported = identity.status === "verified";
  const stale = identity.status === "review_stale";
  const staleAutomatic =
    old.identity_status === "verified" &&
    old.basis?.startsWith(DIRECTORY_RESOLUTION_RULE) &&
    !supported;
  if (!supported && !stale && !rawChanged && !staleAutomatic) return false;
  if (
    old.identity_status === "verified" &&
    supported &&
    old.person_id !== identity.personId &&
    !rawChanged
  )
    throw Error(
      "Existing verified identity would change without a source or curator decision change",
    );
  const next = {
    author_id: supported
      ? `person:${identity.personId}`
      : normalizeOrcid(a.orcid)
        ? `orcid:${normalizeOrcid(a.orcid)}`
        : `occurrence:${w.id}:${position}:${authorFingerprint(a).slice(0, 10)}`,
    person_id: supported ? identity.personId : null,
    name: cleanText(a.name),
    orcid: normalizeOrcid(a.orcid),
    affiliations: JSON.stringify(a.affiliations || []),
    identity_status: identity.status,
    basis: identity.basis,
    role: identity.role,
    role_as_of: identity.roleAsOf,
  };
  if (Object.entries(next).every(([k, v]) => old[k] === v)) return false;
  recordResolutionEvent(db, {
    id: digest({
      rule: IDENTITY_WORKFLOW_RULE,
      event: "index_resolution",
      workId: w.id,
      position,
      sourceHash: digest(a),
      old,
      next,
    }),
    workId: w.id,
    position,
    sourceHash: digest(a),
    revision,
    event: "index_resolution",
    previous: old,
    result: next,
    at,
  });
  db.prepare(
    "INSERT OR IGNORE INTO research_authors(id,name,orcid) VALUES (?,?,?)",
  ).run(next.author_id, next.name, next.orcid);
  db.prepare(
    "UPDATE authorships SET author_id=?,person_id=?,name=?,orcid=?,affiliations=?,identity_status=?,basis=?,role=?,role_as_of=? WHERE work_id=? AND position=?",
  ).run(...Object.values(next), w.id, position);
  return true;
}

export function syncIdentityInventory(
  db,
  { workIds = null, reconcile = false, now, transaction = true } = {},
) {
  refreshIdentitySourceConflicts(db, { workIds, now });
  const at = clock(now),
    ids = workIds ? [...workIds] : [],
    rows = db
      .prepare(
        activeWorkQuery +
          (workIds
            ? ` AND w.id IN (${ids.map(() => "?").join(",") || "NULL"})`
            : "") +
          " ORDER BY w.id",
      )
      .all(...ids);
  const report = {
    works: 0,
    appearances: 0,
    changedCases: 0,
    indexedRepairs: 0,
    rule: IDENTITY_WORKFLOW_RULE,
  };
  const metadataChanged = new Set();
  for (let start = 0; start < rows.length; start += 50) {
    if (transaction) db.exec("BEGIN IMMEDIATE");
    try {
      const revision = directoryRevision(db) || 0;
      for (const w of rows.slice(start, start + 50)) {
        const current = db
          .prepare("SELECT authors,review_status FROM works WHERE id=?")
          .get(w.id);
        if (
          !current ||
          current.authors !== w.authors ||
          current.review_status === "excluded"
        )
          continue;
        const authors = JSON.parse(w.authors);
        let needsMetadata = !authors.length,
          repaired = false;
        report.works++;
        for (const [position, a] of authors.entries()) {
          const old = db
            .prepare("SELECT * FROM authorships WHERE work_id=? AND position=?")
            .get(w.id, position);
          const decision = classify(db, w, position, a, old);
          if (decision.status === "needs_metadata" && !(w.doi || w.pmid)) {
            decision.status = "source_incomplete";
            decision.reason =
              "no_retrievable_doi_or_pmid; directory evidence can still be checked";
          }
          report.appearances++;
          if (
            reconcile &&
            reconcileIndex(
              db,
              w,
              position,
              a,
              old,
              decision.identity,
              at,
              revision,
            )
          ) {
            report.indexedRepairs++;
            repaired = true;
          }
          report.changedCases += Number(
            saveCase(db, w, position, a, decision, at, revision),
          );
          needsMetadata ||= decision.status === "needs_metadata";
        }
        if (!authors.length)
          saveCase(
            db,
            w,
            -1,
            { name: "", affiliations: [] },
            {
              status: w.doi || w.pmid ? "needs_metadata" : "source_incomplete",
              reason:
                w.doi || w.pmid
                  ? "source_has_no_named_authors"
                  : "source_has_no_named_authors_or_retrievable_identifier",
              personId: null,
              candidates: [],
              evidence: {},
            },
            at,
            revision,
          );
        db.prepare(
          "UPDATE author_resolution_cases SET active=0,updated_at=? WHERE work_id=? AND position>=?",
        ).run(at, w.id, authors.length);
        if (needsMetadata && (w.doi || w.pmid)) {
          const hash = metaHash(w),
            prior = db
              .prepare(
                "SELECT source_hash FROM identity_metadata_jobs WHERE work_id=?",
              )
              .get(w.id);
          if (!prior || prior.source_hash !== hash) {
            db.prepare(
              `INSERT INTO identity_metadata_jobs(work_id,source_hash,status) VALUES (?,?,'pending')
              ON CONFLICT(work_id) DO UPDATE SET source_hash=excluded.source_hash,status='pending',attempts=0,last_attempt_at=NULL,retry_at=NULL,reason=NULL,last_result_hash=NULL`,
            ).run(w.id, hash);
            metadataChanged.add(w.id);
          }
        }
        if (repaired) refreshWorkScope(db, w.id);
        db.prepare("DELETE FROM identity_resolution_dirty WHERE work_id=?").run(
          w.id,
        );
      }
      if (transaction) db.exec("COMMIT");
    } catch (error) {
      if (transaction) db.exec("ROLLBACK");
      throw error;
    }
  }
  if (!workIds)
    db.prepare(
      "UPDATE author_resolution_cases SET active=0 WHERE work_id IN (SELECT id FROM works WHERE review_status='excluded')",
    ).run();
  return { ...report, metadataEnqueued: metadataChanged.size };
}

// Keep current provider contradictions separate from immutable observation history.
// Only aligned front matter can block an occurrence; citation-list mismatches
// are surfaced by the metadata job and never transplanted onto an author.
export function refreshIdentitySourceConflicts(
  db,
  { workIds = null, now } = {},
) {
  const at = clock(now),
    groups = new Map();
  for (const row of cachedIdentityMetadata(db, { workIds })) {
    const w = db
      .prepare("SELECT * FROM works WHERE id=? AND review_status!='excluded'")
      .get(row.workId);
    if (!w) continue;
    let aligned;
    try {
      aligned = alignIdentityMetadata(w, row.metadata, {
        allowIdentifierConflict: true,
      });
    } catch {
      continue;
    }
    const source = JSON.parse(w.authors);
    for (const [position, a] of source.entries()) {
      const b = aligned[position] || row.metadata.authors?.[position];
      const key = `${w.id}:${position}`;
      if (!groups.has(key))
        groups.set(key, {
          workId: w.id,
          position,
          a,
          orcids: new Set([normalizeOrcid(a.orcid)].filter(Boolean)),
          sources: [],
        });
      const g = groups.get(key),
        id = normalizeOrcid(b?.orcid);
      if (id) {
        g.orcids.add(id);
        g.sources.push({ source: row.metadata.source, orcid: id });
      }
    }
  }
  let count = 0;
  for (const g of groups.values()) {
    const previous = db
      .prepare(
        "SELECT * FROM identity_source_conflicts WHERE work_id=? AND position=?",
      )
      .get(g.workId, g.position);
    const active = Number(g.orcids.size > 1),
      detail = { orcids: [...g.orcids].sort(), sources: g.sources },
      hash = digest(detail);
    if (
      previous?.evidence_hash === hash &&
      previous.active === active &&
      previous.source_hash === digest(g.a)
    )
      continue;
    if (!active && !previous) continue;
    db.prepare(
      "INSERT INTO identity_source_conflicts VALUES (?,?,?,?,?,?,?) ON CONFLICT(work_id,position) DO UPDATE SET source_hash=excluded.source_hash,evidence_hash=excluded.evidence_hash,detail_json=excluded.detail_json,active=excluded.active,observed_at=excluded.observed_at",
    ).run(
      g.workId,
      g.position,
      digest(g.a),
      hash,
      JSON.stringify(detail),
      active,
      at,
    );
    recordResolutionEvent(db, {
      id: digest({
        event: "source_identifier_conflict",
        g: { workId: g.workId, position: g.position },
        hash,
        active,
        previous,
      }),
      workId: g.workId,
      position: g.position,
      sourceHash: digest(g.a),
      revision: directoryRevision(db) || 0,
      event: "source_identifier_conflict",
      previous,
      result: { ...detail, active },
      at,
    });
    count++;
  }
  return { changed: count };
}

export function identityResolutionSummary(db, { fromYear = null } = {}) {
  const params = fromYear === null ? [] : [fromYear];
  const filter = fromYear === null ? "" : " AND w.year>=?";
  const rows = db
    .prepare(
      `SELECT c.status,count(*) appearances,count(DISTINCT coalesce(f.canonical_work_id,w.id)) papers
    FROM author_resolution_cases c JOIN works w ON w.id=c.work_id LEFT JOIN paper_families f ON f.work_id=w.id
    WHERE c.active=1 AND w.review_status!='excluded' AND c.position>=0${filter} GROUP BY c.status`,
    )
    .all(...params);
  const source = db
    .prepare(
      `SELECT count(*) versions,coalesce(sum(json_array_length(authors)),0) appearances FROM works w WHERE review_status!='excluded'${filter}`,
    )
    .get(...params);
  const inventoried = rows.reduce((n, r) => n + r.appearances, 0);
  return {
    rule: IDENTITY_WORKFLOW_RULE,
    fromYear,
    source,
    inventoriedAppearances: inventoried,
    missingInventoryAppearances: source.appearances - inventoried,
    statuses: rows,
    directoryRevision: directoryRevision(db),
    staleDirectoryCases: db
      .prepare(
        `SELECT count(*) n FROM author_resolution_cases c JOIN works w ON w.id=c.work_id WHERE c.active=1 AND c.directory_revision!=?${filter}`,
      )
      .get(directoryRevision(db) || 0, ...params).n,
    metadataJobs: db
      .prepare(
        "SELECT status,count(*) n FROM identity_metadata_jobs GROUP BY status",
      )
      .all(),
    supplementalMetadataJobs: db
      .prepare(
        "SELECT provider,status,count(*) n FROM identity_supplement_jobs GROUP BY provider,status",
      )
      .all(),
  };
}

export function identityResolutionQueue(
  db,
  { fromYear = 2025, status = null, triage = "all", limit = 30, offset = 0 } = {},
) {
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !Number.isInteger(offset) ||
    offset < 0
  )
    throw Error("Invalid identity queue bounds");
  if (status && !knownStatuses.has(status))
    throw Error("Unknown identity status");
  if (!["all","attention","evidence","roles"].includes(triage))
    throw Error("Unknown review priority");
  const params = [],
    where = [
      "c.active=1",
      "w.review_status!='excluded'",
      "c.status NOT IN ('verified_directory','source_other_affiliation')",
    ];
  if (fromYear !== null) {
    if (!Number.isInteger(fromYear) || fromYear < 1900)
      throw Error("Invalid publication year");
    where.push("w.year>=?");
    params.push(fromYear);
  }
  if (status) {
    where.push("c.status=?");
    params.push(status);
  }
  if (triage !== "all") {
    where.push(`(${REVIEW_PRIORITY_SQL})=?`);
    params.push(triage);
  }
  const sql = `FROM author_resolution_cases c JOIN works w ON w.id=c.work_id WHERE ${where.join(" AND ")}`;
  const total = db.prepare(`SELECT count(*) n ${sql}`).get(...params).n;
  const rows = db
    .prepare(
      `SELECT c.*,w.title,w.doi,w.pmid,w.year,w.authors ${sql} ORDER BY w.year DESC,w.published DESC,c.work_id,c.position LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset);
  const items = rows.map((r) => {
    const author = JSON.parse(r.authors)[r.position] || {
      name: "Source author list missing",
      affiliations: [],
    };
    return {
      workId: r.work_id,
      position: r.position,
      title: r.title,
      doi: r.doi,
      pmid: r.pmid,
      year: r.year,
      author,
      status: r.status,
      label: IDENTITY_STATUS_LABELS[r.status],
      reason: r.reason,
      sourceHash: r.source_hash,
      fingerprint: authorFingerprint(author),
      updatedAt: r.updated_at,
      evidence: JSON.parse(r.evidence_json),
      candidates: JSON.parse(r.candidates_json).map((id) => {
        const p = db
          .prepare(
            "SELECT id,name,status,role,source_date FROM people WHERE id=?",
          )
          .get(id);
        if (p) return p;
        const g = db
          .prepare(
            "SELECT name,as_of FROM directory_name_guards WHERE person_id=? ORDER BY as_of DESC LIMIT 1",
          )
          .get(id);
        return {
          id,
          name: g?.name || "Unimported directory record",
          status: "context_missing",
          source_date: g?.as_of || null,
        };
      }),
    };
  });
  return {
    total,
    limit,
    offset,
    items,
    triageSummary: reviewPriorityCounts(db,fromYear),
    summary: identityResolutionSummary(db, { fromYear }),
  };
}

export function requestIdentityRetry(
  db,
  workId,
  position,
  { sourceHash, basis, now } = {},
) {
  if (!basis || basis.trim().length < 12)
    throw Error("A review reason is required");
  const current = db
    .prepare(
      "SELECT * FROM author_resolution_cases WHERE work_id=? AND position=? AND active=1",
    )
    .get(workId, position);
  const w = db.prepare("SELECT * FROM works WHERE id=?").get(workId);
  const a =
    position < 0
      ? { name: "", affiliations: [] }
      : JSON.parse(w?.authors || "[]")[position];
  if (
    !current ||
    !w ||
    !a ||
    current.source_hash !== sourceHash ||
    digest(a) !== sourceHash
  )
    throw Error("stale_identity_case");
  if (!(w.doi || w.pmid)) throw Error("publication_identifier_unavailable");
  const at = clock(now),
    revision = directoryRevision(db) || 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    const locked = db
      .prepare("SELECT authors FROM works WHERE id=?")
      .get(workId);
    const lockedAuthor =
      position < 0
        ? { name: "", affiliations: [] }
        : JSON.parse(locked?.authors || "[]")[position];
    if (!lockedAuthor || digest(lockedAuthor) !== sourceHash)
      throw Error("stale_identity_case");
    db.prepare(
      `INSERT INTO identity_metadata_jobs(work_id,source_hash,status) VALUES (?,?,'pending')
      ON CONFLICT(work_id) DO UPDATE SET source_hash=excluded.source_hash,status='pending',retry_at=NULL,reason='curator_requested_retry'`,
    ).run(workId, metaHash(w));
    db.prepare(
      "UPDATE identity_supplement_jobs SET status='pending',retry_at=NULL,reason='curator_requested_retry' WHERE work_id=?",
    ).run(workId);
    recordResolutionEvent(db, {
      id: digest({
        event: "curator_retry",
        workId,
        position,
        sourceHash,
        basis,
        at,
      }),
      workId,
      position,
      sourceHash,
      revision,
      event: "curator_retry",
      previous: current,
      result: { basis },
      at,
    });
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return { queued: true };
}

function retryTime(at, attempts, retryAfter) {
  const seconds = Number(retryAfter),
    date = Date.parse(retryAfter || "");
  const requested =
    Number.isFinite(seconds) && seconds > 0
      ? new Date(at).getTime() + seconds * 1000
      : Number.isFinite(date)
        ? date
        : 0;
  return new Date(
    Math.max(
      requested,
      new Date(at).getTime() +
        Math.min(7 * 86400000, 3600000 * 2 ** Math.min(attempts, 8)),
    ),
  ).toISOString();
}

export async function collectIdentityMetadata(
  db,
  {
    limit = 100,
    now,
    pubmedFetcher = fetchPubmedIdentityMetadata,
    otherFetcher = fetchCoauthorMetadata,
    checkStorage = assertCoauthorStorage,
    renewLease = () => {},
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  } = {},
) {
  if (!Number.isInteger(limit) || limit < 0 || limit > 10000)
    throw Error("Invalid identity metadata budget");
  const at = clock(now),
    works = db
      .prepare(
        `SELECT w.*,j.attempts,j.source_hash expected_source_hash FROM identity_metadata_jobs j JOIN works w ON w.id=j.work_id
    WHERE w.review_status!='excluded' AND (j.status='pending' OR (j.status='retry_wait' AND j.retry_at<=?))
    ORDER BY CASE WHEN w.year>=2025 THEN 0 ELSE 1 END,w.year DESC,w.published DESC,w.id LIMIT ?`,
      )
      .all(at, limit);
  const report = {
    selected: works.length,
    captured: 0,
    retry: 0,
    conflicts: 0,
    stale: 0,
    requests: 0,
    workIds: [],
  };
  const store = (w, metadata, attempt = {}) => {
    const current = db.prepare("SELECT * FROM works WHERE id=?").get(w.id);
    if (!current || metaHash(current) !== w.expected_source_hash) {
      report.stale++;
      return;
    }
    const count = w.attempts + 1;
    if (!metadata) {
      db.prepare(
        "UPDATE identity_metadata_jobs SET status='retry_wait',attempts=?,last_attempt_at=?,retry_at=?,reason=? WHERE work_id=? AND source_hash=?",
      ).run(
        count,
        at,
        retryTime(at, count, attempt.retryAfter),
        String(
          attempt.reason || `source_http_${attempt.status || "unavailable"}`,
        ).slice(0, 160),
        w.id,
        w.expected_source_hash,
      );
      report.retry++;
      return;
    }
    try {
      corroborateMetadata(current, metadata);
      alignIdentityMetadata(current, metadata);
    } catch (error) {
      if (error.message === "author_orcid_conflict") {
        const raw = JSON.stringify({
          metadata,
          sourceUrl: metadata.sourceUrl || null,
          rule: IDENTITY_WORKFLOW_RULE,
        });
        db.prepare(
          "INSERT OR IGNORE INTO observations VALUES (?,?,?,?,?,?,?)",
        ).run(
          digest({ work: w.id, raw }),
          w.id,
          metadata.source,
          String(metadata.pmid || metadata.doi),
          IDENTITY_WORKFLOW_RULE,
          at,
          raw,
        );
      }
      db.prepare(
        "UPDATE identity_metadata_jobs SET status='conflict',attempts=?,last_attempt_at=?,retry_at=NULL,reason=? WHERE work_id=? AND source_hash=?",
      ).run(
        count,
        at,
        String(error.message).slice(0, 160),
        w.id,
        w.expected_source_hash,
      );
      report.conflicts++;
      return;
    }
    const hash = digest(metadata),
      raw = JSON.stringify({
        metadata,
        sourceUrl: metadata.sourceUrl || null,
        rule: IDENTITY_WORKFLOW_RULE,
      });
    db.exec("BEGIN IMMEDIATE");
    try {
      // Validate again under the write lock after the external request.
      if (
        metaHash(db.prepare("SELECT * FROM works WHERE id=?").get(w.id)) !==
        w.expected_source_hash
      ) {
        db.exec("ROLLBACK");
        report.stale++;
        return;
      }
      db.prepare(
        "INSERT OR IGNORE INTO observations VALUES (?,?,?,?,?,?,?)",
      ).run(
        digest({ workId: w.id, hash, source: metadata.source }),
        w.id,
        metadata.source,
        metadata.pmid || metadata.doi,
        "Author-specific bibliographic identity evidence; source author list retained",
        at,
        raw,
      );
      db.prepare(
        "UPDATE identity_metadata_jobs SET status='complete',attempts=?,last_attempt_at=?,retry_at=NULL,reason='captured_author_metadata',last_result_hash=? WHERE work_id=? AND source_hash=?",
      ).run(count, at, hash, w.id, w.expected_source_hash);
      db.prepare(
        "INSERT INTO identity_resolution_dirty VALUES (?,'metadata_captured',?) ON CONFLICT(work_id) DO UPDATE SET reason=excluded.reason,updated_at=excluded.updated_at",
      ).run(w.id, at);
      db.exec("COMMIT");
      report.captured++;
      report.workIds.push(w.id);
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  const primary = works.filter((w) => /^\d+$/.test(String(w.pmid || "")));
  for (let i = 0; i < primary.length; i += 100) {
    checkStorage();
    renewLease();
    const batch = primary.slice(i, i + 100);
    let result;
    try {
      result = await pubmedFetcher(batch);
      report.requests++;
    } catch (error) {
      result = {
        records: [],
        attempt: {
          source: "pubmed",
          reason: String(error.message).slice(0, 160),
        },
      };
    }
    const records = new Map(result.records.map((r) => [String(r.pmid), r]));
    for (const w of batch)
      store(w, records.get(String(w.pmid)), {
        ...result.attempt,
        ...(result.attempt?.status === 200
          ? { reason: "requested_pmid_not_returned" }
          : {}),
      });
    await sleep(500);
  }
  for (const w of works.filter((w) => !/^\d+$/.test(String(w.pmid || "")))) {
    checkStorage();
    renewLease();
    let result;
    try {
      result = await otherFetcher(w);
      report.requests += result.attempts?.length || 1;
    } catch (error) {
      result = { metadata: null, reason: String(error.message).slice(0, 160) };
    }
    store(w, result.metadata, { reason: result.reason });
    await sleep(500);
  }
  return report;
}

export function applyCachedIdentityEvidence(db, { workIds = null, now } = {}) {
  if (!directoryResolutionEnabled(db)) return { enabled: false, reviewed: 0 };
  refreshIdentitySourceConflicts(db, { workIds, now });
  const metadata = cachedIdentityMetadata(db, { workIds });
  const plan = buildInitialIdentityPlan(db, { metadata, workIds });
  const at = clock(now),
    revision = directoryRevision(db) || 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const p of plan.plan) {
      const old = db
        .prepare("SELECT * FROM authorships WHERE work_id=? AND position=?")
        .get(p.workId, p.position);
      recordResolutionEvent(db, {
        id: digest({ event: "corroborated_identity_plan", p, old }),
        workId: p.workId,
        position: p.position,
        sourceHash: p.metadataHash,
        revision,
        event: "corroborated_identity_plan",
        previous: old,
        result: p,
        at,
      });
    }
    const result = applyInitialIdentityPlan(db, plan, {
      metadata,
      transaction: false,
    });
    for (const id of new Set(plan.plan.map((p) => p.workId)))
      refreshWorkScope(db, id);
    db.exec("COMMIT");
    return {
      ...result,
      learnedIdentifiers: plan.learnedIdentifiers,
      metadataFailures: plan.metadataFailures,
    };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export async function runIdentityMaintenance(
  db,
  {
    metadataLimit = 100,
    directoryLimit = 100,
    now,
    directoryOptions = {},
    onProgress = () => {},
    ...options
  } = {},
) {
  if (
    !Number.isInteger(metadataLimit) ||
    metadataLimit < 0 ||
    metadataLimit > 10000
  )
    throw Error("Invalid identity metadata budget");
  if (!directoryResolutionEnabled(db)) return { enabled: false };
  const owner = randomUUID(),
    at = clock(now),
    lease = () => {
      const time = Date.now();
      const ok = db
        .prepare(
          "INSERT INTO update_lease VALUES ('identity-resolution',?,?) ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at WHERE update_lease.expires_at<? OR update_lease.owner=excluded.owner",
        )
        .run(owner, time + 15 * 60000, time).changes;
      if (!ok) throw Error("identity_resolution_locked");
    };
  lease();
  try {
    onProgress("inventory");
    const inventory = syncIdentityInventory(db, { reconcile: true, now: at });
    lease();
    const directoryQueued = enqueueDirectoryEvidence(db);
    onProgress("directory_collection");
    const directory = await collectDirectoryEvidence(db, {
      limit: directoryLimit,
      now: at,
      ...directoryOptions,
      checkStorage: options.checkStorage || assertCoauthorStorage,
      renewLease: () => {
        lease();
        options.renewLease?.();
      },
    });
    lease();
    onProgress("metadata_collection");
    const supplementalQueued = enqueueSupplementalIdentityMetadata(db);
    const supplementDue = db
      .prepare(
        "SELECT count(*) n FROM identity_supplement_jobs WHERE status='pending' OR (status='retry_wait' AND retry_at<=?)",
      )
      .get(at).n;
    const collection = await collectIdentityMetadata(db, {
      limit: supplementDue ? Math.ceil(metadataLimit / 2) : metadataLimit,
      now: at,
      ...options,
      renewLease: () => {
        lease();
        options.renewLease?.();
      },
    });
    const supplemental = await collectSupplementalIdentityMetadata(db, {
      ...(options.supplementalOptions || {}),
      limit: Math.max(0, metadataLimit - collection.selected),
      now: at,
      checkStorage: options.checkStorage || assertCoauthorStorage,
      renewLease: () => {
        lease();
        options.renewLease?.();
      },
      ...(options.sleep ? { sleep: options.sleep } : {}),
    });
    lease();
    onProgress("cached_identity_evidence");
    const repaired = applyCachedIdentityEvidence(db, { now: at });
    lease();
    onProgress("final_inventory");
    const after = syncIdentityInventory(db, { reconcile: true, now: at });
    return {
      enabled: true,
      rule: IDENTITY_WORKFLOW_RULE,
      inventory,
      directoryQueued,
      directory,
      metadata: { ...collection, workIds: undefined },
      supplementalQueued,
      supplementalMetadata: supplemental,
      repaired,
      after,
      summary: identityResolutionSummary(db),
      recent: identityResolutionSummary(db, {
        fromYear: new Date(at).getUTCFullYear() - 1,
      }),
    };
  } finally {
    db.prepare(
      "DELETE FROM update_lease WHERE id='identity-resolution' AND owner=?",
    ).run(owner);
  }
}

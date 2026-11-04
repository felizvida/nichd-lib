import {
  authorFingerprint,
  identifyAuthor,
  roleCategory,
  publicationIdentifierCandidates,
} from "./knowledge.mjs";
import {
  digest,
  isNichdAffiliation,
  normalizeOrcid,
  normalizeName,
} from "./metadata-utils.mjs";
import {
  directoryNameMatcher,
  hasExpandedGivenName,
  compatiblePrintedName,
  compatibleDirectoryName,
  printedAuthorParts,
  matchesSourcedPublicationName,
} from "./author-names.mjs";
import { directoryResolutionEnabled } from "./directory-resolution.mjs";
import {
  corroborateMetadata,
  crossrefAuthorMetadata,
  europeAuthorMetadata,
} from "./coauthor-metadata.mjs";
import { CLUSTER_LABELS } from "./role-clusters.mjs";
import { HAS_DIR_HISTORY_SQL, DIR_ALUM_SQL } from "./alumni.mjs";
import { storedAuthorMetadata } from "./stored-author-metadata.mjs";

export const INITIAL_IDENTITY_RULE = "reviewed-identifiers-same-doi-v1";
const roles = new Set([...Object.keys(CLUSTER_LABELS), "alumni", "dir_alumni"]);
const explicit = (a) => (a.affiliations || []).some(isNichdAffiliation);

export function cachedIdentityMetadata(db, { workIds = null, dataRoot } = {}) {
  const latest = new Map();
  if (workIds?.size === 0) return [];
  const ids = workIds ? [...workIds] : [];
  // Sort only small keys. Carrying every raw provider response through the
  // temporary B-tree exhausted the scheduler's /tmp on the historical corpus.
  const payload = db.prepare("SELECT raw_json FROM observations WHERE id=?");
  for (const row of db
    .prepare(
      `SELECT o.id,o.work_id,o.source,o.observed_at FROM observations o JOIN works w ON w.id=o.work_id WHERE w.review_status!='excluded' AND o.source IN ('crossref','europepmc','crossref-author-metadata','europepmc-author-metadata','pubmed-author-metadata') ${workIds ? `AND o.work_id IN (${ids.map(() => "?").join(",")})` : ""} ORDER BY o.work_id,o.observed_at DESC,o.id`,
    )
    .iterate(...ids)) {
    const provider = row.source.startsWith("crossref")
      ? "crossref"
      : row.source.startsWith("europepmc")
        ? "europepmc"
        : "pubmed";
    const key = row.work_id + ":" + provider;
    if (latest.has(key) && latest.get(key).at !== row.observed_at) continue;
    try {
      const raw = JSON.parse(payload.get(row.id).raw_json);
      const metadata =
        row.source === "crossref"
          ? crossrefAuthorMetadata(raw.message || raw)
          : row.source === "europepmc"
            ? europeAuthorMetadata(raw)
            : raw.metadata || raw;
      if (metadata.authors?.length) {
        if (!latest.has(key))
          latest.set(key, {
            at: row.observed_at,
            facts: [],
            hashes: new Set(),
          });
        const current = latest.get(key),
          hash = digest(metadata);
        if (current.hashes.has(hash)) continue;
        current.hashes.add(hash);
        current.facts.push({
          workId: row.work_id,
          metadata,
          sourceUrl: raw.sourceUrl || null,
          observedAt: row.observed_at,
        });
      }
    } catch {
      /* An unusable observation remains preserved, without an identity. */
    }
  }
  // Keep observations immutable, but do not treat a provider's superseded
  // author record as competing current evidence forever. Equal-time conflicts
  // remain separate rather than choosing one arbitrarily.
  return [...latest.values()]
    .flatMap((r) => r.facts)
    .concat(storedAuthorMetadata(db, { workIds, dataRoot }));
}

// Citation metadata corroborates the original printed author; it does not
// replace source names, positions, affiliations or an existing review.
export function alignIdentityMetadata(
  work,
  metadata,
  { allowIdentifierConflict = false } = {},
) {
  corroborateMetadata(work, metadata);
  const before = JSON.parse(work.authors);
  if (before.length !== metadata.authors.length)
    throw Error("author_count_conflict");
  const mapping = [];
  const buckets = new Map(),
    exact = new Map(),
    used = new Set();
  const key = (name) => {
    const p = printedAuthorParts(name);
    return `${p.given[0]?.[0]}:${p.surname.split(" ").at(-1)}`;
  };
  for (const [i, a] of metadata.authors.entries()) {
    const k = key(a.name),
      n = normalizeName(a.name);
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(i);
    if (!exact.has(n)) exact.set(n, []);
    exact.get(n).push(i);
  }
  const same = (a, b) =>
    normalizeName(a.name) === normalizeName(b.name) ||
    compatiblePrintedName(a.name, b.name) ||
    (hasExpandedGivenName(a.name) &&
      hasExpandedGivenName(b.name) &&
      compatibleDirectoryName(a.name, b.name));
  for (const a of before) {
    const candidates = [
      ...new Set([
        ...(buckets.get(key(a.name)) || []),
        ...(exact.get(normalizeName(a.name)) || []),
      ]),
    ].filter((i) => same(a, metadata.authors[i]));
    if (candidates.length !== 1) throw Error("ambiguous_author_alignment");
    const i = candidates[0],
      b = metadata.authors[i];
    if (used.has(i)) throw Error("ambiguous_author_alignment");
    const oldId = normalizeOrcid(a.orcid),
      newId = normalizeOrcid(b.orcid);
    if (!allowIdentifierConflict && oldId && newId && oldId !== newId)
      throw Error("author_orcid_conflict");
    mapping.push(i);
    used.add(i);
  }
  return mapping.map((i) => metadata.authors[i]);
}

export function buildInitialIdentityPlan(
  db,
  { metadata = [], workIds = null } = {},
) {
  const match = directoryNameMatcher(db);
  const works = db
    .prepare(
      "SELECT w.id,w.doi,w.pmid,w.title,w.authors,coalesce(f.family_id,w.id) family_id FROM works w LEFT JOIN paper_families f ON f.work_id=w.id WHERE w.review_status!='excluded' ORDER BY w.id",
    )
    .all();
  const byWork = new Map(works.map((w) => [w.id, w]));
  const people = new Map(
    db
      .prepare(
        `SELECT p.*,${HAS_DIR_HISTORY_SQL} has_dir_history,${DIR_ALUM_SQL} dir_alum FROM people p`,
      )
      .all()
      .map((p) => [p.id, p]),
  );
  const ownIds = new Map(),
    owners = new Map(),
    observed = new Map(),
    anchors = new Map();
  for (const k of db
    .prepare(
      "SELECT person_id,value FROM person_identity_keys WHERE kind='orcid'",
    )
    .all()) {
    const id = normalizeOrcid(k.value);
    if (!id) continue;
    if (!ownIds.has(k.person_id)) ownIds.set(k.person_id, new Set());
    ownIds.get(k.person_id).add(id);
    if (!owners.has(id)) owners.set(id, new Set());
    owners.get(id).add(k.person_id);
  }
  const reviews = new Map(
    db
      .prepare(
        "SELECT r.*,b.author_fingerprint FROM identity_reviews r LEFT JOIN identity_review_bindings b USING(work_id,position)",
      )
      .all()
      .map((r) => [`${r.work_id}:${r.position}`, r]),
  );
  const indexed = new Map(
    db
      .prepare(
        "SELECT work_id,position,person_id,identity_status FROM authorships",
      )
      .all()
      .map((a) => [`${a.work_id}:${a.position}`, a]),
  );
  const role = (pid) =>
    roleCategory(
      people.get(pid),
      db
        .prepare(
          "SELECT * FROM person_role_claims WHERE person_id=? ORDER BY as_of DESC LIMIT 1",
        )
        .get(pid),
      db
        .prepare(
          "SELECT * FROM person_research_role_groups WHERE person_id=? ORDER BY as_of DESC LIMIT 1",
        )
        .get(pid),
    );
  // Only independently reviewed expanded names with individual NICHD evidence
  // can teach an identifier. Initials and identifier-derived links never teach it.
  for (const w of works)
    for (const [position, a] of JSON.parse(w.authors).entries()) {
      const id = normalizeOrcid(a.orcid),
        old = indexed.get(`${w.id}:${position}`);
      if (!id || old?.identity_status !== "verified" || !old.person_id)
        continue;
      if (!observed.has(old.person_id)) observed.set(old.person_id, new Set());
      observed.get(old.person_id).add(id);
      if (!owners.has(id)) owners.set(id, new Set());
      owners.get(id).add(old.person_id);
      if (!hasExpandedGivenName(a.name) || !explicit(a)) continue;
      if (
        directoryResolutionEnabled(db) &&
        db
          .prepare(
            "SELECT 1 FROM identity_source_conflicts WHERE work_id=? AND position=? AND source_hash=? AND active=1",
          )
          .get(w.id, position, digest(a))
      )
        continue;
      const candidates = match(a.name),
        review = reviews.get(`${w.id}:${position}`);
      if (
        candidates.length !== 1 ||
        candidates[0].person_id !== old.person_id ||
        (!review &&
          !(
            directoryResolutionEnabled(db) &&
            old?.identity_status === "verified" &&
            identifyAuthor(db, w.id, position, a).basis.startsWith(
              "individual-affiliation-unique-directory-v1",
            )
          )) ||
        (review &&
          (review.decision !== "verified" ||
            review.person_id !== old.person_id ||
            review.author_fingerprint !== authorFingerprint(a) ||
            review.basis?.startsWith(INITIAL_IDENTITY_RULE)))
      )
        continue;
      if (identifyAuthor(db, w.id, position, a).personId !== old.person_id)
        continue;
      if (!anchors.has(id)) anchors.set(id, []);
      anchors.get(id).push({
        workId: w.id,
        position,
        personId: old.person_id,
        familyId: w.family_id,
        doi: w.doi,
        fingerprint: authorFingerprint(a),
        metadataHash: digest(a),
      });
    }
  const supports = new Map(),
    metadataFailures = {},
    primaryRoots = [],
    occurrenceIdentifiers = new Map();
  for (const fact of metadata) {
    const w = byWork.get(fact.workId);
    if (!w) continue;
    try {
      const sourceAuthors = JSON.parse(w.authors);
      const aligned = alignIdentityMetadata(w, fact.metadata, {
        allowIdentifierConflict: true,
      });
      for (const [position, a] of aligned.entries()) {
        const key = `${w.id}:${position}`;
        if (!occurrenceIdentifiers.has(key))
          occurrenceIdentifiers.set(key, new Set());
        for (const id of [
          normalizeOrcid(a.orcid),
          normalizeOrcid(sourceAuthors[position]?.orcid),
        ].filter(Boolean))
          occurrenceIdentifiers.get(key).add(id);
      }
      const authors = alignIdentityMetadata(w, fact.metadata);
      const metadataHash = digest(fact.metadata);
      for (const [position, a] of authors.entries()) {
        const key = `${w.id}:${position}`;
        const original = sourceAuthors[position],
          id = normalizeOrcid(a.orcid) || normalizeOrcid(original.orcid),
          prior = reviews.get(key);
        // Two independent exact-publication records may establish identifier
        // roots through explicit expanded-name NICHD evidence. A propagated
        // review alone never becomes an independent root.
        if (
          directoryResolutionEnabled(db) &&
          id &&
          hasExpandedGivenName(original.name) &&
          hasExpandedGivenName(a.name) &&
          explicit(a) &&
          (!prior ||
            (prior.decision === "verified" &&
              prior.author_fingerprint === authorFingerprint(original)))
        ) {
          const candidates = match(a.name),
            originalCandidates = match(original.name);
          const pid = candidates.length === 1 ? candidates[0].person_id : null,
            person = people.get(pid);
          if (
            person?.username &&
            person.last_seen &&
            compatibleDirectoryName(a.name, person.name) &&
            originalCandidates.length === 1 &&
            originalCandidates[0].person_id === pid &&
            (!prior || prior.person_id === pid) &&
            !sourceAuthors.some(
              (other, i) =>
                i !== position &&
                (indexed.get(`${w.id}:${i}`)?.person_id === pid ||
                  compatibleDirectoryName(other.name, person.name, {
                    requireExpanded: false,
                  })),
            ) &&
            !db
              .prepare(
                "SELECT 1 FROM identity_source_conflicts WHERE work_id=? AND position=? AND source_hash=? AND active=1",
              )
              .get(w.id, position, digest(original))
          )
            primaryRoots.push({
              workId: w.id,
              position,
              personId: pid,
              familyId: w.family_id,
              doi: fact.metadata.doi || w.doi,
              fingerprint: authorFingerprint(original),
              metadataHash: digest(original),
              primaryMetadataHash: metadataHash,
              source: fact.metadata.source,
              sourceUrl: fact.sourceUrl || null,
              observedAt: fact.observedAt || null,
              kind: "independent_primary_expanded_name",
              ...(fact.fileId
                ? { fileId: fact.fileId, fileSha256: fact.fileSha256 }
                : {}),
              orcid: id,
            });
        }
        if (
          reviews.has(key) ||
          indexed.get(key)?.identity_status === "verified"
        )
          continue;
        if (!supports.has(key)) supports.set(key, []);
        supports.get(key).push({
          author: a,
          source: fact.metadata.source,
          doi: fact.metadata.doi,
          sourceUrl: fact.sourceUrl || null,
          observedAt: fact.observedAt || null,
          metadataHash,
          ...(fact.fileId
            ? {
                fileId: fact.fileId,
                fileSha256: fact.fileSha256,
                rule: fact.rule,
              }
            : {}),
        });
      }
    } catch (e) {
      metadataFailures[e.message] = (metadataFailures[e.message] || 0) + 1;
    }
  }
  for (const root of primaryRoots) {
    if (
      occurrenceIdentifiers.get(`${root.workId}:${root.position}`)?.size !== 1
    )
      continue;
    if (!anchors.has(root.orcid)) anchors.set(root.orcid, []);
    anchors.get(root.orcid).push(root);
    if (!owners.has(root.orcid)) owners.set(root.orcid, new Set());
    owners.get(root.orcid).add(root.personId);
    if (!observed.has(root.personId)) observed.set(root.personId, new Set());
    observed.get(root.personId).add(root.orcid);
  }
  const learned = new Map(),
    blockedIdentifiers = [];
  for (const [id, allRows] of anchors) {
    const rows = allRows.filter(
      (r) =>
        (occurrenceIdentifiers.get(`${r.workId}:${r.position}`)?.size || 0) <=
        1,
    );
    if (!rows.length) continue;
    const pid = rows[0].personId;
    const identifiers = new Set([
      ...(ownIds.get(pid) || []),
      ...(observed.get(pid) || []),
    ]);
    const families = new Set(rows.map((r) => r.familyId)),
      dois = new Set(rows.map((r) => r.doi?.toLowerCase()).filter(Boolean));
    if (
      owners.get(id).size !== 1 ||
      identifiers.size !== 1 ||
      rows.some((r) => r.personId !== pid) ||
      families.size < 2 ||
      dois.size < 2
    ) {
      blockedIdentifiers.push({
        orcid: id,
        personId: pid,
        owners: owners.get(id).size,
        identifiers: identifiers.size,
        families: families.size,
      });
      continue;
    }
    learned.set(id, { personId: pid, anchors: rows });
  }
  const plan = [],
    counts = {
      alreadyReviewed: 0,
      alreadyVerified: 0,
      conflicts: 0,
      repeatedPerson: 0,
      unknownRole: 0,
      eligible: 0,
    };
  const names = new Map();
  const compatibleName = directoryResolutionEnabled(db)
    ? (a, b) => compatibleDirectoryName(a, b, { requireExpanded: false })
    : compatiblePrintedName;
  const compatible = (pid, name) => {
    if (!names.has(pid))
      names.set(
        pid,
        db.prepare("SELECT name FROM aliases WHERE person_id=?").all(pid),
      );
    return (
      matchesSourcedPublicationName(db, pid, name) ||
      (compatibleName(name, people.get(pid)?.name) &&
        names.get(pid).some((n) => compatibleName(name, n.name)))
    );
  };
  for (const w of works) {
    if (workIds && !workIds.has(w.id)) continue;
    const authors = JSON.parse(w.authors),
      proposed = [];
    for (const [position, a] of authors.entries()) {
      const key = `${w.id}:${position}`,
        old = indexed.get(key);
      if (reviews.has(key)) {
        counts.alreadyReviewed++;
        continue;
      }
      if (old?.identity_status === "verified") {
        counts.alreadyVerified++;
        continue;
      }
      const evidence = [],
        ids = new Set();
      const add = (pid, proof) => {
        const p = people.get(pid);
        if (
          p &&
          compatible(pid, a.name) &&
          (!directoryResolutionEnabled(db) ||
            proof.kind !== "same_doi_expanded_name" ||
            (p.username && p.last_seen))
        ) {
          ids.add(pid);
          evidence.push({ personId: pid, ...proof });
        }
      };
      const existing = identifyAuthor(db, w.id, position, a);
      if (existing.status === "verified")
        add(existing.personId, {
          kind: "existing_identifier",
          fingerprint: authorFingerprint(a),
        });
      const id = normalizeOrcid(a.orcid),
        known = learned.get(id);
      if (known)
        add(known.personId, {
          kind: known.anchors.some(
            (r) => r.kind === "independent_primary_expanded_name",
          )
            ? "independent_primary_orcid"
            : "independent_reviewed_orcid",
          orcid: id,
          anchors: known.anchors,
        });
      for (const fact of supports.get(key) || []) {
        const b = fact.author,
          bid = normalizeOrcid(b.orcid),
          linked = learned.get(bid);
        const observedIdentifiers = publicationIdentifierCandidates(db, b);
        if (
          observedIdentifiers.size === 1 &&
          compatible([...observedIdentifiers][0], b.name)
        )
          add([...observedIdentifiers][0], {
            kind: "same_publication_observed_institutional_identifier",
            ...fact,
          });
        if (linked)
          add(linked.personId, {
            kind: linked.anchors.some(
              (r) => r.kind === "independent_primary_expanded_name",
            )
              ? "same_doi_primary_orcid"
              : "same_doi_reviewed_orcid",
            ...fact,
            orcid: bid,
            anchors: linked.anchors,
          });
        if (hasExpandedGivenName(b.name) && (explicit(a) || explicit(b))) {
          const candidates = match(b.name);
          if (candidates.length === 1)
            add(candidates[0].person_id, {
              kind: "same_doi_expanded_name",
              ...fact,
            });
        }
      }
      if (!ids.size) continue;
      if (ids.size !== 1) {
        counts.conflicts++;
        continue;
      }
      const pid = [...ids][0],
        allIds = new Set(
          [
            id,
            ...(supports.get(key) || []).map((f) =>
              normalizeOrcid(f.author.orcid),
            ),
          ].filter(Boolean),
        );
      const own = ownIds.get(pid) || new Set();
      if (
        [...allIds].some(
          (v) =>
            (owners.get(v) && [...owners.get(v)].some((p) => p !== pid)) ||
            (own.size && !own.has(v)),
        ) ||
        [...publicationIdentifierCandidates(db, a)].some((p) => p !== pid) ||
        (supports.get(key) || []).some((f) =>
          [...publicationIdentifierCandidates(db, f.author)].some(
            (p) => p !== pid,
          ),
        ) ||
        (supports.get(key) || []).some(
          (f) => !compatible(pid, f.author.name),
        ) ||
        allIds.size > 1
      ) {
        counts.conflicts++;
        continue;
      }
      const category = role(pid);
      if (
        !roles.has(category) &&
        !(
          directoryResolutionEnabled(db) &&
          category === "unknown" &&
          people.get(pid)?.username
        )
      ) {
        counts.unknownRole++;
        continue;
      }
      proposed.push({
        workId: w.id,
        position,
        personId: pid,
        authorName: a.name,
        role: category,
        fingerprint: authorFingerprint(a),
        metadataHash: digest(a),
        evidence,
      });
    }
    for (const item of proposed) {
      if (
        proposed.filter((p) => p.personId === item.personId).length > 1 ||
        authors.some(
          (a, i) =>
            i !== item.position &&
            indexed.get(`${w.id}:${i}`)?.person_id === item.personId &&
            indexed.get(`${w.id}:${i}`)?.identity_status === "verified",
        )
      ) {
        counts.repeatedPerson++;
        continue;
      }
      item.basis = `${INITIAL_IDENTITY_RULE}: corroborated stable identifier from at least two independently supported expanded-name NICHD publications, or uniquely aligned expanded author metadata for this exact publication identifier. Evidence SHA-256 ${digest(item.evidence)}. Latest observed directory category ${item.role}; not the role at publication.`;
      plan.push(item);
      counts.eligible++;
    }
  }
  return {
    rule: INITIAL_IDENTITY_RULE,
    learnedIdentifiers: learned.size,
    blockedIdentifiers,
    metadataFailures,
    counts,
    plan,
  };
}

export function applyInitialIdentityPlan(db, result, options = {}) {
  const transaction = options.transaction !== false;
  if (transaction) db.exec("BEGIN IMMEDIATE");
  try {
    const fresh = buildInitialIdentityPlan(db, {
      metadata: options.metadata || [],
      workIds: new Set(result.plan.map((r) => r.workId)),
    });
    if (digest(fresh.plan) !== digest(result.plan))
      throw Error("stale_initial_identity_plan");
    for (const item of result.plan) {
      const a = JSON.parse(
        db.prepare("SELECT authors FROM works WHERE id=?").get(item.workId)
          .authors,
      )[item.position];
      db.prepare(
        "INSERT INTO identity_reviews VALUES (?,?,?,'verified',?,CURRENT_TIMESTAMP)",
      ).run(item.workId, item.position, item.personId, item.basis);
      db.prepare("INSERT INTO identity_review_bindings VALUES (?,?,?)").run(
        item.workId,
        item.position,
        item.fingerprint,
      );
      const e = identifyAuthor(db, item.workId, item.position, a);
      if (
        e.status !== "verified" ||
        e.personId !== item.personId ||
        e.role !== item.role
      )
        throw Error("initial_identity_review_mismatch");
      const authorId = `person:${item.personId}`;
      db.prepare(
        "INSERT OR IGNORE INTO research_authors(id,name,orcid) VALUES (?,?,?)",
      ).run(authorId, a.name, e.orcid);
      const changed = db
        .prepare(
          "UPDATE authorships SET author_id=?,person_id=?,identity_status='verified',basis=?,role=?,role_as_of=? WHERE work_id=? AND position=?",
        )
        .run(
          authorId,
          item.personId,
          e.basis,
          e.role,
          e.roleAsOf,
          item.workId,
          item.position,
        );
      if (changed.changes !== 1) throw Error("missing_initial_authorship");
    }
    if (transaction) db.exec("COMMIT");
  } catch (e) {
    if (transaction) db.exec("ROLLBACK");
    throw e;
  }
  return {
    reviewed: result.plan.length,
    touchedWorks: new Set(result.plan.map((r) => r.workId)).size,
    people: new Set(result.plan.map((r) => r.personId)).size,
  };
}

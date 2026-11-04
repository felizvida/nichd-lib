import { randomUUID } from "node:crypto";
import { digest, normalizeName, normalizeOrcid } from "./metadata-utils.mjs";
import { identityGroups } from "./metadata-groups.mjs";
import { METADATA_RULE } from "./metadata-state.mjs";
import { captureCollaboratorAffiliations } from "./collaborator-evidence.mjs";
const fingerprint = (a) =>
  digest({ name: normalizeName(a.name), orcid: normalizeOrcid(a.orcid) });
function history(db, workId, position, old, fact, action = "updated") {
  db.prepare("INSERT INTO metadata_fact_history VALUES(?,?,?,?,?,?,?,?,?)").run(
    randomUUID(),
    workId,
    position,
    action,
    old?.fact_hash || null,
    fact?.fact_hash || null,
    JSON.stringify(fact || old),
    new Date().toISOString(),
    METADATA_RULE,
  );
}
export function storeAuthorMetadata(db, workId, authors, identities) {
  if (
    !db
      .prepare("SELECT 1 FROM sqlite_master WHERE name='metadata_author_facts'")
      .get()
  )
    return;
  const w = db.prepare("SELECT * FROM works WHERE id=?").get(workId);
  if (!w) return;
  captureCollaboratorAffiliations(db, w, authors);
  const sourceHash = digest(w.authors),
    at = new Date().toISOString();
  const generation = Number(
    db
      .prepare(
        "SELECT value FROM metadata_state WHERE key='identity_generation'",
      )
      .get()?.value || 0,
  );
  const previous = new Map(
    db
      .prepare("SELECT * FROM metadata_author_facts WHERE work_id=?")
      .all(workId)
      .map((f) => [f.position, f]),
  );
  for (const [position, a] of authors.entries()) {
    const identity = identities[position];
    const fact = {
      work_id: workId,
      position,
      author_name: String(a.name || ""),
      name_key: normalizeName(a.name),
      reported_orcid: normalizeOrcid(a.orcid) || null,
      source_hash: digest(a),
      author_fingerprint: fingerprint(a),
      identity_status: identity.status,
      person_id: identity.personId || null,
      role_group: identity.role || "unknown",
      directory_status: identity.directoryStatus || null,
      role_as_of: identity.roleAsOf || null,
      dir_alum: Number(!!identity.dirAlum),
      source_authors_hash: sourceHash,
      identity_json: JSON.stringify(identity),
    };
    fact.fact_hash = digest({ rule: METADATA_RULE, ...fact });
    fact.identity_generation = generation;
    const old = previous.get(position);
    previous.delete(position);
    if (old?.fact_hash === fact.fact_hash) {
      if (old.identity_generation !== generation)
        db.prepare(
          "UPDATE metadata_author_facts SET identity_generation=? WHERE work_id=? AND position=?",
        ).run(generation, workId, position);
      continue;
    }
    history(db, workId, position, old, fact, old ? "updated" : "captured");
    db.prepare(
      `INSERT INTO metadata_author_facts VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(work_id,position) DO UPDATE SET
      author_name=excluded.author_name,name_key=excluded.name_key,reported_orcid=excluded.reported_orcid,source_hash=excluded.source_hash,
      author_fingerprint=excluded.author_fingerprint,identity_status=excluded.identity_status,person_id=excluded.person_id,
      role_group=excluded.role_group,directory_status=excluded.directory_status,role_as_of=excluded.role_as_of,dir_alum=excluded.dir_alum,
      source_authors_hash=excluded.source_authors_hash,identity_json=excluded.identity_json,fact_hash=excluded.fact_hash,identity_generation=excluded.identity_generation,updated_at=excluded.updated_at`,
    ).run(...Object.values(fact), at);
    if (old?.source_hash !== fact.source_hash) {
      db.prepare(
        "DELETE FROM metadata_author_name_keys WHERE work_id=? AND position=?",
      ).run(workId, position);
      const forms = [String(a.name || "")];
      if (forms[0].includes(","))
        forms.push(forms[0].split(",").reverse().join(" "));
      for (const key of new Set(forms.map(normalizeName))) {
        const parts = key.split(" ");
        db.prepare("INSERT INTO metadata_author_name_keys VALUES(?,?,?,?)").run(
          workId,
          position,
          key,
          `${key[0] || ""}:${parts.at(-1) || ""}`,
        );
      }
      db.prepare(
        "DELETE FROM metadata_author_identifiers WHERE work_id=? AND position=?",
      ).run(workId, position);
      if (fact.reported_orcid)
        db.prepare(
          "INSERT INTO metadata_author_identifiers VALUES(?,?,?,?)",
        ).run(workId, position, "orcid", fact.reported_orcid);
      const emails =
        JSON.stringify([a.email || "", a.affiliations || []]).match(
          /[A-Z0-9._%+-]+@(?:[A-Z0-9.-]+\.)?nih\.gov\b/gi,
        ) || [];
      for (const email of new Set(emails.map((e) => e.toLowerCase())))
        db.prepare(
          "INSERT INTO metadata_author_identifiers VALUES(?,?,?,?)",
        ).run(workId, position, "nih_email_sha256", digest(email));
    }
    db.prepare(
      "DELETE FROM metadata_author_groups WHERE work_id=? AND position=?",
    ).run(workId, position);
    for (const group of identityGroups(identity))
      db.prepare("INSERT INTO metadata_author_groups VALUES(?,?,?,?,?,?)").run(
        workId,
        position,
        group,
        identity.directoryStatus || "unknown",
        identity.roleAsOf || null,
        Number(identity.directoryStatus === "alumni"),
      );
  }
  for (const [position, old] of previous) {
    history(db, workId, position, old, null, "removed");
    db.prepare(
      "DELETE FROM metadata_author_facts WHERE work_id=? AND position=?",
    ).run(workId, position);
  }
  projectPaperMetadata(db, workId);
  db.prepare("DELETE FROM metadata_dirty WHERE work_id=?").run(workId);
}
function removePaperGroups(db, id) {
  db.prepare(
    `UPDATE metadata_group_years SET papers=papers-1 WHERE (group_key,directory_status,year) IN
    (SELECT group_key,directory_status,year FROM metadata_paper_groups WHERE work_id=?)`,
  ).run(id);
  db.prepare("DELETE FROM metadata_paper_groups WHERE work_id=?").run(id);
  db.exec("DELETE FROM metadata_group_years WHERE papers<=0");
}
export function projectPaperMetadata(db, id) {
  const w = db.prepare("SELECT * FROM works WHERE id=?").get(id);
  if (!w) {
    removePaperGroups(db, id);
    for (const f of db
      .prepare("SELECT * FROM metadata_author_facts WHERE work_id=?")
      .all(id))
      history(db, id, f.position, f, null, "removed");
    db.prepare("DELETE FROM metadata_author_facts WHERE work_id=?").run(id);
    db.prepare("DELETE FROM metadata_paper_facts WHERE work_id=?").run(id);
    return true;
  }
  const canonical =
    db
      .prepare("SELECT canonical_work_id FROM paper_families WHERE work_id=?")
      .get(id)?.canonical_work_id || id;
  const policy = db
    .prepare("SELECT value FROM settings WHERE key='library_inclusion_policy'")
    .get();
  const enforced = policy && JSON.parse(policy.value).enabled;
  const scope = db
    .prepare("SELECT * FROM library_scope WHERE work_id=?")
    .get(id);
  const eligible =
    w.review_status !== "excluded" &&
    canonical === id &&
    (!enforced ||
      (scope?.verified_author_count > 0 && scope.policy_excluded === 0));
  const facts = db
    .prepare(
      "SELECT fact_hash,identity_status,identity_generation FROM metadata_author_facts WHERE work_id=? ORDER BY position",
    )
    .all(id);
  const generation = facts.length
    ? Math.min(...facts.map((f) => f.identity_generation))
    : Number(
        db
          .prepare(
            "SELECT value FROM metadata_state WHERE key='identity_generation'",
          )
          .get()?.value || 0,
      );
  const sourceHash = digest({
    rule: METADATA_RULE,
    authors: w.authors,
    canonical,
    eligible,
    year: w.year,
    published: w.published,
    facts: facts.map((f) => f.fact_hash),
  });
  if (
    db
      .prepare("SELECT source_hash FROM metadata_paper_facts WHERE work_id=?")
      .get(id)?.source_hash === sourceHash
  ) {
    db.prepare(
      "UPDATE metadata_paper_facts SET identity_generation=? WHERE work_id=? AND identity_generation!=?",
    ).run(generation, id, generation);
    return false;
  }
  removePaperGroups(db, id);
  const year = Number.isInteger(w.year) ? w.year : 0;
  if (eligible) {
    db.prepare(
      `INSERT INTO metadata_paper_groups SELECT work_id,group_key,'',?,count(*) FROM metadata_author_groups WHERE work_id=? GROUP BY work_id,group_key`,
    ).run(year, id);
    db.prepare(
      `INSERT INTO metadata_paper_groups SELECT work_id,group_key,directory_status,?,count(*) FROM metadata_author_groups WHERE work_id=? GROUP BY work_id,group_key,directory_status`,
    ).run(year, id);
    db.prepare(
      `INSERT INTO metadata_group_years SELECT group_key,directory_status,year,1 FROM metadata_paper_groups WHERE work_id=?
      ON CONFLICT(group_key,directory_status,year) DO UPDATE SET papers=papers+1`,
    ).run(id);
  }
  db.prepare(
    `INSERT INTO metadata_paper_facts VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(work_id) DO UPDATE SET
    source_hash=excluded.source_hash,authors_hash=excluded.authors_hash,canonical_work_id=excluded.canonical_work_id,
    eligible=excluded.eligible,year=excluded.year,published=excluded.published,verified_author_count=excluded.verified_author_count,identity_generation=excluded.identity_generation,updated_at=excluded.updated_at`,
  ).run(
    id,
    sourceHash,
    digest(w.authors),
    canonical,
    Number(eligible),
    year,
    w.published || "",
    facts.filter((f) => f.identity_status === "verified").length,
    generation,
    new Date().toISOString(),
  );
  db.exec(
    "INSERT INTO metadata_state VALUES('revision','1') ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1",
  );
  return true;
}
// Stored identities for a page of work rows in three statements instead of
// three per paper. Returns a Map of work id to per-position identities.
export function storedAuthorIdentitiesFor(db, works) {
  const result = new Map();
  if (!works.length) return result;
  const ids = JSON.stringify([...new Set(works.map((w) => w.id))]);
  const stale = new Set(
    db
      .prepare(
        "SELECT work_id FROM metadata_dirty WHERE recheck_identity=1 AND work_id IN (SELECT value FROM json_each(?))",
      )
      .all(ids)
      .map((r) => r.work_id),
  );
  const generation = Number(
    db
      .prepare(
        "SELECT value FROM metadata_state WHERE key='identity_generation'",
      )
      .get()?.value || 0,
  );
  const facts = new Map();
  for (const f of db
    .prepare(
      "SELECT work_id,position,source_authors_hash,identity_json,identity_generation FROM metadata_author_facts WHERE work_id IN (SELECT value FROM json_each(?))",
    )
    .all(ids))
    facts.set(`${f.work_id}\u0000${f.position}`, f);
  for (const w of works)
    result.set(w.id, identitiesFor(w, facts, stale.has(w.id), generation));
  return result;
}
export function storedAuthorIdentities(db, w) {
  return storedAuthorIdentitiesFor(db, [w]).get(w.id);
}
function identitiesFor(w, facts, stale, generation) {
  const hash = digest(w.authors);
  return JSON.parse(w.authors).map((a, i) => {
    const f = facts.get(`${w.id}\u0000${i}`);
    if (
      !stale &&
      f?.source_authors_hash === hash &&
      f.identity_generation === generation
    )
      return JSON.parse(f.identity_json);
    return {
      personId: null,
      orcid: normalizeOrcid(a.orcid),
      status: "unresolved",
      basis: "Stored author evidence update pending",
      role: "unknown",
      roleAsOf: null,
      personName: null,
      dirAlum: false,
      directoryStatus: null,
      currentIC: null,
      latestDirectoryRole: null,
      latestDirectoryGroup: null,
      pending: true,
    };
  });
}

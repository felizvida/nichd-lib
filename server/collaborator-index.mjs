import { digest, isNichdAffiliation } from "./metadata-utils.mjs";
import { identifyAuthor } from "./knowledge.mjs";
import { inclusionEnabled } from "./library-policy.mjs";
import { localCollaboratorMatcher } from "./collaborator-matcher.mjs";
import { COLLABORATOR_RULE } from "./collaborator-state.mjs";
import {
  captureCollaboratorAffiliations,
  persistCollaboratorMatch,
  recordCollaboratorMatches,
} from "./collaborator-evidence.mjs";

const state = (db, key) =>
  db.prepare("SELECT value FROM collaborator_state WHERE key=?").get(key)
    ?.value;
export const collaboratorPending = (db) =>
  db.prepare("SELECT count(*) n FROM collaborator_dirty").get().n;
const customMatchers = new WeakMap();
function removeMemberships(db, id) {
  db.prepare(
    `UPDATE collaborator_edge_years SET papers=papers-1 WHERE (source,target,year) IN (
    SELECT a.node_id,b.node_id,a.year FROM collaborator_members a JOIN collaborator_members b ON a.work_id=b.work_id AND a.node_id<b.node_id WHERE a.work_id=?)`,
  ).run(id);
  db.prepare(
    "UPDATE collaborator_node_years SET papers=papers-1 WHERE (node_id,year) IN (SELECT node_id,year FROM collaborator_members WHERE work_id=?)",
  ).run(id);
  db.prepare("DELETE FROM collaborator_members WHERE work_id=?").run(id);
  db.exec(
    "DELETE FROM collaborator_edge_years WHERE papers<=0; DELETE FROM collaborator_node_years WHERE papers<=0",
  );
}
function refresh(db, id, matcher) {
  const w = db.prepare("SELECT * FROM works WHERE id=?").get(id);
  if (!w) {
    removeMemberships(db, id);
    db.prepare("DELETE FROM collaborator_works WHERE work_id=?").run(id);
    return true;
  }
  const canonical =
    db
      .prepare("SELECT canonical_work_id FROM paper_families WHERE work_id=?")
      .get(id)?.canonical_work_id || id;
  const authors = JSON.parse(w.authors),
    enforced = inclusionEnabled(db);
  const eligible =
    w.review_status !== "excluded" &&
    canonical === id &&
    (!enforced ||
      authors.some(
        (a, i) =>
          a.name?.trim() &&
          ((a.affiliations || []).some(isNichdAffiliation) ||
            identifyAuthor(db, id, i, a).status === "verified"),
      ));
  const sourceHash = digest({
    rule: COLLABORATOR_RULE,
    authors: w.authors,
    year: w.year,
    title: w.title,
    journal: w.journal,
    published: w.published,
    eligible,
  });
  if (
    db
      .prepare("SELECT source_hash FROM collaborator_works WHERE work_id=?")
      .get(id)?.source_hash === sourceHash
  )
    return false;
  const authorList = captureCollaboratorAffiliations(db, w, authors);
  const labels = eligible
    ? [
        ...new Set(
          authors
            .flatMap((a) => a.affiliations || [])
            .map((label) =>
              String(label).replace(/\s+/g, " ").trim().toLowerCase(),
            )
            .filter(
              (label) =>
                label &&
                !/nichd|national institute of child health|eunice kennedy shriver/.test(
                  label,
                ),
            ),
        ),
      ]
    : [];
  const nodes = new Map();
  let unmatched = 0;
  for (const label of labels) {
    const hash = digest(label),
      cached = db
        .prepare(
          "SELECT result FROM collaborator_affiliations WHERE hash=? AND rule=?",
        )
        .get(hash, COLLABORATOR_RULE);
    const result = cached
      ? JSON.parse(cached.result)
      : persistCollaboratorMatch(db, matcher(label));
    if (!cached)
      db.prepare("INSERT INTO collaborator_affiliations VALUES (?,?,?)").run(
        hash,
        COLLABORATOR_RULE,
        JSON.stringify(result),
      );
    recordCollaboratorMatches(db, authorList, hash, result);
    if (result.node) nodes.set(result.node.id, result.node);
    else if (result.status !== "internal") unmatched++;
  }
  removeMemberships(db, id);
  const year = Number.isInteger(w.year) ? w.year : 0;
  for (const node of nodes.values()) {
    db.prepare(
      "INSERT INTO collaborator_nodes VALUES (?,?) ON CONFLICT(id) DO UPDATE SET record=excluded.record",
    ).run(node.id, JSON.stringify(node));
    db.prepare("INSERT INTO collaborator_members VALUES (?,?,?)").run(
      id,
      node.id,
      year,
    );
  }
  db.prepare(
    "INSERT INTO collaborator_node_years SELECT node_id,year,1 FROM collaborator_members WHERE work_id=? ON CONFLICT(node_id,year) DO UPDATE SET papers=papers+1",
  ).run(id);
  db.prepare(
    `INSERT INTO collaborator_edge_years SELECT a.node_id,b.node_id,a.year,1 FROM collaborator_members a JOIN collaborator_members b ON a.work_id=b.work_id AND a.node_id<b.node_id WHERE a.work_id=? ON CONFLICT(source,target,year) DO UPDATE SET papers=papers+1`,
  ).run(id);
  db.prepare(
    "INSERT INTO collaborator_works VALUES (?,?,?,?,?,?,?) ON CONFLICT(work_id) DO UPDATE SET source_hash=excluded.source_hash,year=excluded.year,eligible=excluded.eligible,external=excluded.external,mapped=excluded.mapped,unmatched=excluded.unmatched",
  ).run(
    id,
    sourceHash,
    year,
    Number(eligible),
    Number(labels.length > 0),
    Number(nodes.size > 0),
    unmatched,
  );
  return true;
}
export function processCollaboratorChanges(db, { limit = 500, matcher } = {}) {
  if (matcher) customMatchers.set(db, matcher);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100000)
    throw Error("Invalid collaborator update budget");
  const pending = db
    .prepare("SELECT work_id FROM collaborator_dirty ORDER BY work_id LIMIT ?")
    .all(limit);
  const effectiveMatcher = matcher || customMatchers.get(db) || localCollaboratorMatcher();
  if (effectiveMatcher.available === false && pending.length)
    return { processed: 0, changed: 0, pending: collaboratorPending(db), revision: state(db, "revision") || "0", externalRequests: 0, paidCalls: 0, status: "reference_unavailable" };
  let changed = 0;
  for (let i = 0; i < pending.length; i += 50) {
    let batchChanged = 0;
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const { work_id: id } of pending.slice(i, i + 50)) {
        batchChanged += Number(
          refresh(db, id, effectiveMatcher),
        );
        db.prepare("DELETE FROM collaborator_dirty WHERE work_id=?").run(id);
      }
      if (batchChanged) {
        db.prepare(
          "INSERT INTO collaborator_state VALUES ('revision','1') ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1",
        ).run();
        db.prepare(
          "INSERT INTO collaborator_state VALUES ('updatedAt',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        ).run(new Date().toISOString());
      }
      db.exec("COMMIT");
      changed += batchChanged;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  if (!collaboratorPending(db) && state(db, "enabled") !== "1")
    db.prepare(
      "INSERT INTO collaborator_state VALUES ('enabled','1') ON CONFLICT(key) DO UPDATE SET value='1'",
    ).run();
  return {
    processed: pending.length,
    changed,
    pending: collaboratorPending(db),
    revision: state(db, "revision") || "0",
    externalRequests: 0,
    paidCalls: 0,
  };
}
export function collaboratorMap(db) {
  const byId = new Map();
  for (const row of db
    .prepare(
      "SELECT n.record,y.year,y.papers FROM collaborator_node_years y JOIN collaborator_nodes n ON n.id=y.node_id ORDER BY y.node_id,y.year",
    )
    .all()) {
    const n = JSON.parse(row.record);
    if (!byId.has(n.id)) byId.set(n.id, { ...n, papers: 0, years: {} });
    const node = byId.get(n.id);
    node.papers += row.papers;
    if (row.year) node.years[row.year] = row.papers;
  }
  const byEdge = new Map();
  for (const row of db
    .prepare(
      "SELECT * FROM collaborator_edge_years ORDER BY source,target,year",
    )
    .all()) {
    const key = row.source + "|" + row.target;
    if (!byEdge.has(key))
      byEdge.set(key, {
        source: row.source,
        target: row.target,
        papers: 0,
        years: {},
      });
    const edge = byEdge.get(key);
    edge.papers += row.papers;
    if (row.year) edge.years[row.year] = row.papers;
  }
  const counts = db
    .prepare(
      "SELECT coalesce(sum(eligible),0) corpus,coalesce(sum(external),0) sourcePapers,coalesce(sum(mapped),0) mappedPapers,coalesce(sum(unmatched),0) omittedAffiliations FROM collaborator_works",
    )
    .get();
  const bounds = db
    .prepare(
      "SELECT min(year) lo,max(year) hi FROM collaborator_works WHERE eligible=1 AND year>0",
    )
    .get();
  const mappedYears = Object.fromEntries(
    db
      .prepare(
        "SELECT year,count(*) n FROM collaborator_works WHERE mapped=1 AND year>0 GROUP BY year",
      )
      .all()
      .map((r) => [r.year, r.n]),
  );
  return {
    revision: state(db, "revision") || "0",
    updatedAt: state(db, "updatedAt") || null,
    meta: {
      ...counts,
      nodes: byId.size,
      minYear: bounds.lo || 1966,
      maxYear: Math.max(bounds.hi || 2026, new Date().getUTCFullYear()),
      mappedYears,
      reference: "Operator-supplied ROR v2 reference",
      live: true,
    },
    nodes: [...byId.values()].sort(
      (a, b) => b.papers - a.papers || a.id.localeCompare(b.id),
    ),
    edges: [...byEdge.values()].sort(
      (a, b) => b.papers - a.papers || a.source.localeCompare(b.source),
    ),
  };
}

export function collaboratorPaperRows(db, { node, from, through, offset = 0 }) {
  if (
    node !== "nichd" &&
    !db.prepare("SELECT 1 FROM collaborator_nodes WHERE id=?").get(node)
  )
    return null;
  const clause =
    node === "nichd"
      ? "m.mapped=1 AND m.year BETWEEN ? AND ?"
      : "m.node_id=? AND m.year BETWEEN ? AND ?";
  const fromSql =
    node === "nichd"
      ? "collaborator_works m JOIN works w ON w.id=m.work_id"
      : "collaborator_members m JOIN works w ON w.id=m.work_id";
  const params = node === "nichd" ? [from, through] : [node, from, through];
  const where = `WHERE w.review_status!='excluded' AND NOT EXISTS(SELECT 1 FROM paper_families f WHERE f.work_id=w.id AND f.canonical_work_id!=w.id) AND ${clause}`;
  return {
    total: db
      .prepare(`SELECT count(*) n FROM ${fromSql} ${where}`)
      .get(...params).n,
    rows: db
      .prepare(
        `SELECT w.* FROM ${fromSql} ${where} ORDER BY w.published DESC,w.title,w.id LIMIT 30 OFFSET ?`,
      )
      .all(...params, offset),
    offset,
    limit: 30,
    revision: state(db, "revision") || "0",
    updatedAt: state(db, "updatedAt") || null,
  };
}

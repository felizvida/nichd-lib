import { digest } from "./metadata-utils.mjs";
import { COLLABORATOR_RULE } from "./collaborator-state.mjs";

export const authorListId = (workId, authorsJson) =>
  digest({ workId, authorsJson });

// Capture source occurrences once, including missing data and inactive versions.
// These records do not verify people, employment or organization membership.
export function captureCollaboratorAffiliations(db, w, authors) {
  const id = authorListId(w.id, w.authors),
    at = new Date().toISOString();
  const inserted = db
    .prepare(
      "INSERT INTO collaborator_author_lists VALUES (?,?,?,?) ON CONFLICT(id) DO NOTHING",
    )
    .run(id, w.id, w.authors, at).changes;
  if (inserted) {
    const insert = db.prepare(
      "INSERT INTO collaborator_affiliation_observations VALUES (?,?,?,?,?,?,?,?,?,?)",
    );
    for (const [position, a] of authors.entries()) {
      const affiliations = a.affiliations?.length ? a.affiliations : [null];
      for (const [index, text] of affiliations.entries()) {
        const affiliation = text === null ? null : String(text),
          hash = affiliation
            ? digest(affiliation.replace(/\s+/g, " ").trim().toLowerCase())
            : null;
        insert.run(
          digest({ id, position, index }),
          id,
          position,
          text === null ? -1 : index,
          String(a.name || ""),
          a.orcid ? String(a.orcid) : null,
          affiliation,
          hash,
          affiliation ? "reported" : "missing_affiliation",
          at,
        );
      }
    }
  }
  return id;
}

export function persistCollaboratorMatch(db, result) {
  const { organization, ...compact } = result;
  if (organization) {
    db.prepare(
      "INSERT INTO collaborator_organizations VALUES (?,?,?,?,?,?) ON CONFLICT(id,reference_version) DO NOTHING",
    ).run(
      organization.id,
      organization.referenceVersion || "user-supplied",
      organization.label,
      organization.countryCode || null,
      JSON.stringify(organization),
      new Date().toISOString(),
    );
    compact.organizationId = organization.id;
    compact.referenceVersion = organization.referenceVersion || "user-supplied";
  }
  return compact;
}

export function recordCollaboratorMatches(db, listId, hash, result) {
  const raw = JSON.stringify(result),
    at = new Date().toISOString();
  const insert = db.prepare(
    "INSERT INTO collaborator_affiliation_matches VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
  );
  for (const observation of db
    .prepare(
      "SELECT id FROM collaborator_affiliation_observations WHERE author_list_id=? AND text_hash=?",
    )
    .all(listId, hash)) {
    insert.run(
      digest({ observation: observation.id, rule: COLLABORATOR_RULE, raw }),
      observation.id,
      COLLABORATOR_RULE,
      result.status,
      result.node?.id || null,
      result.organizationId || null,
      raw,
      at,
    );
  }
}

export function collaboratorPaperEvidence(db, workId, nodeId) {
  const w = db
    .prepare("SELECT * FROM works WHERE id=? AND review_status!='excluded'")
    .get(workId);
  if (
    !w ||
    db
      .prepare(
        "SELECT 1 FROM paper_families WHERE work_id=? AND canonical_work_id!=?",
      )
      .get(workId, workId)
  )
    return null;
  if (
    !db
      .prepare(
        `SELECT 1 FROM collaborator_members WHERE work_id=? ${nodeId === "nichd" ? "" : "AND node_id=?"}`,
      )
      .get(...(nodeId === "nichd" ? [workId] : [workId, nodeId]))
  )
    return null;
  const rows = db
    .prepare(
      `SELECT o.author_name,o.affiliation_text,m.status,g.label,g.id organization_id,json_extract(m.result_json,'$.referenceVersion') reference_version FROM collaborator_affiliation_observations o JOIN collaborator_affiliation_matches m ON m.observation_id=o.id LEFT JOIN collaborator_organizations g ON g.id=m.organization_id AND g.reference_version=COALESCE(json_extract(m.result_json,'$.referenceVersion'),'user-supplied') WHERE o.author_list_id=? AND m.rule=? AND m.node_id IS NOT NULL ${nodeId === "nichd" ? "" : "AND m.node_id=?"} ORDER BY o.author_position,o.affiliation_position`,
    )
    .all(
      ...(nodeId === "nichd"
        ? [authorListId(w.id, w.authors), COLLABORATOR_RULE]
        : [authorListId(w.id, w.authors), COLLABORATOR_RULE, nodeId]),
    );
  return rows.map((r) => ({
    author: r.author_name,
    affiliation: r.affiliation_text,
    method:
      r.status === "country"
        ? "Country explicitly reported; organization unresolved"
        : "Local ROR organization match",
    organization: r.organization_id
      ? { id: r.organization_id, label: r.label }
      : null,
    referenceVersion: r.reference_version || "user-supplied",
  }));
}

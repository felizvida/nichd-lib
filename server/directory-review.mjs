import { randomUUID } from "node:crypto";
import { z } from "zod";
import { directorySchema, hash } from "./directory-contract.mjs";

const record = z.object({
  id: z.string().min(1).max(200),
  name: z.string().min(1).max(500),
  username: z.string().max(100).nullable(),
  status: z.string().max(100),
  source_date: z.string().max(100).nullable(),
});
const bundleSchema = z.object({
  planId: z.string().regex(/^[a-f0-9]{64}$/),
  details: z
    .array(
      z.object({
        sourceId: z.string().regex(/^appcost:[A-Za-z0-9_-]+$/),
        reason: z.enum([
          "incompatible_name",
          "identity_conflict",
          "multiple_source_records_for_person",
          "stable_id_username_disagreement",
          "username_has_multiple_owners",
        ]),
        incoming: directorySchema.shape.data.shape.people.element,
        direct: record.nullable(),
        candidates: z.array(record).max(100),
        disposition: z.literal("hold_for_curator_identity_evidence"),
      }),
    )
    .min(1)
    .max(1000),
});
export const directoryDecisionSchema = z
  .object({
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    decision: z.enum(["same_person", "different_people", "uncertain"]),
    targetPersonId: z.string().min(1).max(200).nullable(),
    evidenceSource: z.string().trim().max(1000),
    evidenceDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable(),
    rationale: z.string().trim().min(12).max(3000),
    reviewedBy: z.string().trim().min(2).max(150),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.decision === "same_person" && !v.targetPersonId)
      ctx.addIssue({
        code: "custom",
        message: "Choose the matching library identity.",
        path: ["targetPersonId"],
      });
    if (v.decision !== "same_person" && v.targetPersonId)
      ctx.addIssue({
        code: "custom",
        message: "A held or rejected match cannot select an identity.",
        path: ["targetPersonId"],
      });
    if (
      v.decision !== "uncertain" &&
      (v.evidenceSource.length < 3 || !v.evidenceDate)
    )
      ctx.addIssue({
        code: "custom",
        message: "Record an evidence source and observation date.",
        path: ["evidenceSource"],
      });
    if (
      v.evidenceDate &&
      (!Number.isFinite(Date.parse(v.evidenceDate)) ||
        new Date(v.evidenceDate).toISOString().slice(0, 10) !==
          v.evidenceDate ||
        v.evidenceDate > new Date().toISOString().slice(0, 10))
    )
      ctx.addIssue({
        code: "custom",
        message: "Use a valid evidence date that is not in the future.",
        path: ["evidenceDate"],
      });
  });
const fail = (status, message) => {
  throw Object.assign(Error(message), { status });
};

export function initDirectoryReview(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS directory_review_batches(
      id TEXT PRIMARY KEY,source_plan_id TEXT UNIQUE NOT NULL,imported_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS directory_review_cases(
      id TEXT PRIMARY KEY,batch_id TEXT NOT NULL REFERENCES directory_review_batches(id),
      source_id TEXT NOT NULL,detail_json TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1,
      UNIQUE(batch_id,source_id));
    CREATE INDEX IF NOT EXISTS directory_review_active ON directory_review_cases(active,source_id);
    CREATE TABLE IF NOT EXISTS directory_review_decisions(
      id TEXT PRIMARY KEY,case_id TEXT NOT NULL REFERENCES directory_review_cases(id),
      context_hash TEXT NOT NULL,context_json TEXT NOT NULL,decision TEXT NOT NULL,target_person_id TEXT,
      evidence_source TEXT NOT NULL,evidence_date TEXT,rationale TEXT NOT NULL,
      reviewed_by TEXT NOT NULL,recorded_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS directory_review_history ON directory_review_decisions(case_id,recorded_at);
  `);
}

// Operator-only staging. This imports review cases, never people or identity links.
export function importDirectoryReviewBundle(db, input) {
  const bundle = bundleSchema.parse(input);
  if (
    new Set(bundle.details.map((d) => d.sourceId)).size !==
      bundle.details.length ||
    bundle.details.some((d) => d.sourceId !== d.incoming.sourceId)
  )
    fail(400, "Review bundle contains inconsistent source identities.");
  const id = hash(bundle);
  db.exec("BEGIN IMMEDIATE");
  try {
    initDirectoryReview(db);
    const old = db
      .prepare("SELECT id FROM directory_review_batches WHERE source_plan_id=?")
      .get(bundle.planId);
    if (old) {
      if (old.id !== id)
        fail(409, "The source plan already has different review evidence.");
      db.exec("ROLLBACK");
      return { imported: 0, replay: true };
    }
    db.prepare(
      "INSERT INTO directory_review_batches(id,source_plan_id,imported_at) VALUES (?,?,?)",
    ).run(id, bundle.planId, new Date().toISOString());
    db.exec("UPDATE directory_review_cases SET active=0 WHERE active=1");
    for (const detail of bundle.details)
      db.prepare(
        "INSERT INTO directory_review_cases(id,batch_id,source_id,detail_json,active) VALUES (?,?,?,?,1)",
      ).run(
        hash({ batch: id, sourceId: detail.sourceId }),
        id,
        detail.sourceId,
        JSON.stringify(detail),
      );
    db.exec("COMMIT");
    return { imported: bundle.details.length, replay: false };
  } catch (e) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw e;
  }
}

function currentContext(db, detail) {
  const link =
    db
      .prepare(
        "SELECT * FROM directory_identity_links WHERE source_system='appcost' AND source_key=?",
      )
      .get(detail.sourceId) || null;
  const ids = new Set(
    [
      detail.sourceId,
      link?.person_id,
      detail.direct?.id,
      ...detail.candidates.map((p) => p.id),
    ].filter(Boolean),
  );
  if (detail.incoming.username)
    for (const row of db
      .prepare("SELECT id FROM people WHERE lower(username)=?")
      .all(detail.incoming.username))
      ids.add(row.id);
  const people = [...ids].sort().flatMap((id) => {
    const p = db
      .prepare(
        "SELECT id,name,username,status,role,source_date,last_seen FROM people WHERE id=?",
      )
      .get(id);
    if (!p) return [];
    return [
      {
        ...p,
        aliases: db
          .prepare(
            "SELECT name,source FROM aliases WHERE person_id=? ORDER BY normalized,source",
          )
          .all(id),
        roleClaims: db
          .prepare(
            "SELECT role,title,source,as_of FROM person_role_claims WHERE person_id=? AND valid_to IS NULL ORDER BY as_of DESC,source,role,title",
          )
          .all(id),
      },
    ];
  });
  return { link, people };
}
function caseDetails(db, row) {
  const detail = JSON.parse(row.detail_json),
    context = currentContext(db, detail);
  const contextHash = hash({ detail, context });
  const history = db
    .prepare(
      `SELECT d.*,c.active FROM directory_review_decisions d
    JOIN directory_review_cases c ON c.id=d.case_id WHERE c.source_id=? ORDER BY d.rowid DESC LIMIT 50`,
    )
    .all(row.source_id)
    .map((r) => {
      const { context_json, ...entry } = r;
      return {
        ...entry,
        targetName:
          JSON.parse(context_json).people.find(
            (p) => p.id === r.target_person_id,
          )?.name || null,
      };
    });
  const latest =
    db
      .prepare(
        "SELECT id,decision,context_hash FROM directory_review_decisions WHERE case_id=? ORDER BY rowid DESC LIMIT 1",
      )
      .get(row.id) || null;
  const stale = Boolean(latest && latest.context_hash !== contextHash);
  return {
    id: row.id,
    sourceId: row.source_id,
    sourcePlanId: db
      .prepare("SELECT source_plan_id FROM directory_review_batches WHERE id=?")
      .get(row.batch_id).source_plan_id,
    reason: detail.reason,
    incoming: detail.incoming,
    original: { direct: detail.direct, candidates: detail.candidates },
    current: context,
    state: stale ? "stale" : latest?.decision || "pending",
    latest,
    history,
    fingerprint: hash({
      id: row.id,
      contextHash,
      latestDecisionId: latest?.id || null,
    }),
    contextHash,
    active: Boolean(row.active),
  };
}
export function directoryReviewQueue(
  db,
  { status = "pending", limit = 20, offset = 0 } = {},
) {
  const ownRead = !db.isTransaction;
  if (ownRead) db.exec("BEGIN");
  try {
    const rows = db
      .prepare(
        "SELECT * FROM directory_review_cases WHERE active=1 ORDER BY source_id",
      )
      .all();
    const all = rows.map((r) => caseDetails(db, r));
    const counts = {
      cases: all.length,
      pending: 0,
      same_person: 0,
      different_people: 0,
      uncertain: 0,
      stale: 0,
    };
    for (const c of all) counts[c.state]++;
    const items = all.filter(
      (c) =>
        status === "all" ||
        (status === "decided"
          ? ["same_person", "different_people"].includes(c.state)
          : ["pending", "uncertain", "stale"].includes(c.state)),
    );
    return {
      total: items.length,
      counts,
      offset,
      limit,
      items: items.slice(offset, offset + limit),
      identityChangesApplied: false,
    };
  } finally {
    if (ownRead) db.exec("ROLLBACK");
  }
}
export function recordDirectoryDecision(db, id, input) {
  const body = directoryDecisionSchema.parse(input);
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = db
      .prepare("SELECT * FROM directory_review_cases WHERE id=?")
      .get(id);
    if (!row) fail(404, "Directory review case not found.");
    if (!row.active)
      fail(409, "A newer source batch is available. Reload before reviewing.");
    const current = caseDetails(db, row);
    if (current.fingerprint !== body.fingerprint)
      fail(
        409,
        "Evidence or a review decision changed. Reload before reviewing.",
      );
    if (
      body.targetPersonId &&
      !current.current.people.some((p) => p.id === body.targetPersonId)
    )
      fail(400, "Choose an identity shown in this case.");
    db.prepare(
      `INSERT INTO directory_review_decisions(id,case_id,context_hash,context_json,decision,target_person_id,evidence_source,evidence_date,rationale,reviewed_by,recorded_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      randomUUID(),
      id,
      current.contextHash,
      JSON.stringify(current.current),
      body.decision,
      body.targetPersonId,
      body.evidenceSource,
      body.evidenceDate,
      body.rationale,
      body.reviewedBy,
      new Date().toISOString(),
    );
    db.exec("COMMIT");
    return { recorded: true, identityChangesApplied: false };
  } catch (e) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw e;
  }
}

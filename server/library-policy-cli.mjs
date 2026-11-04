import { DatabaseSync } from "node:sqlite";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { gzipSync } from "node:zlib";
import path from "node:path";
import assert from "node:assert/strict";
import { openDb } from "./db.mjs";
import { digest, normalizeDoi } from "./metadata-utils.mjs";
import { jatsMetadata } from "./stored-metadata.mjs";
import { fundingFromObservation, indexFunding } from "./funding.mjs";
import {
  INCLUSION_RULE,
  verifiedAuthors,
  refreshWorkScope,
  reconcileVisibleCanonicals,
  fundingWatchlist,
} from "./library-policy.mjs";
import {
  abstractIndexStatus,
  abstractIndexModel,
  ABSTRACT_INDEX_DIMENSIONS,
  ABSTRACT_INDEX_SCHEMA,
  pruneSemanticIndex,
} from "./semantic-index.mjs";
import { auditColorCoverage } from "./audit-color-coverage.mjs";
const root = path.resolve(process.env.DATA_DIR || "data");
export function buildInclusionPlan(db, dataRoot) {
  const funding = [],
    failures = [];
  for (const o of db
    .prepare(
      "SELECT id,work_id,source,raw_json FROM observations WHERE source IN ('europepmc','pubmed','crossref','openalex')",
    )
    .iterate()) {
    const rows = fundingFromObservation(o.source, JSON.parse(o.raw_json));
    if (rows.length)
      funding.push({
        workId: o.work_id,
        source: o.source,
        sourceId: o.id,
        rows,
      });
  }
  let filesChecked = 0;
  for (const f of db
    .prepare(
      "SELECT f.*,w.pmcid,w.doi FROM files f JOIN works w ON w.id=f.work_id WHERE media_type='application/xml'",
    )
    .iterate()) {
    filesChecked++;
    try {
      const target = path.resolve(dataRoot, f.relative_path);
      assert.ok(target.startsWith(path.resolve(dataRoot) + path.sep));
      const xml = readFileSync(target);
      assert.equal(digest(xml), f.sha256, "Stored checksum mismatch");
      const m = jatsMetadata(xml.toString("utf8"));
      assert.ok(
        (m.pmcid && m.pmcid === f.pmcid) ||
          (m.doi && m.doi === normalizeDoi(f.doi)),
        "Stored XML article identity mismatch",
      );
      if (m.funding.length)
        funding.push({
          workId: f.work_id,
          source: "stored_xml",
          sourceId: f.id,
          rows: m.funding,
        });
    } catch (e) {
      failures.push({ workId: f.work_id, fileId: f.id, error: e.message });
    }
  }
  const funded = new Set(funding.map((f) => f.workId));
  if (
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE name='paper_funding_evidence'",
      )
      .get()
  )
    for (const r of db
      .prepare("SELECT DISTINCT work_id FROM paper_funding_evidence")
      .iterate())
      funded.add(r.work_id);
  const records = [];
  for (const w of db.prepare("SELECT * FROM works ORDER BY id").iterate())
    records.push({
      id: w.id,
      title: w.title,
      doi: w.doi,
      reviewStatus: w.review_status,
      verifiedAuthors: verifiedAuthors(db, w),
      nichdFunded: funded.has(w.id),
    });
  return {
    rule: INCLUSION_RULE,
    funding,
    records,
    failures,
    summary: {
      scannedRecords: records.length,
      filesChecked,
      currentlyActive: records.filter((r) => r.reviewStatus !== "excluded")
        .length,
      newlyWithheld: records.filter(
        (r) => r.reviewStatus !== "excluded" && !r.verifiedAuthors,
      ).length,
      eligibleActive: records.filter(
        (r) => r.reviewStatus !== "excluded" && r.verifiedAuthors,
      ).length,
      nichdFunded: funded.size,
      fundingWithoutVerifiedAffiliation: records.filter(
        (r) => r.nichdFunded && !r.verifiedAuthors,
      ).length,
      fundedAffiliatedActive: records.filter(
        (r) =>
          r.nichdFunded && r.verifiedAuthors && r.reviewStatus !== "excluded",
      ).length,
      fundingObservations: funding.length,
    },
  };
}
export function applyInclusionPlan(db, plan, dataRoot) {
  if (plan.failures.length)
    throw Error(
      "Stored source failures require review before applying inclusion policy",
    );
  const before = {
    createdAt: new Date().toISOString(),
    rule: INCLUSION_RULE,
    settings: db
      .prepare("SELECT * FROM settings WHERE key='library_inclusion_policy'")
      .all(),
    statuses: db.prepare("SELECT id,review_status,updated_at FROM works").all(),
    families: db.prepare("SELECT * FROM paper_families").all(),
    scope: db.prepare("SELECT * FROM library_scope").all(),
    watchlist: db.prepare("SELECT * FROM funding_only_watchlist").all(),
    existingFundingIds: db
      .prepare("SELECT id FROM paper_funding_evidence")
      .all(),
    semanticDocuments: [],
  };
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const f of plan.funding)
      indexFunding(db, f.workId, f.source, f.sourceId, f.rows);
    db.prepare(
      "INSERT INTO settings VALUES ('library_inclusion_policy',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    ).run(
      JSON.stringify({
        enabled: true,
        rule: INCLUSION_RULE,
        authorAffiliationRequired: true,
        fundingIsNotAffiliation: true,
        dirFocus: true,
        enabledAt: new Date().toISOString(),
      }),
    );
    for (const r of plan.records) refreshWorkScope(db, r.id, { enforce: true });
    const canonicalRowsChanged = reconcileVisibleCanonicals(db);
    const stale = db
      .prepare(
        `SELECT d.* FROM semantic_documents d LEFT JOIN works w ON w.id=d.work_id LEFT JOIN paper_families f ON f.work_id=w.id
      WHERE w.id IS NULL OR w.review_status='excluded' OR trim(coalesce(w.abstract,''))=''
      OR (f.work_id IS NOT NULL AND f.canonical_work_id!=w.id) OR d.model!=? OR d.dimensions!=? OR d.schema_version!=?`,
      )
      .all(
        abstractIndexModel(),
        ABSTRACT_INDEX_DIMENSIONS,
        ABSTRACT_INDEX_SCHEMA,
      );
    before.semanticDocuments = stale.map((d) => ({
      ...d,
      vectorBase64: Buffer.from(
        db
          .prepare("SELECT embedding FROM semantic_vectors_v1 WHERE rowid=?")
          .get(d.id).embedding,
      ).toString("base64"),
    }));
    const dir = path.join(dataRoot, "operations");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const recovery = path.join(
      dir,
      `verified-author-policy-${new Date().toISOString().replaceAll(":", "-")}-recovery.json.gz`,
    );
    writeFileSync(recovery, gzipSync(JSON.stringify(before)), {
      mode: 0o600,
      flag: "wx",
    });
    const prunedSemanticDocuments = pruneSemanticIndex(db);
    assert.equal(
      db
        .prepare(
          "SELECT count(*) n FROM works w LEFT JOIN library_scope s ON s.work_id=w.id WHERE w.review_status!='excluded' AND coalesce(s.verified_author_count,0)=0",
        )
        .get().n,
      0,
    );
    db.exec("COMMIT");
    return {
      recovery,
      canonicalRowsChanged,
      prunedSemanticDocuments,
      summary: plan.summary,
      index: abstractIndexStatus(db),
      color: auditColorCoverage(db),
      fundingSideProduct: fundingWatchlist(db).length,
    };
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
if (import.meta.url === `file://${process.argv[1]}`) {
  const mode = process.argv[2] || "audit";
  if (!["audit", "apply"].includes(mode)) throw Error("Use audit or apply");
  const db =
    mode === "apply"
      ? openDb()
      : new DatabaseSync(path.join(root, "nichd-pub.sqlite"), {
          readOnly: true,
        });
  try {
    db.exec("PRAGMA temp_store=MEMORY");
    const plan = buildInclusionPlan(db, root);
    console.log(
      JSON.stringify(
        mode === "audit"
          ? {
              summary: plan.summary,
              failures: plan.failures,
              withheld: plan.records.filter(
                (r) => r.reviewStatus !== "excluded" && !r.verifiedAuthors,
              ),
            }
          : applyInclusionPlan(db, plan, root),
      ),
    );
  } finally {
    db.close();
  }
}

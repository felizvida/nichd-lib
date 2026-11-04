import express from "express";
import { scheduleMetadataUpdates } from "./metadata-worker.mjs";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { timingSafeEqual } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  publicWork,
  publicWorks,
  getSetting,
  implausibleDate,
  normalizeName,
  dbRevision,
} from "./db.mjs";
import { compressResponses } from "./http-compression.mjs";
import { bibliographyRIS, renderBibliographyPDF } from "./bibliography.mjs";
import { publicationWordRows, renderPublicationsWord } from "./publications-word.mjs";
import { keywordClause } from "./keyword-search.mjs";
import {
  aiStatus,
  generate,
  semanticSearch,
  embedSemanticQuery,
} from "./ai.mjs";
import { researchSearch } from "./research-search.mjs";
import { searchWithPlan } from "./research-planner.mjs";
import { generateResearch } from "./research-assistant.mjs";
import { duplicateReviewClue } from "./automatic-versions.mjs";
import {
  inclusionEnabled,
  verifiedAuthors,
  refreshWorkScope,
  reconcileVisibleCanonicals,
  fundingWatchlist,
} from "./library-policy.mjs";
import { pruneSemanticIndex } from "./semantic-index.mjs";
import {
  loadPublicationContext,
  publicationKind,
} from "./publication-stage.mjs";
import { harvestStatus } from "./harvest.mjs";
import {
  monthlyPublications,
  reportHTML,
  reportCSV,
  snapshotMonthlyDraft,
} from "./publications.mjs";
import { indexAuthors, syncFamilies, authorFingerprint } from "./knowledge.mjs";
import { DIR_ALUM_SQL, CURRENT_IC_SQL } from "./alumni.mjs";
import {
  identityResolutionQueue,
  identityResolutionSummary,
  requestIdentityRetry,
  syncIdentityInventory,
} from "./identity-workflow.mjs";
import { directoryRevision, recordResolutionEvent } from "./identity-state.mjs";
import { directoryReviewQueue, recordDirectoryDecision } from "./directory-review.mjs";
import { digest } from "./metadata-utils.mjs";
import { gzipSync } from "node:zlib";
import {
  collaboratorMap,
  collaboratorPaperRows,
  processCollaboratorChanges,
} from "./collaborator-index.mjs";
import { COLLABORATOR_RULE } from "./collaborator-state.mjs";
import { collaboratorPaperEvidence } from "./collaborator-evidence.mjs";

const decodeWork = (row) => ({
  ...row,
  authors: JSON.parse(row.authors),
  topics: JSON.parse(row.topics),
});
// Ranked search hits in result order, loaded and presented as one page.
function presentRankedWorks(db, hits, extra) {
  const ids = hits.map((r) => r.workId);
  const rows = new Map(
    db
      .prepare(
        "SELECT * FROM works WHERE id IN (SELECT value FROM json_each(?))",
      )
      .all(JSON.stringify(ids))
      .map((w) => [w.id, w]),
  );
  const present = publicWorks(
    db,
    ids.map((id) => rows.get(id)),
  );
  let index = 0;
  return hits.map((hit) => ({
    ...(rows.has(hit.workId) ? present[index++] : null),
    ...extra(hit),
  }));
}
// Roles whose verified identities can be centred in the coauthor graph.
const ACTIVE_DIR_GRAPH_ROLES = new Set([
  "pi",
  "staff_scientist",
  "trainee",
  "special_volunteer",
  "research_support_staff",
  "administrative_staff",
  "contractor",
  "dir_other",
]);
function filters(db, query) {
  const clauses = ["w.review_status!='excluded'"],
    params = [];
  if (query.versions !== "all")
    clauses.push(
      "NOT EXISTS(SELECT 1 FROM paper_families f WHERE f.work_id=w.id AND f.canonical_work_id!=w.id)",
    );
  if (query.q) {
    const keyword = keywordClause(db, query.q);
    clauses.push(keyword.sql);
    params.push(...keyword.params);
  }
  if (query.year) {
    clauses.push("w.year=?");
    params.push(Number(query.year) || 0);
  }
  if (query.topic) {
    clauses.push(
      "(EXISTS(SELECT 1 FROM paper_terms t JOIN paper_families f ON f.work_id=t.work_id WHERE f.canonical_work_id=w.id AND t.label=?) OR EXISTS(SELECT 1 FROM json_each(w.topics) WHERE value=?))",
    );
    params.push(String(query.topic));
    params.push(String(query.topic));
  }
  if (query.access === "local")
    clauses.push(
      "(EXISTS(SELECT 1 FROM files WHERE work_id=w.id) OR EXISTS(SELECT 1 FROM paper_families f JOIN files x ON x.work_id=f.work_id WHERE f.canonical_work_id=w.id))",
    );
  if (query.access === "open") clauses.push("w.oa=1");
  if (query.review === "included") clauses.push("w.review_status='included'");
  if (query.person) {
    clauses.push(
      "EXISTS(SELECT 1 FROM matches WHERE work_id=w.id AND person_id=?)",
    );
    params.push(String(query.person));
  }
  if (query.author) {
    // Same identity and version rules as the coauthor graph's totals: any
    // version of the paper counts, and a verified person matches by person ID.
    const author = String(query.author);
    clauses.push(
      `w.id IN (SELECT COALESCE(f.canonical_work_id,a.work_id) FROM authorships a
        LEFT JOIN paper_families f ON f.work_id=a.work_id
        WHERE a.author_id=? OR (a.identity_status='verified' AND a.person_id=?))`,
    );
    params.push(author, author.startsWith("person:") ? author.slice(7) : null);
  }
  if (query.ids) {
    const ids = String(query.ids).split(",").slice(0, 200);
    clauses.push(
      `(w.id IN (${ids.map(() => "?").join(",")}) OR w.id IN (SELECT canonical_work_id FROM paper_families WHERE work_id IN (${ids.map(() => "?").join(",")})))`,
    );
    params.push(...ids, ...ids);
  }
  return {
    where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "",
    params,
  };
}
export function createApp(
  db,
  {
    dataRoot = path.resolve(process.env.DATA_DIR || "data"),
    accessToken = process.env.APP_ACCESS_TOKEN || "",
    curatorToken = process.env.APP_CURATOR_TOKEN || accessToken,
    publicRead = process.env.APP_PUBLIC_READ === "true",
    publicAI = publicRead && process.env.APP_PUBLIC_AI === "true",
    searchEmbedding = embedSemanticQuery,
    searchInterpretation,
    interpretationEnabled = process.env.RESEARCH_INTERPRETATION_ENABLED ===
      "true",
    apiRequestLimit = 180,
    searchRequestLimit = 30,
    collaboratorMatcher,
    pdfRenderer = renderBibliographyPDF,
  } = {},
) {
  const app = express();
  scheduleMetadataUpdates(db);
  let cachedCollaborators;
  const presentRanked = (hits, extra) => presentRankedWorks(db, hits, extra);
  app.disable("x-powered-by");
  app.use(compressResponses());
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", "data:", "blob:"],
          fontSrc: ["'self'"],
          connectSrc: ["'self'"],
          frameSrc: ["'self'", "blob:"],
          objectSrc: ["'none'"],
          upgradeInsecureRequests: null,
        },
      },
      crossOriginEmbedderPolicy: false,
    }),
  );
  app.use(express.json({ limit: "24kb" }));
  const api = express.Router();
  api.use((req, res, next) => {
    if (
      !accessToken &&
      !["127.0.0.1", "localhost", "[::1]"].includes(req.hostname)
    )
      return res
        .status(403)
        .json({ error: "Local preview accepts loopback hostnames only." });
    if (accessToken) {
      const token = req.get("authorization")?.replace(/^Bearer /, "") || "";
      const matches = (expected) => {
        const a = Buffer.from(token),
          b = Buffer.from(expected);
        return a.length === b.length && timingSafeEqual(a, b);
      };
      const curator = matches(curatorToken);
      if (!curator && !matches(accessToken) && !publicRead)
        return res
          .status(401)
          .json({ error: "An application access token is required." });
      res.locals.role = curator ? "curator" : "reader";
    } else {
      res.locals.role = publicRead ? "reader" : "curator";
    }
    if (
      /^\/(people|duplicate-candidates|identity-resolution|directory-review)(\/|$)/i.test(
        req.path,
      ) &&
      res.locals.role !== "curator"
    )
      return res
        .status(403)
        .json({ error: "Curator access is required for this section." });
    const publicAIAction = publicAI && ["/ai", "/semantic"].includes(req.path);
    const publicSearchAction = publicRead && req.path === "/search";
    // A bibliography download has the same reader scope as GET /export.
    const bibliographyAction = req.method === "POST" && req.path === "/export";
    if (
      !["GET", "HEAD"].includes(req.method) &&
      res.locals.role !== "curator" &&
      !publicAIAction &&
      !publicSearchAction &&
      !bibliographyAction
    )
      return res.status(403).json({
        error: "Curator access is required for this action.",
      });
    if (!["GET", "HEAD"].includes(req.method) && req.get("origin")) {
      const origin = new URL(req.get("origin"));
      const requestHost = req.get("host")?.split(":")[0];
      if (origin.hostname !== requestHost)
        return res
          .status(403)
          .json({ error: "Cross-origin writes are not allowed." });
    }
    res.set("Cache-Control", "no-store");
    if (
      !["GET", "HEAD"].includes(req.method) &&
      !["/search", "/ai", "/semantic", "/export"].includes(req.path)
    )
      res.once("finish", () => scheduleMetadataUpdates(db));
    next();
  });
  api.use(
    rateLimit({
      windowMs: 60000,
      limit: apiRequestLimit,
      standardHeaders: "draft-8",
      legacyHeaders: false,
    }),
  );
  // Status counts are recomputed only after a database change (any connection)
  // or a month boundary, then shared by every poll; the ETag lets the app
  // skip re-rendering when nothing moved.
  let statusCache = null;
  const statusSnapshot = () => {
    const revision = `${dbRevision(db)}:${new Date().toISOString().slice(0, 7)}`;
    if (statusCache?.revision === revision) return statusCache;
    const scalar = (sql) => db.prepare(sql).get().n;
    const body = {
      directory: getSetting(db, "directory"),
      inclusionPolicy: getSetting(db, "library_inclusion_policy"),
      ai: aiStatus(db),
      counts: {
        papers: scalar(
          "SELECT count(*) n FROM works w WHERE review_status!='excluded' AND NOT EXISTS(SELECT 1 FROM paper_families f WHERE f.work_id=w.id AND f.canonical_work_id!=w.id)",
        ),
        versions: scalar(
          "SELECT count(*) n FROM works WHERE review_status!='excluded'",
        ),
        verifiedAuthors: scalar(
          "SELECT count(DISTINCT person_id) n FROM authorships WHERE identity_status='verified'",
        ),
        unresolvedAuthorships: scalar(
          "SELECT count(*) n FROM authorships WHERE identity_status!='verified'",
        ),
        duplicateReview: scalar(
          "SELECT count(*) n FROM duplicate_candidates d JOIN works a ON a.id=d.left_id JOIN works b ON b.id=d.right_id WHERE d.status='review' AND a.review_status!='excluded' AND b.review_status!='excluded'",
        ),
        excluded: scalar(
          "SELECT count(*) n FROM works WHERE review_status='excluded'",
        ),
        people: scalar("SELECT count(*) n FROM people"),
        current: scalar("SELECT count(*) n FROM people WHERE status='current'"),
        alumni: scalar("SELECT count(*) n FROM people WHERE status='alumni'"),
        dirAlumni: scalar(
          `SELECT count(*) n FROM people p WHERE ${DIR_ALUM_SQL}`,
        ),
        otherAlumni: scalar(
          `SELECT count(*) n FROM people p WHERE p.status='alumni' AND NOT ${DIR_ALUM_SQL}`,
        ),
        unresolved: scalar(
          "SELECT count(*) n FROM people WHERE status='unresolved'",
        ),
        local: scalar("SELECT count(DISTINCT work_id) n FROM files"),
        included: scalar(
          "SELECT count(*) n FROM works WHERE review_status='included'",
        ),
        pendingMatches: scalar(
          "SELECT count(*) n FROM matches WHERE status='review'",
        ),
      },
      sources: db
        .prepare(
          "SELECT source,max(lastRun) lastRun,sum(received) received FROM (SELECT source,finished_at lastRun,records received FROM collection_runs WHERE status='complete' UNION ALL SELECT source,updated_at lastRun,retained received FROM harvest_tasks WHERE status='complete') GROUP BY source",
        )
        .all(),
      years: db
        .prepare(
          "SELECT DISTINCT year FROM works WHERE year IS NOT NULL AND review_status!='excluded' ORDER BY year DESC",
        )
        .all()
        .map((r) => r.year),
      harvest: harvestStatus(db),
      metadataDatabases: getSetting(db, "analysis_export"),
      dailyRefresh: getSetting(db, "daily-refresh"),
      dailySchedule: getSetting(db, "daily-schedule"),
      dailyLastSuccess:
        db
          .prepare(
            "SELECT day,finished_at FROM update_runs WHERE status='complete' ORDER BY day DESC LIMIT 1",
          )
          .get() || null,
      archivePolicy: getSetting(db, "archive-policy"),
    };
    statusCache = { revision, body, hash: digest(body).slice(0, 32) };
    return statusCache;
  };
  api.get("/status", (req, res) => {
    const snapshot = statusSnapshot();
    const access = {
      role: res.locals.role,
      canCurate: res.locals.role === "curator",
      canUseAI: publicAI || res.locals.role === "curator",
      publicRead,
    };
    const etag = `"status:${snapshot.hash}:${digest(access).slice(0, 12)}"`;
    res.set("ETag", etag);
    if (req.get("if-none-match") === etag) return res.status(304).end();
    res.json({ access, ...snapshot.body });
  });
  api.post("/auth/curator", (_req, res) =>
    res.json({ authenticated: true, role: "curator" }),
  );
  api.get("/publications", (req, res) => {
    const report = monthlyPublications(db, req.query);
    const offset = Math.max(0, Number(req.query.offset) || 0),
      limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    res.json({
      ...report,
      rows: report.rows.slice(offset, offset + limit),
      offset,
      limit,
      drafts: report.period !== "month" ? [] : db
        .prepare(
          "SELECT id,month,basis,generated_at FROM publication_drafts WHERE month=? AND basis=? ORDER BY generated_at DESC",
        )
        .all(report.month, report.basis),
    });
  });
  api.get("/publications/export", async (req, res) => {
    const report = monthlyPublications(db, req.query),
      format = String(req.query.format || "pdf");
    if (!["html", "csv", "pdf", "docx"].includes(format))
      return res.status(400).json({ error: "Select pdf, docx, html or csv" });
    if (report.period === "year" && format !== "docx")
      return res.status(400).json({ error: "Yearly export is available in Word format" });
    const content = format === "pdf" ? await pdfRenderer({
      title: "Recent publications", subtitle: `${report.label} · ${report.basis === "discovery" ? "Discovered" : "Published"}`,
      rows: report.rows, generatedAt: report.generatedAt,
    }) : format === "docx" ? renderPublicationsWord({ ...report, rows: publicationWordRows(db, report.rows) }) : format === "html" ? reportHTML(report) : reportCSV(report);
    res
      .type(format === "docx" ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document" : format === "pdf" ? "application/pdf" : format === "html" ? "text/html" : "text/csv")
      .attachment(
        `nichd-publications-${report.period === "year" ? "year-" + report.year : report.period === "week" ? "week-" + report.week : report.month}-${report.basis}.${format}`,
      )
      .send(content);
  });
  api.post("/publications/snapshot", (req, res) =>
    res.json(
      snapshotMonthlyDraft(
        db,
        String(req.body.month || ""),
        String(req.body.basis || "publication"),
      ),
    ),
  );
  api.get("/publications/drafts/:id", (req, res) => {
    const draft = db
      .prepare("SELECT content_json FROM publication_drafts WHERE id=?")
      .get(req.params.id);
    if (!draft) return res.status(404).json({ error: "Draft not found" });
    res
      .type("text/html")
      .attachment(`nichd-publications-${req.params.id}.html`)
      .send(reportHTML(JSON.parse(draft.content_json)));
  });
  api.get("/directory-review", (req, res) => {
    const query = z.object({
      status:z.enum(["pending","decided","all"]).default("pending"),
      limit:z.coerce.number().int().min(1).max(50).default(20),
      offset:z.coerce.number().int().min(0).default(0),
    }).parse(req.query);
    res.json(directoryReviewQueue(db,query));
  });
  api.post("/directory-review/:id/decision", (req, res) => {
    res.json(recordDirectoryDecision(db,req.params.id,req.body));
  });
  api.get("/identity-resolution", (req, res) => {
    const fromYear =
      req.query.fromYear === "all"
        ? null
        : z.coerce
            .number()
            .int()
            .min(1900)
            .max(2200)
            .parse(req.query.fromYear || new Date().getUTCFullYear() - 1);
    res.json(
      identityResolutionQueue(db, {
        fromYear,
        triage: z.enum(["all","attention","evidence","roles"]).parse(req.query.triage || "all"),
        status: req.query.status ? String(req.query.status) : null,
        limit: z.coerce
          .number()
          .int()
          .min(1)
          .max(100)
          .parse(req.query.limit || 30),
        offset: z.coerce
          .number()
          .int()
          .min(0)
          .parse(req.query.offset || 0),
      }),
    );
  });
  api.get("/identity-resolution/summary", (req, res) =>
    res.json(identityResolutionSummary(db)),
  );
  api.post("/identity-resolution/:id/:position/retry", (req, res) => {
    const body = z
      .object({
        sourceHash: z.string().length(64),
        basis: z.string().min(12).max(1500),
      })
      .parse(req.body);
    try {
      res.json(
        requestIdentityRetry(
          db,
          req.params.id,
          z.coerce.number().int().min(-1).parse(req.params.position),
          body,
        ),
      );
    } catch (e) {
      if (e.message === "stale_identity_case")
        return res.status(409).json({
          error: "Source evidence changed. Reload this case before reviewing.",
        });
      if (e.message === "publication_identifier_unavailable")
        return res.status(400).json({
          error:
            "This record has no DOI or PMID for an automatic metadata check. Review independent source evidence instead.",
        });
      throw e;
    }
  });
  api.post("/works/:id/authors/:position/identity", (req, res) => {
    const body = z
      .object({
        personId: z.string().min(1),
        decision: z.enum(["verified", "rejected"]),
        basis: z.string().min(12).max(1500),
        fingerprint: z.string().length(64),
        sourceHash: z.string().length(64),
      })
      .parse(req.body);
    const position = z.coerce.number().int().min(0).parse(req.params.position);
    const row = db
      .prepare("SELECT authors FROM works WHERE id=?")
      .get(req.params.id);
    if (!row || !JSON.parse(row.authors)[position])
      return res.status(404).json({ error: "Authorship not found" });
    if (!db.prepare("SELECT 1 FROM people WHERE id=?").get(body.personId))
      return res.status(404).json({ error: "Directory person not found" });
    db.exec("BEGIN IMMEDIATE");
    try {
      const current = db
        .prepare("SELECT authors FROM works WHERE id=?")
        .get(req.params.id);
      if (
        !current ||
        authorFingerprint(JSON.parse(current.authors)[position]) !==
          body.fingerprint ||
        digest(JSON.parse(current.authors)[position]) !== body.sourceHash
      ) {
        db.exec("ROLLBACK");
        return res
          .status(409)
          .json({ error: "Source author changed. Reload before reviewing." });
      }
      const previous = db
        .prepare(
          "SELECT * FROM identity_reviews WHERE work_id=? AND position=?",
        )
        .get(req.params.id, position);
      recordResolutionEvent(db, {
        id: digest({
          event: "curator_identity_review",
          workId: req.params.id,
          position,
          previous,
          body,
        }),
        workId: req.params.id,
        position,
        sourceHash: digest(JSON.parse(current.authors)[position]),
        revision: directoryRevision(db) || 0,
        event: "curator_identity_review",
        previous,
        result: body,
        at: new Date().toISOString(),
      });
      db.prepare(
        "INSERT OR REPLACE INTO identity_reviews VALUES (?,?,?,?,?,CURRENT_TIMESTAMP)",
      ).run(req.params.id, position, body.personId, body.decision, body.basis);
      db.prepare(
        "INSERT OR REPLACE INTO identity_review_bindings VALUES (?,?,?)",
      ).run(
        req.params.id,
        position,
        authorFingerprint(JSON.parse(row.authors)[position]),
      );
      indexAuthors(db, req.params.id, JSON.parse(row.authors));
      refreshWorkScope(db, req.params.id);
      reconcileVisibleCanonicals(db, [req.params.id]);
      pruneSemanticIndex(db);
      syncIdentityInventory(db, {
        workIds: new Set([req.params.id]),
        transaction: false,
      });
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    res.json({ reviewed: true, decision: body.decision });
  });
  api.post("/paper-relationships/review", (req, res) => {
    const body = z
      .object({
        fromId: z.string(),
        toId: z.string(),
        decision: z.enum(["verified", "rejected"]),
        basis: z.string().min(12).max(1500),
      })
      .parse(req.body);
    if (body.fromId === body.toId)
      return res
        .status(400)
        .json({ error: "Select two distinct manifestations" });
    if (
      [body.fromId, body.toId].some(
        (id) => !db.prepare("SELECT 1 FROM works WHERE id=?").get(id),
      )
    )
      return res.status(404).json({ error: "Manifestation not found" });
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(
        "INSERT OR REPLACE INTO family_reviews VALUES (?,?,?,?,CURRENT_TIMESTAMP)",
      ).run(body.fromId, body.toId, body.decision, body.basis);
      syncFamilies(db);
      db.prepare(
        "UPDATE duplicate_candidates SET status=? WHERE (left_id=? AND right_id=?) OR (left_id=? AND right_id=?)",
      ).run(body.decision, body.fromId, body.toId, body.toId, body.fromId);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    res.json({ reviewed: true });
  });
  api.get("/duplicate-candidates", (_req, res) => {
    const pairs = db
      .prepare(
        "SELECT d.*,a.title left_title,b.title right_title FROM duplicate_candidates d JOIN works a ON a.id=d.left_id JOIN works b ON b.id=d.right_id WHERE d.status='review' AND a.review_status!='excluded' AND b.review_status!='excluded' ORDER BY d.left_id,d.right_id",
      )
      .all();
    const context = loadPublicationContext(
      db,
      pairs.flatMap((p) => [p.left_id, p.right_id]),
    );
    const work = db.prepare("SELECT * FROM works WHERE id=?");
    res.json(
      pairs.map((pair) => ({
        ...pair,
        ...duplicateReviewClue(
          work.get(pair.left_id),
          work.get(pair.right_id),
          context,
        ),
      })),
    );
  });
  api.get("/duplicate-candidates/:leftId/:rightId", (req, res) => {
    const { leftId, rightId } = req.params;
    const pair = db
      .prepare(
        "SELECT * FROM duplicate_candidates WHERE (left_id=? AND right_id=?) OR (left_id=? AND right_id=?)",
      )
      .get(leftId, rightId, rightId, leftId);
    if (!pair) return res.status(404).json({ error: "Review pair not found" });
    const get = db.prepare("SELECT * FROM works WHERE id=?");
    const versions = [get.get(leftId), get.get(rightId)];
    if (versions.some((w) => !w))
      return res.status(404).json({ error: "Paper not found" });
    const context = loadPublicationContext(db, [leftId, rightId]);
    res.json({
      pair: {
        ...pair,
        left_title: versions[0].title,
        right_title: versions[1].title,
        ...duplicateReviewClue(...versions, context),
      },
      // Exact manifestations, not redirected canonical listing entries.
      versions: versions.map((w) => ({
        ...publicWork(db, w),
        publicationKind: publicationKind(w, context),
        publicationTypes: [...new Set(context.get(w.id)?.types || [])],
        sourceRelations: context.get(w.id)?.relations || [],
      })),
    });
  });
  api.get("/funding-only", (req, res) => {
    if (res.locals.role !== "curator")
      return res
        .status(403)
        .json({ error: "Bulk analysis exports require curator access" });
    res.attachment("nichd-funding-only.json").json({
      generatedAt: new Date().toISOString(),
      scope:
        "NICHD funding observed without verified NICHD authorship; preserved independently of the main collaboration corpus",
      papers: fundingWatchlist(db),
    });
  });
  api.get("/analysis-files/:name", (req, res) => {
    if (res.locals.role !== "curator")
      return res
        .status(403)
        .json({ error: "Bulk database downloads require curator access" });
    if (
      !["papers.sqlite", "authors.sqlite", "manifest.json"].includes(
        req.params.name,
      )
    )
      return res.status(404).json({ error: "Unknown analysis file" });
    const exportInfo = getSetting(db, "analysis_export");
    if (!exportInfo)
      return res
        .status(404)
        .json({ error: "Analysis databases have not been built" });
    const root = realpathSync(dataRoot),
      target = path.resolve(root, exportInfo.relativePath, req.params.name);
    if (
      !existsSync(target) ||
      !realpathSync(target).startsWith(root + path.sep)
    )
      return res.status(404).json({ error: "Analysis file not found" });
    res.download(target, req.params.name);
  });
  const updateCollaborators = (res) => {
    const result = processCollaboratorChanges(db, {
      limit: 500,
      matcher: collaboratorMatcher,
    });
    if (result.pending) {
      res
        .status(202)
        .set("Retry-After", "1")
        .json({ status: "updating", pending: result.pending });
      return null;
    }
    return result;
  };
  api.get("/collaborators/map", (req, res) => {
    const updated = updateCollaborators(res);
    if (!updated) return;
    db.exec("BEGIN");
    try {
      const revision =
        db
          .prepare("SELECT value FROM collaborator_state WHERE key='revision'")
          .get()?.value || "0";
      const etag = `"${COLLABORATOR_RULE}:${revision}"`;
      res.set("ETag", etag);
      if (req.get("if-none-match") === etag) {
        db.exec("COMMIT");
        return res.status(304).end();
      }
      if (cachedCollaborators?.revision !== revision) {
        const result = collaboratorMap(db);
        const json = Buffer.from(JSON.stringify(result));
        cachedCollaborators = { revision, json, gzip: gzipSync(json) };
      }
      db.exec("COMMIT");
      res.set("Vary", "Accept-Encoding").type("json");
      if (/\bgzip\b/.test(req.get("accept-encoding") || ""))
        res.set("Content-Encoding", "gzip").send(cachedCollaborators.gzip);
      else res.send(cachedCollaborators.json);
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
  api.get("/collaborators/papers", (req, res) => {
    const query = z
      .object({
        node: z.string().min(1).max(160),
        from: z.coerce.number().int().min(1000).max(3000),
        through: z.coerce.number().int().min(1000).max(3000),
        offset: z.coerce.number().int().min(0).max(100000).default(0),
      })
      .refine((q) => q.from <= q.through, {
        message: "Start year must not follow end year",
      })
      .parse(req.query);
    if (!updateCollaborators(res)) return;
    db.exec("BEGIN");
    try {
      const result = collaboratorPaperRows(db, query);
      if (!result) {
        db.exec("COMMIT");
        return res.status(404).json({ error: "Map destination not found" });
      }
      const { rows, ...rest } = result;
      const items = publicWorks(db, rows);
      db.exec("COMMIT");
      res.json({ ...rest, items });
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
  api.get("/collaborators/papers/:id/evidence", (req, res) => {
    const node = z.string().min(1).max(160).parse(req.query.node);
    if (!updateCollaborators(res)) return;
    db.exec("BEGIN");
    try {
      const rows = collaboratorPaperEvidence(db, req.params.id, node);
      db.exec("COMMIT");
      if (!rows)
        return res.status(404).json({
          error: "Paper is not linked to this current map destination",
        });
      res.json({ items: rows });
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
  api.get("/works", (req, res) => {
    const f = filters(db, req.query),
      limit = Math.min(100, Math.max(1, Number(req.query.limit) || 30)),
      offset = Math.max(0, Number(req.query.offset) || 0);
    const rows = db
      .prepare(
        `SELECT w.* FROM works w ${f.where} ORDER BY w.published DESC,w.title LIMIT ? OFFSET ?`,
      )
      .all(...f.params, limit, offset);
    res.json({
      total: db
        .prepare(`SELECT count(*) n FROM works w ${f.where}`)
        .get(...f.params).n,
      items: publicWorks(db, rows),
    });
  });
  api.get("/works/:id", (req, res) => {
    const original = db
      .prepare("SELECT * FROM works WHERE id=?")
      .get(req.params.id);
    if (
      original &&
      inclusionEnabled(db) &&
      !verifiedAuthors(db, original) &&
      res.locals.role !== "curator"
    )
      return res.status(404).json({
        error: "This record is outside the verified NICHD author corpus",
      });
    const work = publicWork(
      db,
      db.prepare("SELECT * FROM works WHERE id=?").get(req.params.id),
    );
    if (!work) return res.status(404).json({ error: "Paper not found" });
    res.json({
      ...work,
      ...(res.locals.role === "curator"
        ? {
            identityFingerprints: JSON.parse(original.authors).map(
              authorFingerprint,
            ),
            identitySourceHashes: JSON.parse(original.authors).map((a) =>
              digest(a),
            ),
          }
        : {}),
      passages: db
        .prepare(
          "SELECT * FROM passages WHERE work_id=? ORDER BY source,position",
        )
        .all(work.id),
      observations: db
        .prepare(
          "SELECT source,source_id,query,observed_at FROM observations WHERE work_id=?",
        )
        .all(work.id),
      matches: db
        .prepare(
          "SELECT m.*,p.name,p.status directory_status FROM matches m JOIN people p ON p.id=m.person_id WHERE m.work_id=?",
        )
        .all(work.id)
        .map((m) => ({
          ...m,
          positions: work.authors
            .map((a, i) =>
              normalizeName(a.name) === normalizeName(m.author_name) ? i : -1,
            )
            .filter((i) => i >= 0),
        })),
      summaries: db
        .prepare(
          "SELECT result FROM ai_results WHERE work_id=? AND task='summary' ORDER BY created_at DESC LIMIT 1",
        )
        .all(work.id)
        .map((r) => JSON.parse(r.result)),
    });
  });
  api.post("/works/:id/review", (req, res) => {
    const data = z
      .object({ status: z.enum(["candidate", "included", "excluded"]) })
      .parse(req.body);
    if (!db.prepare("SELECT 1 FROM works WHERE id=?").get(req.params.id))
      return res.status(404).json({ error: "Paper not found" });
    if (
      data.status !== "excluded" &&
      inclusionEnabled(db) &&
      !verifiedAuthors(
        db,
        db.prepare("SELECT * FROM works WHERE id=?").get(req.params.id),
      )
    )
      return res.status(400).json({
        error: "At least one verified NICHD author affiliation is required",
      });
    if (
      data.status !== "excluded" &&
      implausibleDate(
        db.prepare("SELECT * FROM works WHERE id=?").get(req.params.id),
      )
    )
      return res.status(400).json({
        error: "Publication date requires correction before inclusion",
      });
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(
        "UPDATE works SET review_status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?",
      ).run(data.status, req.params.id);
      db.prepare(
        "UPDATE library_scope SET policy_excluded=0,previous_review_status=NULL WHERE work_id=?",
      ).run(req.params.id);
      syncFamilies(db);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    res.json({ status: data.status });
  });
  api.get("/people", (req, res) => {
    const q = `%${String(req.query.q || "")}%`,
      status = String(req.query.status || "all");
    const rows = db
      .prepare(
        `SELECT p.id,p.name,p.status,p.role,p.is_pi,p.is_dir,p.source_date,l.name lab_name,
        ${DIR_ALUM_SQL} dir_alum,${CURRENT_IC_SQL} current_ic,
        CASE WHEN ${DIR_ALUM_SQL} THEN 'dir' WHEN p.status='alumni' THEN 'other' ELSE NULL END alumni_group,
        (SELECT count(*) FROM matches m WHERE m.person_id=p.id) candidate_papers
        FROM people p LEFT JOIN labs l ON p.current_lab_id=l.id WHERE p.name LIKE ?
        AND (?='all' OR p.status=? OR (?='dir_alumni' AND ${DIR_ALUM_SQL}) OR (?='other_alumni' AND p.status='alumni' AND NOT ${DIR_ALUM_SQL}))
        ORDER BY p.is_pi DESC,p.name LIMIT 300`,
      )
      .all(q, status, status, status, status);
    res.json(rows);
  });
  api.get("/people/:id", (req, res) => {
    const person = db
      .prepare(
        `SELECT p.id,p.name,p.status,p.role,p.is_pi,p.is_dir,p.source_date,p.last_seen,
        ${DIR_ALUM_SQL} dir_alum,${CURRENT_IC_SQL} current_ic,
        CASE WHEN ${DIR_ALUM_SQL} THEN 'dir' WHEN p.status='alumni' THEN 'other' ELSE NULL END alumni_group
        FROM people p WHERE p.id=?`,
      )
      .get(req.params.id);
    if (!person) return res.status(404).json({ error: "Person not found" });
    res.json({
      ...person,
      dir_alumni_history: db
        .prepare(
          "SELECT source,as_of,basis FROM person_dir_alumni WHERE person_id=? ORDER BY as_of DESC",
        )
        .all(person.id),
      dir_history: db
        .prepare(
          "SELECT source,as_of,basis FROM person_dir_history WHERE person_id=? ORDER BY as_of DESC",
        )
        .all(person.id),
      aliases: db
        .prepare("SELECT name FROM aliases WHERE person_id=?")
        .all(person.id),
      memberships: db
        .prepare(
          "SELECT m.*,l.name FROM memberships m JOIN labs l ON m.lab_id=l.id WHERE person_id=? ORDER BY observed_from DESC",
        )
        .all(person.id),
      papers: db
        .prepare(
          "SELECT w.*,m.status match_status FROM matches m JOIN works w ON m.work_id=w.id WHERE m.person_id=? ORDER BY w.published DESC",
        )
        .all(person.id)
        .map(decodeWork),
    });
  });
  api.get("/analytics", (req, res) => {
    const f = filters(db, req.query),
      allWorks = db
        .prepare(
          `SELECT w.id,w.year,json_array_length(w.authors) authorCount FROM works w ${f.where} ORDER BY w.published DESC`,
        )
        .all(...f.params);
    // Optional ego view: only the papers of one resolved identity.
    const focus = typeof req.query.focus === "string" ? req.query.focus : "";
    // Resolved identities per canonical paper, read from every version of the
    // paper, as the Library's author filter does, so graph totals match it.
    const resolvedByWork = new Map();
    for (const a of db
      .prepare(
        `WITH versions(cid,vid) AS (
          SELECT id,id FROM works
          UNION ALL SELECT canonical_work_id,work_id FROM paper_families WHERE work_id<>canonical_work_id
        )
        SELECT w.id canonical_id,a.work_id,a.author_id,a.person_id,a.name,a.orcid,a.identity_status,a.role,
        CASE WHEN a.identity_status='verified' THEN ${DIR_ALUM_SQL} ELSE 0 END dir_alum
        FROM works w JOIN versions v ON v.cid=w.id JOIN authorships a ON a.work_id=v.vid
        LEFT JOIN people p ON p.id=a.person_id
        ${f.where} AND (a.identity_status='verified' OR a.orcid IS NOT NULL)
        ORDER BY w.id,a.work_id<>w.id,a.work_id,a.position`,
      )
      .all(...f.params)) {
      const graphId =
        a.identity_status === "verified" && a.person_id
          ? `person:${a.person_id}`
          : a.author_id;
      if (!resolvedByWork.has(a.canonical_id))
        resolvedByWork.set(a.canonical_id, new Map());
      // The canonical version's authorship, listed first, supplies the label.
      const names = resolvedByWork.get(a.canonical_id);
      if (!names.has(graphId))
        names.set(graphId, { ...a, graphId, graphLabel: a.name });
    }
    const namesOf = (w) => resolvedByWork.get(w.id) || new Map();
    const works = focus
      ? allWorks.filter((w) => namesOf(w).has(focus))
      : allWorks;
    const years = new Map(),
      nodes = new Map(),
      shared = new Map(),
      edges = new Map();
    let consortiumOmitted = 0;
    for (const w of works) {
      years.set(w.year, (years.get(w.year) || 0) + 1);
      if (w.authorCount > 30) consortiumOmitted++;
      if (focus)
        for (const id of namesOf(w).keys())
          shared.set(id, (shared.get(id) || 0) + 1);
    }
    // Totals cover every filtered paper, including those with more than 30
    // authors, so each count equals the person's Library list.
    for (const w of allWorks)
      for (const [id, author] of namesOf(w)) {
        if (!nodes.has(id))
          nodes.set(id, {
            id,
            label: author.graphLabel,
            role: author.role,
            ...(author.dir_alum === 1 ? { dirAlum: true } : {}),
            count: 0,
            workIds: [],
          });
        nodes.get(id).count++;
        nodes.get(id).workIds.push(w.id);
      }
    const ranked = [...nodes.values()].sort(
        (a, b) => b.count - a.count || a.label.localeCompare(b.label),
      ),
      center = focus ? nodes.get(focus) : null,
      topNodes = focus
        ? center
          ? [
              center,
              ...[...shared.keys()]
                .filter((id) => id !== focus)
                .map((id) => ({ ...nodes.get(id), shared: shared.get(id) }))
                .sort(
                  (a, b) =>
                    b.shared - a.shared ||
                    b.count - a.count ||
                    a.label.localeCompare(b.label),
                )
                .slice(0, 24),
            ]
          : []
        : ranked.slice(0, 18),
      ids = new Set(topNodes.map((n) => n.id));
    // Links come from papers with at most 30 authors; consortium papers then
    // join the shared-paper lists of links that already exist. Only displayable
    // pairs are built, not millions of discarded coauthor pairs.
    const shownPairs = (w) => {
      const names = [...namesOf(w).keys()].filter((n) => ids.has(n)),
        pairs = [];
      for (let i = 0; i < names.length; i++)
        for (let j = i + 1; j < names.length; j++) {
          const [a, b] = [names[i], names[j]].sort();
          pairs.push([a, b, JSON.stringify([a, b])]);
        }
      return pairs;
    };
    for (const w of works) {
      if (w.authorCount > 30) continue;
      for (const [a, b, key] of shownPairs(w)) {
        if (!edges.has(key))
          edges.set(key, { source: a, target: b, weight: 0, workIds: [] });
        const edge = edges.get(key);
        edge.weight += 1 / Math.max(1, w.authorCount - 1);
        edge.workIds.push(w.id);
      }
    }
    for (const w of works) {
      if (w.authorCount <= 30) continue;
      for (const [, , key] of shownPairs(w))
        edges.get(key)?.workIds.push(w.id);
    }
    res.json({
      papers: works.length,
      years: [...years]
        .filter(([y]) => y)
        .sort((a, b) => a[0] - b[0])
        .map(([year, count]) => ({ year, count })),
      nodes: topNodes,
      ...(center ? { focus } : {}),
      // Graph search index: current DIR identities that can be centred.
      ...(focus
        ? {}
        : {
            people: ranked
              .filter(
                (n) =>
                  n.id.startsWith("person:") &&
                  ACTIVE_DIR_GRAPH_ROLES.has(n.role) &&
                  !n.dirAlum,
              )
              .map(({ id, label, role, count }) => ({ id, label, role, count })),
          }),
      edges: [...edges.values()]
        .filter((e) => ids.has(e.source) && ids.has(e.target))
        .sort((a, b) => b.weight - a.weight)
        .slice(0, focus ? 80 : 35),
      method: {
        corpus: "Filtered discovery records; curator status selectable",
        network:
          `Verified directory identities or publisher-reported ORCID identities; unresolved names are not merged or graphed. ${focus ? "Selected identity and up to 24 coauthors, with 80 strongest links" : "Top 18 identities and 35 strongest links"}; fractional weight 1/(all authors−1). NICHD employment and publication affiliation are separate evidence.`,
        consortiumOmitted,
      },
    });
  });
  api.get("/files/:id", (req, res) => {
    const f = db.prepare("SELECT * FROM files WHERE id=?").get(req.params.id);
    if (!f) return res.status(404).json({ error: "File not found" });
    const filename = path.resolve(dataRoot, f.relative_path),
      root = realpathSync(dataRoot);
    if (
      !existsSync(filename) ||
      !realpathSync(filename).startsWith(root + path.sep)
    )
      return res.status(404).json({ error: "File unavailable" });
    res.set("Content-Type", f.media_type);
    const extension = f.media_type === "application/pdf" ? "pdf" : "xml";
    res.download(filename, `${f.work_id}.${extension}`);
  });
  api.post(
    "/ai",
    rateLimit({ windowMs: 60000, limit: 6, legacyHeaders: false }),
    (req, res, next) => {
      const body = z
        .object({
          task: z.enum(["answer", "summary", "compare"]),
          question: z.string().max(1500).default(""),
          workId: z.string().max(100).nullable().optional(),
          workIds: z.array(z.string().min(1).max(100)).min(1).max(5).optional(),
          evidenceVersion: z.literal("source-spans-v1").optional(),
          searchScope: z
            .object({
              query: z.string().max(1500),
              mode: z.enum(["keyword", "research"]),
              planRef: z
                .string()
                .regex(/^[a-f0-9]{48}$/)
                .optional(),
            })
            .optional(),
          filters: z
            .object({
              year: z
                .string()
                .regex(/^(?:|(?:18|19|20)\d{2})$/)
                .optional(),
              access: z.enum(["", "local", "open"]).optional(),
              review: z.enum(["", "included"]).optional(),
              topic: z.string().max(300).optional(),
              ids: z.array(z.string().max(100)).max(5000).optional(),
              author: z.string().max(150).optional(),
            })
            .optional(),
        })
        .parse(req.body);
      if (
        body.evidenceVersion &&
        body.task !== "summary" &&
        body.question.trim().length < 2
      )
        return res.status(400).json({ error: "Enter a research question." });
      if (
        !body.evidenceVersion &&
        (body.workIds ||
          body.filters ||
          body.searchScope ||
          body.task === "compare")
      )
        return res.status(400).json({
          error: "This research request requires source-span evidence.",
        });
      if (body.workId && inclusionEnabled(db)) {
        const work = db
          .prepare("SELECT * FROM works WHERE id=?")
          .get(body.workId);
        if (
          !work ||
          work.review_status === "excluded" ||
          !verifiedAuthors(db, work)
        )
          return res.status(404).json({
            error: "Paper is outside the verified NICHD author corpus",
          });
      }
      (body.evidenceVersion
        ? generateResearch(db, body, {
            embed: searchEmbedding,
            accessScope: res.locals.role || "reader",
          })
        : generate(db, body)
      )
        .then((r) => res.json(r))
        .catch(next);
    },
  );
  api.post(
    "/search",
    rateLimit({
      windowMs: 60000,
      limit: searchRequestLimit,
      legacyHeaders: false,
    }),
    async (req, res, next) => {
      try {
        if (req.body.version === "research-plan-v2") {
          const result = await searchWithPlan(db, req.body, {
            embed: searchEmbedding,
            interpret: searchInterpretation,
            interpretationEnabled,
            canUseAI: publicAI || res.locals.role === "curator",
            accessScope: res.locals.role || "reader",
          });
          return res.json({
            ...result,
            items: presentRanked(result.items, (r) => ({
              score: r.score,
              matchReason: r.matchReason,
            })),
          });
        }
        const body = z
          .object({
            query: z.string().trim().min(2).max(1500),
            offset: z.number().int().min(0).max(100000).default(0),
            limit: z.number().int().min(1).max(100).default(30),
            filters: z
              .object({
                year: z
                  .string()
                  .regex(/^(?:|(?:18|19|20)\d{2})$/)
                  .optional(),
                access: z.enum(["", "local", "open"]).optional(),
                review: z.enum(["", "included"]).optional(),
                topic: z.string().max(300).optional(),
                ids: z.array(z.string().max(100)).max(5000).optional(),
                author: z.string().max(150).optional(),
              })
              .default({}),
          })
          .parse(req.body);
        const result = await researchSearch(db, body, {
          embed: searchEmbedding,
          canUseAI: publicAI || res.locals.role === "curator",
        });
        res.json({
          ...result,
          items: presentRanked(result.items, (r) => ({ score: r.score })),
        });
      } catch (err) {
        next(err);
      }
    },
  );
  api.post(
    "/semantic",
    rateLimit({ windowMs: 60000, limit: 10, legacyHeaders: false }),
    async (req, res, next) => {
      try {
        const { query } = z
          .object({ query: z.string().min(3).max(1500) })
          .parse(req.body);
        const results = await semanticSearch(db, query);
        res.json(presentRanked(results, (r) => ({ score: r.score })));
      } catch (err) {
        next(err);
      }
    },
  );
  const exportBibliography = async (req, res) => {
    const input = req.method === "POST" ? req.body : { ...req.query, ids: String(req.query.ids || "").split(",").filter(Boolean) };
    const { ids, format } = z.object({ ids: z.array(z.string().min(1).max(100)).min(1).max(200), format: z.enum(["ris", "pdf"]).default("ris") }).parse(input);
    const requested = [...new Set(ids)];
    const works = requested
      .map((id) => db.prepare("SELECT * FROM works WHERE id=? AND review_status!='excluded'").get(id));
    if (works.some((w) => !w || (inclusionEnabled(db) && !verifiedAuthors(db, w))))
      return res.status(404).json({ error: "Some selected papers are no longer available in the Library. Clear the selection and try again." });
    const rows = works.map(decodeWork);
    const content = format === "pdf" ? await pdfRenderer({
      title: "Selected papers", rows,
    }) : bibliographyRIS(rows);
    res
      .type(format === "pdf" ? "application/pdf" : "application/x-research-info-systems")
      .attachment(`nichd-reading-list.${format}`)
      .send(content);
  };
  api.get("/export", exportBibliography);
  api.post("/export", exportBibliography);
  app.use("/nichd-pub/api", api);
  app.get("/health", (_req, res) =>
    res.json({
      status: "ok",
      database: db.prepare("SELECT 1 n").get().n === 1,
    }),
  );
  const dist = path.resolve("dist");
  if (existsSync(dist)) {
    // Hashed build assets are immutable; the HTML shell is always revalidated
    // so a new release is picked up on the next load.
    app.use(
      "/nichd-pub/assets",
      express.static(path.join(dist, "assets"), {
        index: false,
        immutable: true,
        maxAge: "365d",
      }),
    );
    app.use("/nichd-pub", express.static(dist, { index: false }));
    app.get("/nichd-pub/{*path}", (req, res) =>
      res
        .set("Cache-Control", "no-cache")
        .sendFile(path.join(dist, "index.html")),
    );
    app.get("/nichd-pub", (req, res) => res.redirect("/nichd-pub/"));
  }
  app.use((err, req, res, _next) => {
    const status = err instanceof z.ZodError ? 400 : err.status || 500;
    const safe =
      status === 500
        ? "The operation failed. Review the server logs."
        : err.message;
    console.error(
      JSON.stringify({
        event: "request_error",
        path: req.path,
        status,
        type: err.name,
      }),
    );
    res.status(status).json({ error: safe });
  });
  return app;
}

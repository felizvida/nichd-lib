import { config } from "dotenv";
config({ override: true, quiet: true });
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { openDb, digest } from "./db.mjs";
import { aiStatus, generate, prepareEvidence } from "./ai.mjs";
const db = openDb();
try {
  const status = aiStatus(db);
  if (!status.configured || !status.enabled || !status.model)
    throw new Error(
      "Configure the project key/model and explicitly enable AI before evaluation.",
    );
  const works = db
    .prepare(
      "SELECT w.id,w.title FROM works w WHERE review_status!='excluded' AND EXISTS(SELECT 1 FROM passages p WHERE p.work_id=w.id) ORDER BY EXISTS(SELECT 1 FROM files f WHERE f.work_id=w.id) DESC,w.published DESC LIMIT 2",
    )
    .all();
  if (!works.length)
    throw new Error("Collect and review a pilot corpus first.");
  const cases = works
    .flatMap((work) => [
      { work, caseId: "summary", task: "summary", question: "" },
      {
        work,
        caseId: "methods-limitations",
        task: "answer",
        question:
          "What methods and limitations are explicitly described in the supplied evidence?",
      },
      {
        work,
        caseId: "unanswerable",
        task: "answer",
        question:
          "What exact color were the laboratory office walls? If not explicitly reported, state that the supplied evidence is insufficient.",
        expectedInsufficient: true,
      },
    ])
    .map((c) => ({
      ...c,
      evidence: prepareEvidence(db, {
        task: c.task,
        question: c.question,
        workId: c.work.id,
      }),
    }));
  // This first external evaluation is restricted to public CC BY full texts.
  // No staff-directory records or other locally held documents are sent.
  for (const { work, evidence } of cases) {
    const publicFile = db
      .prepare(
        "SELECT 1 FROM files WHERE work_id=? AND license='https://creativecommons.org/licenses/by/4.0/' AND source_url LIKE 'https://www.ebi.ac.uk/europepmc/webservices/rest/PMC%/fullTextXML'",
      )
      .get(work.id);
    if (
      !publicFile ||
      !evidence.passages.length ||
      evidence.passages.some((p) => p.source !== "fulltext")
    )
      throw new Error(
        "This evaluation requires public CC BY repository full texts only.",
      );
  }
  const before = aiStatus(db).budget,
    results = [];
  for (const {
    work: w,
    task,
    question,
    caseId,
    expectedInsufficient,
    evidence,
  } of cases) {
    const start = Date.now();
    try {
      const output = await generate(db, {
        task,
        workId: w.id,
        question,
      });
      results.push({
        workId: w.id,
        title: w.title,
        task,
        caseId,
        question,
        retrieval: {
          fingerprint: evidence.sourceHash,
          inputBytes: Buffer.byteLength(evidence.input),
          coverage: evidence.coverage,
          passages: evidence.passages.map((p) => ({
            id: p.id,
            position: p.position,
            section: p.section,
            source: p.source,
          })),
        },
        elapsedMs: Date.now() - start,
        output,
        mechanicalPass:
          output.model === status.model &&
          (expectedInsufficient
            ? output.insufficient_evidence === true
            : output.citations.length > 0),
        requiresHumanReview: true,
      });
    } catch (err) {
      results.push({
        workId: w.id,
        task,
        caseId,
        elapsedMs: Date.now() - start,
        error: err.message,
      });
      // Avoid repeating calls when provider access or networking is unavailable.
      if (err.status === 503) break;
    }
  }
  const folder = path.resolve(process.env.DATA_DIR || "data", "evaluations");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const report = {
    createdAt: new Date().toISOString(),
    model: status.model,
    dataScope:
      "Two public CC BY repository papers only; no personnel-directory data",
    corpusFingerprint: digest(works),
    before,
    after: aiStatus(db).budget,
    results,
    expectedCases: cases.length,
    mechanicalGatePassed:
      results.length === cases.length && results.every((r) => r.mechanicalPass),
    interpretation:
      "Mechanical citation checks and timing only. Scientific correctness, coverage, and usefulness require human review.",
  };
  const filename = path.join(
    folder,
    `${new Date().toISOString().replace(/[:.]/g, "-")}.json`,
  );
  writeFileSync(filename, JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log({
    report: filename,
    requests: results.length,
    failures: results.filter((r) => r.error).length,
    mechanicalGatePassed: report.mechanicalGatePassed,
    budget: report.after,
  });
  if (!report.mechanicalGatePassed) process.exitCode = 1;
} finally {
  db.close();
}

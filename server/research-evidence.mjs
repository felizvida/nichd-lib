import { createHash } from "node:crypto";
import { z } from "zod";
import { inclusionEnabled, verifiedAuthors } from "./library-policy.mjs";
import { selectPaperPassages, evidenceCoverage } from "./retrieval.mjs";

export const EVIDENCE_VERSION = "source-spans-v1";
export const sourceHash = (text) =>
  createHash("sha256").update(text).digest("hex");
const fail = (message, status = 400) =>
  Object.assign(new Error(message), { status });

export function eligiblePaper(db, id) {
  const work = db.prepare("SELECT * FROM works WHERE id=?").get(id);
  const scope = inclusionEnabled(db)
    ? db.prepare("SELECT * FROM library_scope WHERE work_id=?").get(id)
    : null;
  if (
    !work ||
    work.review_status === "excluded" ||
    (inclusionEnabled(db) &&
      (!verifiedAuthors(db, work) ||
        !scope?.verified_author_count ||
        scope.policy_excluded))
  )
    throw fail(
      "A selected paper is no longer in the visible NICHD collection.",
      404,
    );
  return work;
}

export function canonicalSelection(db, ids) {
  const result = [];
  for (const id of ids) {
    eligiblePaper(db, id);
    const canonical =
      db
        .prepare(
          "SELECT canonical_work_id id FROM paper_families WHERE work_id=?",
        )
        .get(id)?.id || id;
    eligiblePaper(db, canonical);
    if (!result.includes(canonical)) result.push(canonical);
  }
  return result;
}

export function sentenceWindows(passage, question) {
  const sentences = [
    ...new Intl.Segmenter("en", { granularity: "sentence" }).segment(
      passage.text,
    ),
  ].map((s) => ({
    start: s.index,
    end: s.index + s.segment.trimEnd().length,
    words: s.segment.trim().split(/\s+/u).length,
  }));
  const terms = [
    ...new Set(question.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || []),
  ];
  const ranges = [];
  const add = (start, end, contextTruncated = false) => {
    const text = passage.text.slice(start, end);
    if (text.trim() && !ranges.some((r) => r.start === start && r.end === end))
      ranges.push({
        start,
        end,
        text,
        contextTruncated,
        score: terms.filter((t) => text.toLowerCase().includes(t)).length,
      });
  };
  for (let i = 0; i < sentences.length; i++) {
    const sentence = sentences[i];
    if (sentence.words > 180) {
      const words = [
        ...passage.text.slice(sentence.start, sentence.end).matchAll(/\S+/gu),
      ];
      for (let first = 0; first < words.length; first += 120) {
        const last = Math.min(first + 160, words.length);
        add(
          sentence.start + words[first].index,
          sentence.start + words[last - 1].index + words[last - 1][0].length,
          true,
        );
        if (last === words.length) break;
      }
      continue;
    }
    let start = sentence.start,
      end = sentence.end,
      count = sentence.words;
    // Carry neighboring context so an association is not cut away from its
    // population, qualification or negative result in the adjacent sentence.
    if (i && count + sentences[i - 1].words <= 180) {
      start = sentences[i - 1].start;
      count += sentences[i - 1].words;
    }
    if (i + 1 < sentences.length && count + sentences[i + 1].words <= 180)
      end = sentences[i + 1].end;
    add(start, end);
  }
  return ranges.sort((a, b) => b.score - a.score || a.start - b.start);
}

function uniqueCharacters(spans) {
  let count = 0,
    end = 0;
  for (const span of [...spans].sort((a, b) => a.start - b.start)) {
    count += Math.max(0, span.end - Math.max(end, span.start));
    end = Math.max(end, span.end);
  }
  return count;
}

export function buildResearchEvidence(db, ids, question) {
  const papers = [],
    passages = [],
    spans = [];
  for (const id of ids) {
    const work = eligiblePaper(db, id);
    const rows = db
      .prepare(
        "SELECT * FROM passages WHERE work_id=? ORDER BY source,position",
      )
      .all(id)
      .filter((p) => p.source === "fulltext" || Boolean(work.abstract?.trim()));
    const selected = selectPaperPassages(
      rows,
      question,
      ids.length === 1 ? 18 : 6,
    );
    const queues = selected.map((p) => ({
      passage: p,
      spans: sentenceWindows(p, question),
    }));
    const allowance = ids.length === 1 ? 18 : 6;
    let count = 0;
    while (count < allowance && queues.some((q) => q.spans.length)) {
      for (const queue of queues) {
        if (count >= allowance || !queue.spans.length) continue;
        const { passage } = queue,
          span = queue.spans.shift();
        if (!passages.some((p) => p.id === passage.id)) passages.push(passage);
        spans.push({
          id: `S${spans.length + 1}`,
          passage_id: passage.id,
          workId: id,
          source: passage.source,
          section: passage.section,
          sourceHash: sourceHash(passage.text),
          start: span.start,
          end: span.end,
          offsetUnit: "utf16-code-units",
          text: span.text,
          contextTruncated: span.contextTruncated,
        });
        count++;
      }
    }
    papers.push({
      id,
      title: work.title,
      year: work.year,
      type: work.type,
      evidenceAvailable: spans.some((s) => s.workId === id),
    });
  }
  const coverage = evidenceCoverage(db, passages);
  coverage.selectionMethod = EVIDENCE_VERSION;
  for (const paper of coverage.papers) {
    const own = spans.filter((s) => s.workId === paper.workId);
    paper.selectedCharacters = [
      ...new Set(own.map((s) => s.passage_id)),
    ].reduce(
      (sum, id) =>
        sum + uniqueCharacters(own.filter((s) => s.passage_id === id)),
      0,
    );
    paper.spanCount = own.length;
  }
  const evidence = { version: EVIDENCE_VERSION, papers, spans, coverage };
  assertResearchEvidence(db, evidence);
  return evidence;
}

export function assertResearchEvidence(db, evidence) {
  for (const paper of evidence.papers) {
    const current = eligiblePaper(db, paper.id);
    if (
      canonicalSelection(db, [paper.id])[0] !== paper.id ||
      current.title !== paper.title ||
      current.year !== paper.year ||
      current.type !== paper.type
    )
      throw fail("The paper evidence changed. Submit the question again.", 409);
  }
  const seen = new Set();
  for (const span of evidence.spans) {
    const row = db
      .prepare("SELECT * FROM passages WHERE id=?")
      .get(span.passage_id);
    if (
      seen.has(span.id) ||
      !row ||
      row.work_id !== span.workId ||
      !evidence.papers.some((p) => p.id === span.workId) ||
      row.source !== span.source ||
      span.offsetUnit !== "utf16-code-units" ||
      !Number.isInteger(span.start) ||
      !Number.isInteger(span.end) ||
      span.start < 0 ||
      span.end <= span.start ||
      span.end > row.text.length ||
      sourceHash(row.text) !== span.sourceHash ||
      row.text.slice(span.start, span.end) !== span.text
    )
      throw fail("The source text changed. Submit the question again.", 409);
    seen.add(span.id);
  }
}

export function researchAnswerSchema(evidence) {
  return z.object({
    statements: z.array(
      z.object({
        text: z.string(),
        category: z.enum([
          "answer",
          "population",
          "methods",
          "controls",
          "outcomes",
          "findings",
          "limitations",
        ]),
        span_ids: z.array(z.enum(evidence.spans.map((s) => s.id))),
      }),
    ),
    gaps: z.array(z.string()),
    insufficient_evidence: z.boolean(),
  });
}

export function renderResearchAnswer(db, raw, evidence) {
  assertResearchEvidence(db, evidence);
  const parsed = researchAnswerSchema(evidence).parse(raw);
  if (
    parsed.statements.length > 12 ||
    parsed.gaps.length > 6 ||
    parsed.gaps.some((gap) => !gap.trim() || gap.length > 1200) ||
    (parsed.insufficient_evidence && !parsed.gaps.length) ||
    (!parsed.statements.length && !parsed.insufficient_evidence)
  )
    throw fail("The answer did not meet the evidence requirements.", 502);
  const citations = new Map();
  const statements = parsed.statements.map((statement, index) => {
    if (
      !statement.text.trim() ||
      statement.text.length > 900 ||
      statement.text.trim().split(/\s+/u).length > 80 ||
      !statement.span_ids.length ||
      statement.span_ids.length > 4 ||
      new Set(statement.span_ids).size !== statement.span_ids.length
    )
      throw fail("The answer did not meet the evidence requirements.", 502);
    for (const id of statement.span_ids) {
      const span = evidence.spans.find((s) => s.id === id);
      citations.set(id, {
        ...span,
        quote: span.text,
        title: evidence.papers.find((p) => p.id === span.workId).title,
      });
    }
    return { id: `C${index + 1}`, ...statement };
  });
  return {
    statements,
    citations: [...citations.values()],
    answer: statements.map((s) => s.text).join("\n\n"),
    limitations: parsed.gaps,
    insufficient_evidence: parsed.insufficient_evidence,
    evidenceVersion: EVIDENCE_VERSION,
    papers: evidence.papers.map((paper) => ({
      ...paper,
      cited: [...citations.values()].some((c) => c.workId === paper.id),
    })),
    coverage: evidence.coverage,
    sourceScope: [
      ...new Set(
        evidence.spans.map((s) =>
          s.source === "fulltext" ? "full-text excerpts" : "abstract excerpts",
        ),
      ),
    ].join(", "),
  };
}

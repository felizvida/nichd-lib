// Offline reporting only: no database, provider, network, environment or key access.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const hash = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};

export function validateResearchManifest(manifest) {
  assert(
    manifest.version === "research-evaluation-v1",
    "Unsupported evaluation version",
  );
  assert(
    /^[a-f0-9]{64}$/.test(manifest.corpusHash),
    "A frozen corpus SHA-256 is required",
  );
  assert(
    Array.isArray(manifest.cases) && manifest.cases.length,
    "No evaluation cases",
  );
  const ids = new Set(),
    families = new Map();
  for (const item of manifest.cases) {
    assert(
      typeof item.id === "string" && item.id && !ids.has(item.id),
      "Missing or duplicate case ID",
    );
    ids.add(item.id);
    assert(
      ["development", "held-out"].includes(item.split),
      "Invalid case split",
    );
    assert(
      typeof item.question === "string" && item.question.trim(),
      "A frozen question is required",
    );
    assert(
      ["retrieval", "answer", "comparison", "unanswerable"].includes(item.task),
      "Invalid task",
    );
    assert(
      Array.isArray(item.familyIds) && item.familyIds.length,
      "Case families are required for split isolation",
    );
    assert(
      Array.isArray(item.expectedPaperIds) &&
        Array.isArray(item.expectedEvidenceIds),
      "Explicit reference arrays are required, even when empty",
    );
    for (const field of [
      "familyIds",
      "expectedPaperIds",
      "expectedEvidenceIds",
    ]) {
      assert(
        item[field].every((id) => typeof id === "string" && id.trim()) &&
          new Set(item[field]).size === item[field].length,
        "Reference identifiers must be unique nonempty strings",
      );
    }
    assert(
      ["human-reviewed", "provisional", "synthetic"].includes(
        item.referenceBasis,
      ),
      "Reference provenance is required",
    );
    for (const family of item.familyIds) {
      assert(typeof family === "string" && family, "Invalid family ID");
      assert(
        !families.has(family) || families.get(family) === item.split,
        "A paper family crosses development and held-out partitions",
      );
      families.set(family, item.split);
    }
  }
  // Recording the later release of a held-out partition must not rewrite the
  // frozen experiment identity or invalidate its development results.
  const { heldOutRelease: _heldOutRelease, ...frozen } = manifest;
  return hash(frozen);
}

export function scoreResearchEvaluation(
  manifest,
  records,
  split = "development",
) {
  const manifestHash = validateResearchManifest(manifest);
  assert(
    ["development", "held-out"].includes(split),
    "Choose development or held-out",
  );
  if (split === "held-out") {
    const release = manifest.heldOutRelease;
    assert(
      release?.approvedBy?.trim() &&
        !Number.isNaN(Date.parse(release.approvedAt)),
      "Held-out scoring requires a recorded reviewer's release",
    );
  }
  assert(Array.isArray(records), "Result records must be an array");
  const cases = manifest.cases.filter((c) => c.split === split);
  assert(cases.length, "The requested partition has no cases");
  const supplied = new Map();
  for (const record of records) {
    assert(
      cases.some((c) => c.id === record.caseId),
      "Unknown or wrong-partition result",
    );
    assert(
      !supplied.has(record.caseId),
      "Do not overwrite first attempts with duplicate results",
    );
    assert(
      record.manifestHash === manifestHash &&
        record.corpusHash === manifest.corpusHash,
      "Result fingerprint does not match the frozen experiment",
    );
    assert(
      record.attempt === 1,
      "Only preserved first attempts belong in this report",
    );
    assert(
      ["completed", "abstained", "invalid", "failed"].includes(record.status),
      "Unknown result status",
    );
    assert(
      Array.isArray(record.rankedPaperIds) &&
        Array.isArray(record.selectedEvidenceIds),
      "Ranked papers and selected evidence are required",
    );
    assert(
      new Set(record.rankedPaperIds).size === record.rankedPaperIds.length,
      "Ranking contains duplicate papers",
    );
    assert(
      typeof record.traceabilityValid === "boolean",
      "Traceability must be explicitly checked",
    );
    for (const key of ["elapsedMs", "estimatedUSD"])
      assert(
        Number.isFinite(record[key]) && record[key] >= 0,
        `Invalid ${key}`,
      );
    supplied.set(record.caseId, record);
  }
  const outcomes = [],
    retrieval = [],
    evidence = [];
  const human = {
    support: [],
    relevance: [],
    completeness: [],
    abstention: [],
  };
  for (const item of cases) {
    const record = supplied.get(item.id);
    outcomes.push({
      caseId: item.id,
      status: record?.status || "missing",
      referenceBasis: item.referenceBasis,
    });
    if (item.expectedPaperIds.length) {
      const ranks = item.expectedPaperIds
        .map((id) => (record?.rankedPaperIds || []).indexOf(id))
        .filter((n) => n >= 0);
      const first = ranks.length ? Math.min(...ranks) + 1 : null;
      retrieval.push({
        hit1: first === 1,
        hit5: first !== null && first <= 5,
        reciprocalRank5: first !== null && first <= 5 ? 1 / first : 0,
        recall5:
          ranks.filter((r) => r < 5).length / item.expectedPaperIds.length,
        recall20:
          ranks.filter((r) => r < 20).length / item.expectedPaperIds.length,
      });
    }
    for (const id of item.expectedEvidenceIds)
      evidence.push(Boolean(record?.selectedEvidenceIds.includes(id)));
    if (record?.humanReview) {
      const review = record.humanReview;
      assert(
        review.reviewer?.trim() && !Number.isNaN(Date.parse(review.reviewedAt)),
        "Human ratings need reviewer and date",
      );
      for (const key of Object.keys(human)) {
        if (review[key] === null || review[key] === undefined) continue;
        assert(
          Number.isFinite(review[key]) && review[key] >= 0 && review[key] <= 1,
          "Ratings must be between zero and one",
        );
        human[key].push(review[key]);
      }
    }
  }
  const rate = (values) => ({
    numerator: values.reduce((n, value) => n + Number(value), 0),
    denominator: values.length,
    value: values.length
      ? values.reduce((n, value) => n + Number(value), 0) / values.length
      : null,
  });
  return {
    version: manifest.version,
    manifestHash,
    corpusHash: manifest.corpusHash,
    split,
    expectedCases: cases.length,
    receivedCases: records.length,
    outcomes,
    hit1: rate(retrieval.map((r) => r.hit1)),
    hit5: rate(retrieval.map((r) => r.hit5)),
    mrr5: rate(retrieval.map((r) => r.reciprocalRank5)),
    recall5: rate(retrieval.map((r) => r.recall5)),
    recall20: rate(retrieval.map((r) => r.recall20)),
    evidenceCoverage: rate(evidence),
    traceability: rate(
      cases.map((c) => supplied.get(c.id)?.traceabilityValid === true),
    ),
    humanReview: Object.fromEntries(
      Object.entries(human).map(([k, values]) => [k, rate(values)]),
    ),
    byReferenceBasis: Object.fromEntries(
      [...new Set(cases.map((c) => c.referenceBasis))].map((basis) => {
        const subset = cases.filter((c) => c.referenceBasis === basis);
        const ranks = subset
          .filter((c) => c.expectedPaperIds.length)
          .map((c) => {
            const ranked = supplied.get(c.id)?.rankedPaperIds || [];
            const found = c.expectedPaperIds
              .map((id) => ranked.indexOf(id))
              .filter((r) => r >= 0);
            return found.length ? Math.min(...found) + 1 : null;
          });
        return [
          basis,
          {
            expectedCases: subset.length,
            receivedCases: subset.filter((c) => supplied.has(c.id)).length,
            hit1: rate(ranks.map((rank) => rank === 1)),
            hit5: rate(ranks.map((rank) => rank !== null && rank <= 5)),
            recall5: rate(
              subset
                .filter((c) => c.expectedPaperIds.length)
                .map(
                  (c) =>
                    c.expectedPaperIds.filter((id) =>
                      (supplied.get(c.id)?.rankedPaperIds || [])
                        .slice(0, 5)
                        .includes(id),
                    ).length / c.expectedPaperIds.length,
                ),
            ),
            recall20: rate(
              subset
                .filter((c) => c.expectedPaperIds.length)
                .map(
                  (c) =>
                    c.expectedPaperIds.filter((id) =>
                      (supplied.get(c.id)?.rankedPaperIds || [])
                        .slice(0, 20)
                        .includes(id),
                    ).length / c.expectedPaperIds.length,
                ),
            ),
            evidenceCoverage: rate(
              subset.flatMap((c) =>
                c.expectedEvidenceIds.map((id) =>
                  Boolean(supplied.get(c.id)?.selectedEvidenceIds.includes(id)),
                ),
              ),
            ),
          },
        ];
      }),
    ),
    elapsedMs: records.reduce((n, r) => n + r.elapsedMs, 0),
    estimatedUSD: records.reduce((n, r) => n + r.estimatedUSD, 0),
    scientificAcceptance:
      "Not inferred. Review reference provenance, separate ratings, missing cases and the predeclared acceptance criteria.",
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const args = process.argv.slice(2),
      option = (name) => args[args.indexOf(name) + 1];
    assert(
      args.includes("--manifest"),
      "Use --manifest FILE [--results FILE --split development|held-out]",
    );
    const manifest = JSON.parse(readFileSync(option("--manifest"), "utf8"));
    const report = args.includes("--results")
      ? scoreResearchEvaluation(
          manifest,
          JSON.parse(readFileSync(option("--results"), "utf8")),
          args.includes("--split") ? option("--split") : "development",
        )
      : {
          manifestHash: validateResearchManifest(manifest),
          cases: manifest.cases.length,
          providerCalls: 0,
        };
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } catch (error) {
    process.stderr.write(error.message + "\n");
    process.exitCode = 1;
  }
}

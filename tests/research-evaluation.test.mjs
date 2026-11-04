import test from "node:test";
import assert from "node:assert/strict";
import {
  validateResearchManifest,
  scoreResearchEvaluation,
} from "../server/research-evaluation.mjs";

const fixture = () => ({
  version: "research-evaluation-v1",
  corpusHash: "a".repeat(64),
  cases: [
    {
      id: "development-one",
      split: "development",
      task: "retrieval",
      question: "Synthetic cell study?",
      familyIds: ["family-a"],
      expectedPaperIds: ["paper-a"],
      expectedEvidenceIds: ["span-a"],
      referenceBasis: "synthetic",
    },
    {
      id: "development-two",
      split: "development",
      task: "answer",
      question: "Synthetic methods?",
      familyIds: ["family-b"],
      expectedPaperIds: ["paper-b"],
      expectedEvidenceIds: ["span-b"],
      referenceBasis: "synthetic",
    },
    {
      id: "held-one",
      split: "held-out",
      task: "unanswerable",
      question: "Synthetic absent outcome?",
      familyIds: ["family-c"],
      expectedPaperIds: [],
      expectedEvidenceIds: [],
      referenceBasis: "synthetic",
    },
  ],
});
test("evaluation reports failures and missing cases without inventing scientific acceptance", () => {
  const manifest = fixture(),
    manifestHash = validateResearchManifest(manifest);
  const results = [
    {
      caseId: "development-one",
      attempt: 1,
      manifestHash,
      corpusHash: manifest.corpusHash,
      status: "completed",
      rankedPaperIds: ["distractor", "paper-a"],
      selectedEvidenceIds: ["span-a"],
      traceabilityValid: true,
      elapsedMs: 100,
      estimatedUSD: 0,
    },
  ];
  const report = scoreResearchEvaluation(manifest, results);
  assert.equal(report.expectedCases, 2);
  assert.equal(report.receivedCases, 1);
  assert.equal(report.hit5.value, 0.5);
  assert.equal(report.recall5.value, 0.5);
  assert.equal(report.mrr5.value, 0.25);
  assert.equal(report.evidenceCoverage.value, 0.5);
  assert.equal(report.humanReview.support.value, null);
  assert.equal(report.byReferenceBasis.synthetic.hit5.value, 0.5);
  assert.equal(report.outcomes[1].status, "missing");
  assert.throws(
    () => scoreResearchEvaluation(manifest, [...results, ...results]),
    /first attempts/,
  );
  assert.throws(
    () =>
      scoreResearchEvaluation(manifest, [
        { ...results[0], manifestHash: "bad" },
      ]),
    /fingerprint/,
  );
});

test("multi-paper recall penalizes missing relevant papers even when hit rate is perfect", () => {
  const manifest = fixture();
  manifest.cases = [manifest.cases[0]];
  manifest.cases[0].expectedPaperIds = ["paper-a", "paper-b", "paper-c"];
  const report = scoreResearchEvaluation(manifest, [
    {
      caseId: "development-one",
      attempt: 1,
      manifestHash: validateResearchManifest(manifest),
      corpusHash: manifest.corpusHash,
      status: "completed",
      rankedPaperIds: ["paper-a", "x", "y", "z", "w", "paper-b"],
      selectedEvidenceIds: [],
      traceabilityValid: true,
      elapsedMs: 0,
      estimatedUSD: 0,
    },
  ]);
  assert.equal(report.hit5.value, 1);
  assert.equal(report.recall5.value, 1 / 3);
  assert.equal(report.recall20.value, 2 / 3);
  assert.equal(report.byReferenceBasis.synthetic.recall20.value, 2 / 3);
});
test("evaluation keeps held-out families separate and requires an explicit release", () => {
  const manifest = fixture();
  const duplicated = fixture();
  duplicated.cases[0].expectedEvidenceIds.push("span-a");
  assert.throws(() => validateResearchManifest(duplicated), /unique nonempty/);
  assert.throws(
    () => scoreResearchEvaluation(manifest, [], "held-out"),
    /reviewer's release/,
  );
  const frozenHash = validateResearchManifest(manifest);
  manifest.heldOutRelease = {
    approvedBy: "Synthetic test reviewer",
    approvedAt: "2026-10-27T12:00:00Z",
  };
  assert.equal(validateResearchManifest(manifest), frozenHash);
  assert.equal(
    scoreResearchEvaluation(manifest, [], "held-out").outcomes[0].status,
    "missing",
  );
  manifest.cases[2].familyIds = ["family-a"];
  assert.throws(() => validateResearchManifest(manifest), /crosses/);
});

import { cleanText, digest } from "./metadata-utils.mjs";

export const SEMANTIC_VERSION_RULE = "same-study-abstract-v1";
export const STUDY_DIMENSIONS = [
  "question",
  "material_methods",
  "distinctive_findings",
];
export function studySource(work) {
  return Object.fromEntries(
    ["id", "title", "abstract", "authors", "published", "type", "journal"].map(
      (key) => [key, work[key] || ""],
    ),
  );
}
export function studyPairHash(preprint, journal) {
  return digest({
    rule: SEMANTIC_VERSION_RULE,
    preprint: studySource(preprint),
    journal: studySource(journal),
  });
}
export function studyComparisonInput(left, right) {
  const document = (work) => ({
    title: cleanText(work.title),
    abstract: cleanText(work.abstract),
  });
  // Author corroboration is checked deterministically before this call. Sending
  // entire affiliation arrays wastes context and invites title/name bias.
  return JSON.stringify({ left: document(left), right: document(right) });
}
const norm = (value) => cleanText(value).toLowerCase();

// Schema adherence is not factual verification. Check every quoted anchor against
// its actual source and require two separately requested, order-reversed verdicts.
export function validateStudyAssessment(assessment, left, right) {
  if (
    !assessment ||
    !["same_study", "different_study", "uncertain"].includes(assessment.verdict)
  )
    throw Error("Invalid study verdict");
  if (
    !Array.isArray(assessment.anchors) ||
    !Array.isArray(assessment.differences) ||
    !Array.isArray(assessment.identity_conflicts) ||
    !assessment.explanation?.trim()
  )
    throw Error("Incomplete study evidence");
  const dimensions = new Set();
  for (const anchor of assessment.anchors) {
    if (
      !STUDY_DIMENSIONS.includes(anchor.dimension) ||
      dimensions.has(anchor.dimension) ||
      !anchor.correspondence?.trim()
    )
      throw Error("Invalid study dimension");
    dimensions.add(anchor.dimension);
    for (const [quote, source] of [
      [anchor.left_quote, left.abstract],
      [anchor.right_quote, right.abstract],
    ]) {
      if (norm(quote).length < 20 || !norm(source).includes(norm(quote)))
        throw Error("Study anchor failed source verification");
    }
  }
  if (
    assessment.verdict === "same_study" &&
    (dimensions.size !== STUDY_DIMENSIONS.length ||
      assessment.identity_conflicts.length)
  )
    throw Error(
      "Same-study verdict lacks corroboration or contains identity conflicts",
    );
  return assessment;
}
export function acceptedStudyEvidence(result, preprint, journal) {
  try {
    if (
      result.rule !== SEMANTIC_VERSION_RULE ||
      result.sourceHash !== studyPairHash(preprint, journal) ||
      !result.model ||
      result.assessments?.length !== 2
    )
      return null;
    validateStudyAssessment(result.assessments[0], preprint, journal);
    validateStudyAssessment(result.assessments[1], journal, preprint);
    if (!result.assessments.every((item) => item.verdict === "same_study"))
      return null;
    return {
      rule: SEMANTIC_VERSION_RULE,
      sourceHash: result.sourceHash,
      model: result.model,
      assessments: result.assessments,
    };
  } catch {
    return null;
  }
}

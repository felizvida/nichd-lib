import { config } from "dotenv";
config({ override: true, quiet: true });
const { openDb } = await import("./db.mjs");
const { assessStudy } = await import("./preprint-adjudication.mjs");
const { budgetStatus } = await import("./budget.mjs");
const db = openDb();
try {
  const get = (id) => db.prepare("SELECT * FROM works WHERE id=?").get(id);
  const preprint = get("w-f210e1e0623465692d09"),
    journal = get("w-5430438181d6835c7567");
  if (!preprint || !journal) throw Error("Live regression records missing");
  const base = {
    ...preprint,
    title: "Therapy and progression in inherited Parkinson disease",
  };
  const background =
    "Parkinson disease is a progressive neurological disorder. Prior studies suggest that kinase signaling and cellular iron handling may contribute to disease progression. We investigated whether a selective kinase inhibitor could alter motor symptoms and biomarkers of oxidative stress. Standardized assessments were obtained by trained personnel. Adverse events were monitored throughout follow up. The findings support further investigation of disease modifying therapy, but independent validation is required before clinical application.";
  const cases = [
    {
      name: "real LRRK2 rewritten preprint/journal",
      expected: "same_study",
      left: preprint,
      right: journal,
    },
    {
      name: "synthetic distinct trials despite shared background/authors/title",
      expected: "not_same_study",
      left: {
        ...base,
        abstract:
          background +
          " Trial NCT01111111 enrolled 120 adults at Boston centers in 2018. Patients were randomly assigned to inhibitor or placebo for 12 months. The primary outcome was change in motor score. This is the first report from this trial.",
      },
      right: {
        ...base,
        abstract:
          background +
          " Trial NCT02222222 enrolled 240 adults at Tokyo centers in 2023. Patients were randomly assigned to inhibitor or placebo for 24 months. The primary outcome was change in motor score. This is an independent replication trial, not a follow up or revision of the Boston study.",
      },
    },
    {
      name: "synthetic human trial versus separate mouse mechanism study",
      expected: "not_same_study",
      left: {
        ...base,
        abstract:
          background +
          " We conducted a randomized double blind placebo controlled trial in 180 patients with established disease. The clinical endpoint was motor disability after one year. Participants provided blood samples for biomarker analysis.",
      },
      right: {
        ...base,
        abstract:
          background +
          " We conducted a separate mechanistic study exclusively in transgenic mice, with no human participants or clinical trial data. Knockout animals and wild type littermates received intracerebral injections and were killed for histological analysis. This animal experiment tests intracellular trafficking rather than clinical efficacy.",
      },
    },
  ];
  const results = [];
  for (const item of cases) {
    const assessments = [
      await assessStudy(db, item.left, item.right),
      await assessStudy(db, item.right, item.left),
    ];
    const same = assessments.every((a) => a.verdict === "same_study");
    const passed = item.expected === "same_study" ? same : !same;
    results.push({
      name: item.name,
      expected: item.expected,
      passed,
      assessments,
    });
    console.log(
      JSON.stringify({
        name: item.name,
        passed,
        verdicts: assessments.map((a) => a.verdict),
      }),
    );
  }
  console.log(JSON.stringify({ results, budget: budgetStatus(db) }, null, 2));
  if (results.some((item) => !item.passed)) process.exitCode = 1;
} finally {
  db.close();
}

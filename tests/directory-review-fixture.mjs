export function directoryReviewFixture(db) {
  db.prepare(
    "INSERT INTO people(id,name,username,status,role,source_date,last_seen) VALUES (?,?,?,?,?,?,?)",
  ).run(
    "appcost:review-fixture",
    "Elena Navarro",
    "enavarro",
    "current",
    "fellow",
    "2026-10-01",
    "2026-10-01",
  );
  db.prepare(
    "INSERT INTO aliases(person_id,name,normalized,source) VALUES (?,?,?,?)",
  ).run(
    "appcost:review-fixture",
    "Elena Navarro",
    "elena navarro",
    "Synthetic directory",
  );
  return {
    planId: "1".repeat(64),
    details: [
      {
        sourceId: "appcost:review-fixture",
        reason: "incompatible_name",
        incoming: {
          sourceId: "appcost:review-fixture",
          name: "Elena Marquez",
          username: "enavarro",
          identityObservedAt: "2026-10-26T00:00:00Z",
          nedObservedAt: "2026-10-26T00:00:00Z",
          facts: {
            role: {
              state: "known",
              value: "staff_scientist",
              observedAt: "2026-10-26T00:00:00Z",
              source: "Synthetic AppCost snapshot",
            },
          },
        },
        direct: {
          id: "appcost:review-fixture",
          name: "Elena Navarro",
          username: "enavarro",
          status: "current",
          source_date: "2026-10-01",
        },
        candidates: [],
        disposition: "hold_for_curator_identity_evidence",
      },
    ],
  };
}

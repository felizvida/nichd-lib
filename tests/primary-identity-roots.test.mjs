import test from "node:test";
import assert from "node:assert/strict";
import { openDb, upsertWork, setSetting } from "../server/db.mjs";
import { authorFingerprint } from "../server/knowledge.mjs";
import { digest } from "../server/metadata-utils.mjs";
import { buildInitialIdentityPlan } from "../server/review-initial-identities.mjs";

test("two independent aligned primary records can teach an ORCID without reusing propagated identities as roots", () => {
  for (const variant of [
    "supported",
    "one-root",
    "same-family",
    "same-doi",
    "initials-root",
    "collision",
    "conflict",
    "rejected",
    "unconfirmed",
  ]) {
    const db = openDb(":memory:");
    try {
      setSetting(db, "identity-resolution-policy", { enabled: true });
      db.exec(
        "INSERT INTO people(id,name,username,status,role,is_pi,is_dir,source_date,last_seen) VALUES ('p','Alex Scientist','alex','current','senior_investigator',1,1,'2026-10-26','2026-10-26'); INSERT INTO aliases VALUES ('p','Alex Scientist','alex scientist','fixture')",
      );
      const metadata = [],
        orcid = "0000-0002-1825-0097",
        ids = [];
      for (let i = 0; i < 2; i++) {
        const a = {
          name: variant === "initials-root" ? "A Scientist" : "Alex Scientist",
          affiliations: [],
        };
        const w = upsertWork(
          db,
          { doi: `10.1234/primary-${i}`, title: `Primary ${i}`, authors: [a] },
          "fixture",
        );
        ids.push(w.id);
        if (variant === "one-root" && i === 1) continue;
        metadata.push({
          workId: w.id,
          metadata: {
            source: "crossref-author-metadata",
            doi: `10.1234/primary-${i}`,
            title: `Primary ${i}`,
            authors: [
              { name: "Alex Scientist", affiliations: ["NICHD, NIH"], orcid },
            ],
          },
        });
        if (variant === "rejected" && i === 0) {
          db.prepare(
            "INSERT INTO identity_reviews VALUES (?,0,NULL,'rejected','Independent rejection','2026-10-27')",
          ).run(w.id);
          db.prepare("INSERT INTO identity_review_bindings VALUES (?,0,?)").run(
            w.id,
            authorFingerprint(a),
          );
        }
      }
      if (variant === "same-family")
        db.prepare("UPDATE paper_families SET family_id=? WHERE work_id=?").run(
          "shared",
          ids[0],
        );
      if (variant === "same-family")
        db.prepare("UPDATE paper_families SET family_id=? WHERE work_id=?").run(
          "shared",
          ids[1],
        );
      if (variant === "same-doi") {
        db.prepare("UPDATE works SET doi='10.1234/primary-0' WHERE id=?").run(
          ids[1],
        );
        metadata[1].metadata.doi = "10.1234/primary-0";
      }
      if (variant === "collision")
        db.exec(
          "INSERT INTO directory_name_guards VALUES ('q','Alex Scientist','Alex Scientist','fixture','2026-10-27','Independent namesake')",
        );
      if (variant === "conflict")
        metadata.push({
          ...metadata[0],
          metadata: {
            ...metadata[0].metadata,
            source: "europepmc-author-metadata",
            authors: [
              {
                name: "Alex Scientist",
                affiliations: ["NICHD, NIH"],
                orcid: "0000-0001-5109-3700",
              },
            ],
          },
        });
      if (variant === "unconfirmed")
        db.exec("UPDATE people SET last_seen=NULL");
      const target = upsertWork(
        db,
        {
          doi: "10.1234/initial-target",
          title: "Initial target",
          authors: [{ name: "A Scientist", affiliations: [], orcid }],
        },
        "fixture",
      ).id;
      const plan = buildInitialIdentityPlan(db, { metadata });
      assert.equal(
        plan.plan.some((p) => p.workId === target),
        variant === "supported",
        variant,
      );
      if (variant === "supported") {
        const proof = plan.plan.find((p) => p.workId === target).evidence[0];
        assert.equal(proof.kind, "independent_primary_orcid");
        assert.equal(new Set(proof.anchors.map((r) => r.doi)).size, 2);
        assert.ok(proof.anchors.every((r) => r.primaryMetadataHash));
      }
    } finally {
      db.close();
    }
  }
});

test("same-publication observed NIH contact evidence resolves only its compatible unique owner", () => {
  for (const conflict of [false, true]) {
    const db = openDb(":memory:");
    try {
      setSetting(db, "identity-resolution-policy", { enabled: true });
      db.exec(
        "INSERT INTO people(id,name,username,status,role,is_pi,is_dir,source_date,last_seen) VALUES ('p','Alex Scientist','alex','current','senior_investigator',1,1,'2026-10-26','2026-10-26'); INSERT INTO aliases VALUES ('p','Alex Scientist','alex scientist','fixture')",
      );
      if (conflict)
        db.exec(
          "INSERT INTO people(id,name,status,source_date) VALUES ('q','Other Researcher','current','2026-10-26')",
        );
      db.prepare(
        "INSERT INTO person_identity_keys VALUES (?,'nih_email_sha256',?,'fixture','2026-10-26')",
      ).run(conflict ? "q" : "p", digest("alex@nih.gov"));
      const work = upsertWork(
        db,
        {
          doi: "10.1234/contact",
          title: "Direct author contact",
          authors: [{ name: "Alex Scientist", affiliations: [] }],
        },
        "fixture",
      );
      const metadata = [
        {
          workId: work.id,
          metadata: {
            source: "stored-jats-author-metadata",
            doi: "10.1234/contact",
            title: "Direct author contact",
            authors: [
              {
                name: "Alex Scientist",
                affiliations: conflict ? ["NICHD"] : [],
                email: "alex@nih.gov",
              },
            ],
          },
        },
      ];
      const result = buildInitialIdentityPlan(db, { metadata });
      assert.equal(result.plan.length, conflict ? 0 : 1);
      if (!conflict) assert.equal(result.plan[0].personId, "p");
    } finally {
      db.close();
    }
  }
});

test("an owned contact or ORCID cannot erase a contradictory expanded primary author name", () => {
  const db = openDb(":memory:");
  try {
    setSetting(db, "identity-resolution-policy", { enabled: true });
    db.exec(
      "INSERT INTO people(id,name,username,status,role,is_pi,is_dir,source_date,last_seen) VALUES ('p','Alex Kristen Scientist','alex','current','senior_investigator',1,1,'2026-10-26','2026-10-26'); INSERT INTO aliases VALUES ('p','Alex Kristen Scientist','alex kristen scientist','fixture')",
    );
    db.prepare(
      "INSERT INTO person_identity_keys VALUES ('p','nih_email_sha256',?,'fixture','2026-10-26')",
    ).run(digest("alex@nih.gov"));
    const work = upsertWork(
      db,
      {
        doi: "10.1234/contradictory-contact",
        title: "Contradictory expanded name",
        authors: [{ name: "Alex K Scientist", affiliations: [] }],
      },
      "fixture",
    );
    const metadata = [
      {
        workId: work.id,
        metadata: {
          source: "stored-jats-author-metadata",
          doi: "10.1234/contradictory-contact",
          title: "Contradictory expanded name",
          authors: [
            {
              name: "Alex Kendall Scientist",
              affiliations: ["NICHD"],
              email: "alex@nih.gov",
            },
          ],
        },
      },
    ];
    assert.equal(buildInitialIdentityPlan(db, { metadata }).plan.length, 0);
    metadata[0].metadata.authors[0].name = "Alex Kristen Scientist";
    assert.equal(buildInitialIdentityPlan(db, { metadata }).plan.length, 1);
  } finally {
    db.close();
  }
});

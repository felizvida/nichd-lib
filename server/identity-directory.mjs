import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createNedClient } from "./ned-client.mjs";
import {
  digest,
  normalizeName,
  isNichdAffiliation,
} from "./metadata-utils.mjs";
import {
  compatibleDirectoryName,
  hasExpandedGivenName,
} from "./author-names.mjs";

const source = "NIH NED observed profile";
export function needsDirectoryRoleEvidence(db, person) {
  if (
    !person ||
    person.status !== "current" ||
    (person.role && person.role !== "unknown") ||
    !person.username
  )
    return false;
  const group = db
    .prepare(
      "SELECT group_key FROM person_research_role_groups WHERE person_id=? ORDER BY as_of DESC LIMIT 1",
    )
    .get(person.id)?.group_key;
  return !group || group === "unknown";
}
async function observedDirRole(db, client, profile) {
  const anchors = new Set(
    db
      .prepare(
        "SELECT lower(username) username FROM people WHERE role='scientific_director' AND is_pi=1 AND is_dir=1 AND status='current' AND username IS NOT NULL",
      )
      .all()
      .map((r) => r.username),
  );
  const chain = [],
    seen = new Set();
  let p = profile,
    confirmed = false;
  for (let step = 0; step < 10 && p; step++) {
    if (seen.has(p.username)) break;
    seen.add(p.username);
    chain.push({
      username: p.username,
      classification: p.classification,
      title: p.title,
      ic: p.ic,
      sourceUrl: p.sourceUrl,
    });
    if (
      anchors.has(p.username) &&
      /NICHD|Child Health/i.test(p.ic) &&
      /scientific director/i.test(p.title + " " + p.classification)
    ) {
      confirmed = true;
      break;
    }
    const contractor = /contractor/i.test(p.classification + " " + p.title);
    const next = contractor
      ? p.links.COR ||
        p.links["Contracting Officer Representative"] ||
        p.links["Point of Contact"] ||
        p.links["Point Of Contact"]
      : p.links.Supervisor;
    if (!next?.url || !client.detail) break;
    try {
      p = await client.detail(next.url);
    } catch {
      break;
    }
  }
  if (!confirmed || !/NICHD|Child Health/i.test(profile.ic))
    return {
      role: null,
      group: "unknown",
      isPi: 0,
      isDir: 0,
      basis:
        "Directory identity confirmed; current DIR reporting path not established",
      chain,
    };
  const title = profile.title + " " + profile.classification;
  let role = "other",
    group = "dir_other",
    isPi = 0;
  if (/contractor/i.test(title)) {
    role = "contractor";
    group = "contractor";
  } else if (
    /scientific director|senior investigator|senior clinician|senior scientist|tenure.track investigator|principal investigator/i.test(
      title,
    )
  ) {
    role = /scientific director/i.test(title)
      ? "scientific_director"
      : "senior_investigator";
    group = "pi";
    isPi = 1;
  } else if (/staff scientist/i.test(title)) {
    role = "staff_scientist";
    group = "staff_scientist";
  } else if (/fellow|post.?doc|postbac|student|trainee|intern/i.test(title)) {
    role = "fellow";
    group = "trainee";
  } else if (/special volunteer/i.test(title)) {
    role = "special_volunteer";
    group = "special_volunteer";
  }
  return {
    role,
    group,
    isPi,
    isDir: 1,
    basis:
      "Current NED profile and observed reporting path reach the scientific-director position; role follows the observed title/classification",
    chain,
  };
}
export function enqueueDirectoryEvidence(db) {
  let enqueued = 0,
    lastWork = null,
    authors = [];
  for (const c of db
    .prepare(
      `SELECT c.work_id,c.position,c.candidates_json,c.person_id,c.status FROM author_resolution_cases c JOIN works w ON w.id=c.work_id WHERE c.active=1 AND w.review_status!='excluded' AND c.status IN ('needs_directory_context','needs_directory_history','needs_identity_review','needs_metadata','source_incomplete','verified_role_unknown') ORDER BY w.year DESC,w.id,c.position`,
    )
    .iterate()) {
    if (c.work_id !== lastWork) {
      lastWork = c.work_id;
      authors = JSON.parse(
        db.prepare("SELECT authors FROM works WHERE id=?").get(lastWork)
          .authors,
      );
    }
    const a = authors[c.position];
    const established =
      c.status === "verified_role_unknown" && c.person_id
        ? db.prepare("SELECT * FROM people WHERE id=?").get(c.person_id)
        : null;
    const roleGap = needsDirectoryRoleEvidence(db, established);
    if (
      !a ||
      (!roleGap &&
        (!hasExpandedGivenName(a.name) ||
          !(a.affiliations || []).some(isNichdAffiliation)))
    )
      continue;
    const ids = JSON.parse(c.candidates_json),
      pid = roleGap ? established.id : ids.length === 1 ? ids[0] : null;
    if (ids.length > 1) continue;
    const p = pid
      ? db.prepare("SELECT * FROM people WHERE id=?").get(pid)
      : null;
    // Established identities do not need a fresh search to verify the printed
    // name; missing cluster evidence is presented for human role review.
    if (p?.last_seen && !roleGap) continue;
    const key = roleGap
      ? `role:${pid}`
      : pid
        ? `person:${pid}`
        : `name:${normalizeName(a.name)}`;
    enqueued += db
      .prepare(
        "INSERT OR IGNORE INTO directory_lookup_jobs(lookup_key,name,expected_person_id,expected_username) VALUES (?,?,?,?)",
      )
      .run(key, roleGap ? p.name : a.name, pid, p?.username || null).changes;
  }
  return { enqueued };
}

export async function collectDirectoryEvidence(
  db,
  {
    limit = 10,
    now,
    dataRoot = process.env.DATA_DIR || "data",
    clientFactory = createNedClient,
    renewLease = () => {},
    checkStorage = () => {},
    sleep,
  } = {},
) {
  if (!Number.isInteger(limit) || limit < 0 || limit > 2000)
    throw Error("Invalid directory evidence budget");
  const at = new Date(now || Date.now()).toISOString(),
    directory = path.resolve(dataRoot, "private", "identity-directory");
  const observed = [];
  const client = clientFactory({
    ...(sleep ? { sleep } : {}),
    onProfile: async (p, html) => {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const id = digest({ profile: p, at }),
        rawPath = path.join(directory, `${id}.html`);
      writeFileSync(rawPath, html, { mode: 0o600, flag: "wx" });
      db.prepare(
        "INSERT OR IGNORE INTO directory_profile_observations VALUES (?,?,?,?,?,?)",
      ).run(
        id,
        p.username,
        at,
        p.sourceUrl,
        JSON.stringify(p),
        path.relative(path.resolve(dataRoot), rawPath),
      );
      observed.push(p);
    },
  });
  const pending = db
    .prepare(
      "SELECT * FROM directory_lookup_jobs WHERE status='pending' ORDER BY CASE WHEN lookup_key LIKE 'role:%' THEN 0 WHEN expected_username IS NOT NULL THEN 1 ELSE 2 END,rowid LIMIT ?",
    )
    .all(limit);
  const retries = db
    .prepare(
      "SELECT * FROM directory_lookup_jobs WHERE (status IN ('retry_wait','not_found','not_confirmed') OR (status='found' AND lookup_key LIKE 'role:%')) AND retry_at<=? ORDER BY CASE WHEN status='retry_wait' THEN 0 ELSE 1 END,retry_at,rowid LIMIT ?",
    )
    .all(at, limit);
  const jobs = [];
  let pi = 0,
    ri = 0;
  // Four new cases per due retry prevents monthly negative lookups from
  // permanently starving older, never-checked authors, and still revisits failures.
  while (jobs.length < limit && (pi < pending.length || ri < retries.length)) {
    for (let n = 0; n < 4 && pi < pending.length && jobs.length < limit; n++)
      jobs.push(pending[pi++]);
    if (ri < retries.length && jobs.length < limit) jobs.push(retries[ri++]);
  }
  const report = {
    selected: jobs.length,
    confirmed: 0,
    imported: 0,
    roleRefreshed: 0,
    ambiguous: 0,
    unavailable: 0,
    requests: 0,
  };
  for (const job of jobs) {
    checkStorage();
    renewLease();
    let result;
    try {
      result = await client.lookup({
        name: job.name,
        username: job.expected_username,
      });
    } catch {
      result = {
        status: "retry_wait",
        reason: "directory_source_unavailable",
        profiles: [],
      };
    }
    const roleEvidence =
      result.status === "found"
        ? await observedDirRole(db, client, result.profiles[0])
        : null;
    let status = result.status,
      reason = result.reason,
      pid = null;
    db.exec("BEGIN IMMEDIATE");
    try {
      if (status === "found") {
        const p = result.profiles[0];
        const existing = db
          .prepare("SELECT * FROM people WHERE lower(username)=?")
          .all(p.username);
        const expected = job.expected_person_id
          ? db
              .prepare("SELECT * FROM people WHERE id=?")
              .get(job.expected_person_id)
          : null;
        const guardNames = job.expected_person_id
          ? db
              .prepare(
                "SELECT DISTINCT canonical_name FROM directory_name_guards WHERE person_id=?",
              )
              .all(job.expected_person_id)
          : [];
        const exactOfficialBinding =
          guardNames.some(
            (g) => normalizeName(g.canonical_name) === normalizeName(p.name),
          ) && /NICHD|Child Health/i.test(p.ic);
        if (
          !compatibleDirectoryName(job.name, p.name) ||
          existing.length > 1 ||
          (job.expected_person_id &&
            !job.expected_username &&
            !expected &&
            !exactOfficialBinding) ||
          (expected?.username && expected.username.toLowerCase() !== p.username)
        ) {
          status = "ambiguous";
          reason = "stable_directory_binding_needs_review";
        } else {
          pid =
            existing[0]?.id || job.expected_person_id || `ned:${p.username}`;
          const previous = db
            .prepare("SELECT * FROM people WHERE id=?")
            .get(pid);
          const evidence = digest(p);
          // A found NED profile establishes directory presence, not a DIR role,
          // alumni departure or employment end date. Existing status and role
          // decisions remain intact; new identities start with unknown cluster.
          db.prepare(
            `INSERT INTO people(id,name,username,status,role,is_pi,is_dir,source_date,last_seen) VALUES (?,?,?,'current',NULL,0,0,?,?) ON CONFLICT(id) DO UPDATE SET last_seen=excluded.last_seen`,
          ).run(pid, p.name, p.username, at, at);
          for (const name of new Set([p.name, job.name]))
            db.prepare("INSERT OR IGNORE INTO aliases VALUES (?,?,?,?)").run(
              pid,
              name,
              normalizeName(name),
              source,
            );
          if (job.expected_person_id)
            db.prepare(
              `INSERT INTO directory_identity_links VALUES ('appcost',?,?,?,?) ON CONFLICT(source_system,source_key) DO UPDATE SET person_id=excluded.person_id,evidence_hash=excluded.evidence_hash,observed_at=excluded.observed_at`,
            ).run(job.expected_person_id, pid, evidence, at);
          db.prepare(
            "INSERT OR IGNORE INTO person_affiliation_observations VALUES (?,?,?,?,1,?)",
          ).run(
            pid,
            p.ic,
            source,
            at,
            "Positive live NED profile; directory presence observed, employment dates not inferred",
          );
          db.prepare(
            "INSERT OR IGNORE INTO person_status_claims(person_id,status,basis,observed_at) VALUES (?,?,?,?)",
          ).run(
            pid,
            previous?.status || "current",
            "NED profile found; prior explicit status retained",
            at,
          );
          for (const email of new Set(
            [p.nihEmail, p.workEmail].filter((e) =>
              /^[^\s@]+@(?:[a-z0-9-]+\.)*nih\.gov$/i.test(e),
            ),
          ))
            db.prepare(
              "INSERT OR IGNORE INTO person_identity_keys VALUES (?,'nih_email_sha256',?,?,?)",
            ).run(pid, digest(email.toLowerCase()), source, at);
          const fillMissingRole =
            previous &&
            needsDirectoryRoleEvidence(db, previous) &&
            roleEvidence.isDir;
          if (!previous || fillMissingRole) {
            db.prepare(
              "UPDATE people SET role=?,is_pi=?,is_dir=?,source_date=? WHERE id=?",
            ).run(
              roleEvidence.role,
              roleEvidence.isPi,
              roleEvidence.isDir,
              at,
              pid,
            );
            db.prepare(
              "INSERT OR IGNORE INTO person_research_role_groups VALUES (?,?,?,?,?)",
            ).run(
              pid,
              roleEvidence.group,
              source,
              at,
              JSON.stringify(roleEvidence),
            );
            db.prepare(
              "INSERT OR IGNORE INTO person_role_claims(person_id,role,title,source,as_of) VALUES (?,?,?,?,?)",
            ).run(
              pid,
              roleEvidence.role || "unknown",
              p.title || p.classification || "",
              source,
              at,
            );
            if (roleEvidence.isDir)
              db.prepare(
                "INSERT OR IGNORE INTO person_dir_history VALUES (?,?,?,?)",
              ).run(pid, source, at, JSON.stringify(roleEvidence));
            if (previous) report.roleRefreshed++;
            else report.imported++;
          }
          report.confirmed++;
        }
      }
      if (status === "ambiguous") report.ambiguous++;
      else if (status !== "found") report.unavailable++;
      const retryAt =
        status === "retry_wait"
          ? new Date(new Date(at).getTime() + 86400000).toISOString()
          : ["not_found", "not_confirmed"].includes(status) ||
              (status === "found" &&
                job.lookup_key.startsWith("role:") &&
                needsDirectoryRoleEvidence(
                  db,
                  db.prepare("SELECT * FROM people WHERE id=?").get(pid),
                ))
            ? new Date(new Date(at).getTime() + 30 * 86400000).toISOString()
            : null;
      db.prepare(
        "UPDATE directory_lookup_jobs SET status=?,attempts=attempts+1,last_attempt_at=?,retry_at=?,reason=?,person_id=? WHERE lookup_key=?",
      ).run(status, at, retryAt, reason, pid, job.lookup_key);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  report.requests = client.requests();
  return report;
}

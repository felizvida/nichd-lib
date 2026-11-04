// Broad DIR groups describe the latest observed directory role, never the
// author's role at publication. Appointment, affiliation and identity stay separate.
export const CLUSTER_RULE = "nichd-division-role-clusters-v3";
export const CLUSTER_LABELS = {
  pi: "PI / research leader",
  staff_scientist: "Staff scientist / clinician",
  trainee: "Trainee",
  special_volunteer: "Volunteer / emeritus",
  research_support_staff: "Research support staff",
  administrative_staff: "Administrative staff",
  contractor: "Contractor",
  dir_other: "DIR–Other",
  der: "DER",
  dea: "DEA",
  ncmrr: "NCMRR",
  nichd_other: "NICHD-other",
};
const DIVISIONS = ["der", "dea", "ncmrr"];
const DIR_GROUPS = new Set(
  Object.keys(CLUSTER_LABELS).filter(
    (key) => ![...DIVISIONS, "nichd_other"].includes(key),
  ),
);

export function directoryCluster(row, reviewedGroup = null) {
  const divisions = DIVISIONS.filter((key) => row[`is_${key}_person`] === 1);
  if (divisions.length > 1 || (divisions.length && row.is_dir_person))
    return "unknown";
  if (divisions.length === 1) return divisions[0];
  if (!row.is_dir_person)
    return /^NICHD(?:\s*(?:\(|$))/i.test(String(row.ned_ic || "").trim())
      ? "nichd_other"
      : "unknown";
  const reviewed =
    {
      pi_research_leader: "pi",
      staff_scientist_clinician: "staff_scientist",
      volunteer_emeritus: "special_volunteer",
    }[reviewedGroup] || reviewedGroup;
  if (DIR_GROUPS.has(reviewed)) return reviewed;
  if (DIR_GROUPS.has(row.research_role_cluster))
    return row.research_role_cluster;
  const title = String(row.role_title || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
  if (row.role_type === "contractor" || /^contract worker\b/.test(title))
    return "contractor";
  if (
    /^(?:special volunteer(?:\s*\([^()]+\))?|volunteer|scientist emeritus)$/.test(
      title,
    )
  )
    return "special_volunteer";
  if (
    row.role_type === "staff_scientist" ||
    ["staff scientist", "staff clinician"].includes(title)
  )
    return "staff_scientist";
  if (
    [
      "program analyst",
      "program assistant",
      "program specialist",
      "fellowship program analyst",
      "senior advisor for division resources",
      "space management specialist",
    ].includes(title)
  )
    return "administrative_staff";
  if (title === "program director") return "dir_other";
  if (row.is_pi) return "pi";
  if (
    ["fellow", "student", "postdoc", "postbac", "trainee", "intern"].includes(
      row.role_type,
    ) ||
    /fellow|post-bac|postbac|postdoc|irta|student/.test(title)
  )
    return "trainee";
  if (
    [
      "research assistant",
      "senior research assistant",
      "lab manager",
      "animal facility manager",
      "animal health program specialist",
      "animal health technician",
      "chemist",
      "biologist",
      "microbiologist",
      "nurse practitioner (research)",
    ].includes(title)
  )
    return "research_support_staff";
  return "dir_other";
}

export function reviewedDirectoryGroup(source, personId, asOf) {
  const columns = new Set(
    source
      .prepare("PRAGMA table_info(person_annotation)")
      .all()
      .map((c) => c.name),
  );
  if (!columns.has("valid_from")) return null;
  return (
    source
      .prepare(
        `SELECT annotation_value FROM person_annotation
    WHERE person_id=? AND annotation_type='research_role_group'
      AND valid_from<=? AND (valid_to IS NULL OR valid_to>=?)
    ORDER BY valid_from DESC,rowid DESC LIMIT 1`,
      )
      .get(personId, asOf, asOf)?.annotation_value || null
  );
}

export function storeDirectoryGroup(
  db,
  row,
  asOf,
  reviewedGroup = null,
  personId = `appcost:${row.person_id}`,
) {
  const group = directoryCluster(row, reviewedGroup);
  db.prepare(
    "INSERT OR REPLACE INTO person_research_role_groups VALUES (?,?,?,?,?)",
  ).run(
    personId,
    group,
    "AppCost DIR role clusters",
    asOf,
    `${CLUSTER_RULE}; ${reviewedGroup ? `reviewed group ${reviewedGroup}` : row.research_role_cluster ? "materialized directory cluster" : "directory title/category"}; division flags follow director positions; latest observed role, not role at publication`,
  );
  return group;
}

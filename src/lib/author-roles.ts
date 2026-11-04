export const AUTHOR_ROLE_LABELS: Record<string, string> = {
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
  dir_alumni: "DIR alum",
  alumni: "Other alum",
  unknown: "Cluster unassigned",
};

export const AUTHOR_ROLE_KEYS = Object.keys(AUTHOR_ROLE_LABELS).filter(
  (key) => key !== "unknown",
);

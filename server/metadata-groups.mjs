import { CLUSTER_LABELS } from "./role-clusters.mjs";
const dirRoles = new Set(
  Object.keys(CLUSTER_LABELS).filter(
    (key) => !["der", "dea", "ncmrr", "nichd_other"].includes(key),
  ),
);
export const AUTHOR_GROUP_LABELS = {
  dir: "DIR",
  ...CLUSTER_LABELS,
  dir_alumni: "DIR alumni",
  all_alumni: "Recorded alumni",
  alumni: "Other alumni",
  unknown: "Verified author, role unassigned",
};
export const AUTHOR_GROUP_KEYS = Object.keys(AUTHOR_GROUP_LABELS);
export const AUTHOR_GROUP_OPTIONS = AUTHOR_GROUP_KEYS.map((key) => ({
  key,
  label: AUTHOR_GROUP_LABELS[key],
}));
export function identityGroups(identity) {
  if (identity.status !== "verified" || !identity.personId) return [];
  const classification =
    identity.directoryStatus === "alumni" &&
    CLUSTER_LABELS[identity.latestDirectoryGroup]
      ? identity.latestDirectoryGroup
      : identity.role;
  const groups = new Set([identity.role, classification]);
  if (dirRoles.has(classification)) groups.add("dir");
  if (identity.dirAlum) groups.add("dir_alumni");
  if (identity.directoryStatus === "alumni" || identity.dirAlum)
    groups.add("all_alumni");
  return [...groups];
}

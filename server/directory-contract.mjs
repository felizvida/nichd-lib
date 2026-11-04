import { createHash } from "node:crypto";
import { z } from "zod";
import { CLUSTER_RULE } from "./role-clusters.mjs";

const text = z.string().trim().min(1).max(500);
const time = z.string().datetime({ offset: true });
const observation = z.discriminatedUnion("state", [
  z.object({ state: z.literal("known"), value: text, observedAt: time, source: text }).passthrough(),
  z.object({ state: z.enum(["unknown", "cleared"]), value: z.null(), observedAt: time, source: text }).passthrough(),
]);
const facts = z.object(Object.fromEntries(
  ["status", "role", "roleGroup", "title", "division", "labId"].map(key => [key, observation.optional()]),
)).passthrough();

// Optional additive fields survive parsing and participate in the checksum.
export const directorySchema = z.object({
  format: z.literal("nichd-directory"),
  schemaVersion: z.string().regex(/^1\.\d+$/),
  roleMappingVersion: z.literal(CLUSTER_RULE),
  producer: z.object({ name: z.literal("appcost"), version: text }).passthrough(),
  snapshot: z.object({
    id: text, observedAt: time, exportedAt: time,
    scope: z.literal("nichd-current-and-historical"), complete: z.literal(true),
    guardCoverage: z.literal("complete-appcost-snapshot").optional(),
  }).passthrough(),
  counts: z.object({ people: z.number().int().nonnegative(), labs: z.number().int().nonnegative(), memberships: z.number().int().nonnegative(), guards: z.number().int().nonnegative().optional() }).passthrough(),
  data: z.object({
    people: z.array(z.object({
      sourceId: z.string().regex(/^appcost:[A-Za-z0-9_-]+$/),
      name: text, username: z.string().max(100).regex(/^[a-z0-9_.-]+$/).nullable(),
      identityObservedAt: time, facts,
      nedObservedAt: time.nullable().optional(),
      aliases: z.array(text).optional(),
    }).passthrough()).max(100000),
    labs: z.array(z.object({ id: text, name: text, piSourceId: text.nullable(), observedAt: time }).passthrough()).max(100000),
    memberships: z.array(z.object({ id: text, personSourceId: text, labId: text, observedFrom: time, observedTo: time.nullable(), source: text }).passthrough()).max(1000000),
    guards: z.array(z.object({ sourceId: z.string().regex(/^appcost:[A-Za-z0-9_-]+$/), name: text, canonicalName: text, canonicalConfirmed: z.boolean().optional(),
      username: z.string().max(100).regex(/^[a-z0-9_.-]+$/).nullable(), observedAt: time, nedObservedAt: time.nullable().optional() }).passthrough()).max(1000000).optional(),
  }).passthrough(),
  checksum: z.string().regex(/^[a-f0-9]{64}$/),
}).passthrough();

export function canonicalJSON(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJSON).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonicalJSON(value[k])}`).join(",")}}`;
  return JSON.stringify(value);
}
export const hash = value => createHash("sha256").update(canonicalJSON(value)).digest("hex");
export function packageChecksum(document) {
  const { checksum: _checksum, ...payload } = document;
  return hash(payload);
}
export function validateDirectoryPackage(input) {
  const result = directorySchema.safeParse(input);
  if (!result.success) throw Object.assign(Error("Invalid directory format, required field, or supported version"), {
    validationPaths: [...new Set(result.error.issues.map(issue => issue.path.map(part => typeof part === "number" ? "[]" : part).join(".")))],
  });
  const doc = result.data;
  if (packageChecksum(doc) !== doc.checksum) throw Error("Directory checksum mismatch");
  const fail = reason => { throw Error(`Invalid directory package: ${reason}`); };
  const unique = (rows, key) => {
    const keys = rows.map(r => r[key]);
    if (new Set(keys).size !== keys.length) fail(`duplicate ${key}`);
    return new Set(keys);
  };
  const people = unique(doc.data.people, "sourceId"), labs = unique(doc.data.labs, "id");
  unique(doc.data.memberships, "id");
  const usernames = doc.data.people.filter(p => p.username);
  unique(usernames, "username");
  for (const key of ["people", "labs", "memberships"])
    if (doc.counts[key] !== doc.data[key].length) fail("record count mismatch");
  const cutoff = Date.parse(doc.snapshot.observedAt);
  if (cutoff > Date.parse(doc.snapshot.exportedAt)) fail("snapshot follows export time");
  const observed = date => { if (Date.parse(date) > cutoff) fail("observation follows snapshot time"); };
  if (doc.data.guards) {
    if (doc.counts.guards !== doc.data.guards.length) fail("guard count mismatch");
    if (new Set(doc.data.guards.map(g => JSON.stringify([g.sourceId, g.name]))).size !== doc.data.guards.length) fail("duplicate guard");
    for (const g of doc.data.guards) { observed(g.observedAt); if (g.nedObservedAt) observed(g.nedObservedAt); }
    const canonicalGuards = new Set(doc.data.guards.filter(g => g.name === g.canonicalName && g.canonicalConfirmed !== false).map(g => JSON.stringify([g.sourceId,g.name,g.username])));
    for (const p of doc.data.people)
      if (!canonicalGuards.has(JSON.stringify([p.sourceId,p.name,p.username]))) fail("missing canonical person guard");
  } else if (doc.counts.guards !== undefined || doc.snapshot.guardCoverage) fail("missing declared guard context");
  for (const p of doc.data.people) {
    observed(p.identityObservedAt);
    if (p.nedObservedAt) observed(p.nedObservedAt);
    for (const key of ["status", "role", "roleGroup", "title", "division", "labId"]) {
      const fact = p.facts[key];
      if (!fact) continue;
      observed(fact.observedAt);
      if (key === "status" && fact.state === "known" && !["current", "inactive"].includes(fact.value)) fail("unknown status value");
      if (key === "labId" && fact.state === "known" && !labs.has(fact.value)) fail("missing lab reference");
    }
  }
  for (const lab of doc.data.labs) {
    observed(lab.observedAt);
    if (lab.piSourceId && !people.has(lab.piSourceId)) fail("missing PI reference");
  }
  for (const m of doc.data.memberships) {
    observed(m.observedFrom);
    if (m.observedTo) { observed(m.observedTo); if (Date.parse(m.observedTo) < Date.parse(m.observedFrom)) fail("reversed membership dates"); }
    if (!people.has(m.personSourceId) || !labs.has(m.labId)) fail("missing membership reference");
  }
  return doc;
}

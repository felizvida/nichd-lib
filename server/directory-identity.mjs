import { digest } from "./metadata-utils.mjs";
import { compatibleDirectoryName } from "./author-names.mjs";

// Stable usernames join a newly observed NED identity to a later AppCost
// snapshot. Existing people/history are never merged on a name alone.
export function directoryPersonId(db, row, asOf, { register = false } = {}) {
  const sourceId = `appcost:${row.person_id}`,
    username = String(row.nih_username || "")
      .trim()
      .toLowerCase();
  const direct = db.prepare("SELECT * FROM people WHERE id=?").get(sourceId);
  const linked = db
    .prepare(
      "SELECT person_id FROM directory_identity_links WHERE source_system='appcost' AND source_key=?",
    )
    .get(sourceId);
  const target = linked
    ? db.prepare("SELECT * FROM people WHERE id=?").get(linked.person_id)
    : null;
  if (direct && target && direct.id !== target.id)
    throw Error("Conflicting established directory identities require review");
  const existing = target || direct;
  if (existing) {
    if (
      username &&
      existing.username &&
      existing.username.toLowerCase() !== username
    )
      throw Error("Directory username changed; identity review required");
    return existing.id;
  }
  if (!username) return sourceId;
  const matches = db
    .prepare("SELECT * FROM people WHERE lower(username)=?")
    .all(username);
  if (!matches.length) return sourceId;
  if (
    matches.length !== 1 ||
    !matches[0].id.startsWith("ned:") ||
    !row.last_seen_in_ned ||
    !compatibleDirectoryName(row.display_name, matches[0].name)
  )
    throw Error(
      "Unconfirmed or conflicting directory username binding requires review",
    );
  const id = matches[0].id;
  if (register)
    db.prepare(
      "INSERT INTO directory_identity_links VALUES ('appcost',?,?,?,?)",
    ).run(
      sourceId,
      id,
      digest({
        sourceId,
        username,
        name: row.display_name,
        sourceObservedAt: row.last_seen_in_ned,
        snapshot: asOf,
      }),
      asOf,
    );
  return id;
}

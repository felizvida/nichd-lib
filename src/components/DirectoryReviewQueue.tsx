import { useEffect, useState } from "react";
import { api } from "../api";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import "../directory-review.css";

type Person = {
  id: string;
  name: string;
  username: string | null;
  status: string;
  role?: string;
  source_date: string | null;
  last_seen?: string | null;
  aliases?: { name: string; source: string }[];
  roleClaims?: {
    role: string;
    title: string | null;
    source: string;
    as_of: string;
  }[];
};
type Decision = {
  id: string;
  decision: string;
  target_person_id: string | null;
  evidence_source: string;
  evidence_date: string | null;
  rationale: string;
  reviewed_by: string;
  recorded_at: string;
  active: number;
  targetName: string | null;
};
type Item = {
  id: string;
  sourceId: string;
  reason: string;
  state: string;
  fingerprint: string;
  incoming: {
    name: string;
    username: string | null;
    identityObservedAt: string;
    nedObservedAt?: string | null;
    facts: Record<
      string,
      { state: string; value: string | null; observedAt: string }
    >;
  };
  original: { direct: Person | null; candidates: Person[] };
  current: { people: Person[] };
  history: Decision[];
};
type Queue = {
  total: number;
  offset: number;
  limit: number;
  items: Item[];
  counts: {
    cases: number;
    pending: number;
    same_person: number;
    different_people: number;
    uncertain: number;
    stale: number;
  };
};
const labels: Record<string, string> = {
  pending: "Needs review",
  same_person: "Same person",
  different_people: "Different people",
  uncertain: "Needs evidence",
  stale: "Evidence changed",
};
const reasons: Record<string, string> = {
  incompatible_name: "The names differ beyond the automatic matching rules.",
  identity_conflict: "The stored identity mapping needs review.",
  stable_id_username_disagreement:
    "The stored source ID and NIH username disagree.",
  username_has_multiple_owners:
    "The NIH username has more than one library identity.",
  multiple_source_records_for_person:
    "Several source records point to one library identity.",
};
const date = (s?: string | null) => s?.slice(0, 10) || "Unknown";
const words = (s?: string | null) => s?.replaceAll("_", " ") || "Unknown";
function PersonRecord({ person }: { person: Person }) {
  return (
    <div className="directory-person">
      <strong>{person.name}</strong>
      <dl>
        <div>
          <dt>NIH username</dt>
          <dd>{person.username || "Unknown"}</dd>
        </div>
        <div>
          <dt>Observed</dt>
          <dd>{date(person.source_date)}</dd>
        </div>
        <div>
          <dt>Status</dt>
          <dd>{words(person.status)}</dd>
        </div>
        {person.role && (
          <div>
            <dt>Role</dt>
            <dd>{words(person.role)}</dd>
          </div>
        )}
        {person.last_seen && (
          <div>
            <dt>NED observation</dt>
            <dd>{date(person.last_seen)}</dd>
          </div>
        )}
      </dl>
      {!!person.roleClaims?.length && (
        <details>
          <summary>Role evidence</summary>
          {person.roleClaims.map((r, i) => (
            <p key={i}>
              {r.title || words(r.role)} · {r.source} · {date(r.as_of)}
            </p>
          ))}
        </details>
      )}
      {!!person.aliases?.length && (
        <details>
          <summary>Recorded names</summary>
          <ul>
            {person.aliases.map((a, i) => (
              <li key={i}>
                {a.name} · {a.source}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
function ReviewCase({ item, onSaved }: { item: Item; onSaved: () => void }) {
  const [decision, setDecision] = useState(""),
    [target, setTarget] = useState("");
  const [source, setSource] = useState(""),
    [observed, setObserved] = useState("");
  const [rationale, setRationale] = useState(""),
    [reviewer, setReviewer] = useState("");
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [today] = useState(() => new Date().toLocaleDateString("en-CA"));
  const uncertain = decision === "uncertain";
  const ready =
    decision &&
    rationale.trim().length >= 12 &&
    reviewer.trim().length >= 2 &&
    (uncertain || (source.trim().length >= 3 && observed)) &&
    (decision !== "same_person" || target);
  return (
    <details className="directory-case">
      <summary>
        <span>
          <strong>{item.incoming.name}</strong>
          <span className="directory-compared-name">
            {" "}
            /{" "}
            {item.current.people.map((p) => p.name).join("; ") ||
              "Library identity unavailable"}
          </span>
        </span>
        <span className="directory-case-state">{labels[item.state]}</span>
      </summary>
      <div className="directory-case-content">
        <p>
          {reasons[item.reason] || "Independent identity evidence is needed."}
        </p>
        {item.state === "stale" && (
          <p role="status">
            The evidence changed after the last decision. Review the current
            records again.
          </p>
        )}
        <div className="directory-comparison">
          <div>
            <h3>AppCost</h3>
            <strong>{item.incoming.name}</strong>
            <dl>
              <div>
                <dt>NIH username</dt>
                <dd>{item.incoming.username || "Unknown"}</dd>
              </div>
              <div>
                <dt>Observed</dt>
                <dd>{date(item.incoming.identityObservedAt)}</dd>
              </div>
              <div>
                <dt>NED observation</dt>
                <dd>{date(item.incoming.nedObservedAt)}</dd>
              </div>
              {Object.entries(item.incoming.facts)
                .filter(
                  ([key, f]) =>
                    ["status", "role", "title", "division"].includes(key) &&
                    f.state === "known",
                )
                .map(([key, f]) => (
                  <div key={key}>
                    <dt>
                      {key === "title"
                        ? "Role title"
                        : key[0].toUpperCase() + key.slice(1)}
                    </dt>
                    <dd>
                      {words(f.value)} · {date(f.observedAt)}
                    </dd>
                  </div>
                ))}
            </dl>
          </div>
          <div>
            <h3>Library</h3>
            {item.current.people.map((p) => (
              <PersonRecord key={p.id} person={p} />
            ))}
            {!item.current.people.length && (
              <p>The original library identity is no longer available.</p>
            )}
          </div>
        </div>
        <details className="directory-original">
          <summary>Original comparison</summary>
          {item.original.direct && (
            <PersonRecord person={item.original.direct} />
          )}
          {item.original.candidates
            .filter((p) => p.id !== item.original.direct?.id)
            .map((p) => (
              <PersonRecord key={p.id} person={p} />
            ))}
          <p className="muted">Source record {item.sourceId}</p>
        </details>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!ready || busy) return;
            setBusy(true);
            setError("");
            try {
              await api(
                `directory-review/${encodeURIComponent(item.id)}/decision`,
                {
                  fingerprint: item.fingerprint,
                  decision,
                  targetPersonId:
                    decision === "same_person" ? target || null : null,
                  evidenceSource: source,
                  evidenceDate: observed || null,
                  rationale,
                  reviewedBy: reviewer,
                },
              );
              onSaved();
            } catch (e) {
              setError((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          <fieldset disabled={busy}>
            <legend>Decision</legend>
            <p className="muted">
              Use independently checked identity evidence. Names alone are
              insufficient.
            </p>
            <div className="directory-decisions">
              {[
                ["same_person", "Same person"],
                ["different_people", "Different people / incorrect link"],
                ["uncertain", "Uncertain"],
              ].map(([value, label]) => (
                <label key={value}>
                  <input
                    type="radio"
                    name={`decision-${item.id}`}
                    value={value}
                    checked={decision === value}
                    onChange={() => setDecision(value)}
                  />
                  {label}
                </label>
              ))}
            </div>
            {decision === "same_person" && (
              <label>
                Matching library identity
                <select
                  value={target}
                  onChange={(e) => setTarget(e.target.value)}
                  required
                >
                  <option value="">Select an identity</option>
                  {item.current.people.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} · {p.username || "Username unknown"}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <div className="directory-evidence-fields">
              <label>
                Evidence source{uncertain ? " (if available)" : ""}
                <Input
                  value={source}
                  maxLength={1000}
                  required={!uncertain}
                  onChange={(e) => setSource(e.target.value)}
                  placeholder="NED profile, record reference or documented name history"
                />
              </label>
              <label>
                Evidence observed on{uncertain ? " (if known)" : ""}
                <Input
                  type="date"
                  value={observed}
                  max={today}
                  required={!uncertain}
                  onChange={(e) => setObserved(e.target.value)}
                />
              </label>
            </div>
            <div className="directory-field">
              <label htmlFor={`directory-reason-${item.id}`}>Reason</label>
              <textarea
                id={`directory-reason-${item.id}`}
                value={rationale}
                minLength={12}
                maxLength={3000}
                required
                rows={3}
                placeholder={
                  decision === "different_people"
                    ? "Explain the mismatch and include a correct NIH identity, if known."
                    : undefined
                }
                onChange={(e) => setRationale(e.target.value)}
              />
            </div>
            <label>
              Reviewer
              <Input
                value={reviewer}
                minLength={2}
                maxLength={150}
                required
                onChange={(e) => setReviewer(e.target.value)}
                autoComplete="name"
              />
            </label>
            <Button type="submit" disabled={!ready || busy}>
              {busy ? "Recording…" : "Record decision"}
            </Button>
          </fieldset>
        </form>
        {error && <p role="alert">{error}</p>}
        {!!item.history.length && (
          <details className="directory-history">
            <summary>
              Decision history ({item.history.length}
              {item.history.length === 50 ? "+" : ""})
            </summary>
            <ol>
              {item.history.map((h) => (
                <li key={h.id}>
                  <strong>{labels[h.decision]}</strong> · {h.reviewed_by} ·{" "}
                  {date(h.recorded_at)}
                  {!h.active && " · Earlier source batch"}
                  {h.targetName && <p>Selected identity: {h.targetName}</p>}
                  <p>{h.rationale}</p>
                  {h.evidence_source && (
                    <p>
                      {h.evidence_source} · observed {date(h.evidence_date)}
                    </p>
                  )}
                </li>
              ))}
            </ol>
          </details>
        )}
      </div>
    </details>
  );
}
export function DirectoryReviewQueue() {
  const [filter, setFilter] = useState("pending"),
    [offset, setOffset] = useState(0);
  const [revision, setRevision] = useState(0),
    [data, setData] = useState<Queue | null>(null);
  const [error, setError] = useState(""),
    [message, setMessage] = useState("");
  useEffect(() => {
    let active = true;
    api<Queue>(`directory-review?status=${filter}&offset=${offset}&limit=20`)
      .then((r) => {
        if (!active) return;
        if (offset && !r.items.length) {
          setOffset(Math.max(0, Math.ceil(r.total / 20) * 20 - 20));
          return;
        }
        setData(r);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [filter, offset, revision]);
  const reload = () => {
    setError("");
    setData(null);
    setRevision((v) => v + 1);
  };
  return (
    <section
      className="review-queue directory-review"
      aria-label="Directory identity conflicts"
    >
      <div className="directory-review-heading">
        <h2>
          Directory identities{" "}
          {data && <span className="view-count">{data.counts.cases}</span>}
        </h2>
        <Button size="sm" variant="outline" onClick={reload}>
          Reload directory cases
        </Button>
      </div>
      <p className="muted">
        Saved decisions await a separate identity update. Role, lab and
        employment changes remain separate.
      </p>
      <div className="identity-actions">
        <label>
          Directory outcome{" "}
          <select
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value);
              setOffset(0);
              setData(null);
              setError("");
            }}
          >
            <option value="pending">Needs review</option>
            <option value="decided">Decisions recorded</option>
            <option value="all">All cases</option>
          </select>
        </label>
        {data && (
          <span>
            {data.counts.same_person + data.counts.different_people} decisions ·{" "}
            {data.counts.uncertain} need evidence
            {data.counts.stale ? ` · ${data.counts.stale} changed` : ""}
          </span>
        )}
      </div>
      {message && <p role="status">{message}</p>}
      {error && <p role="alert">{error}</p>}
      {!data && !error && <p role="status">Loading directory cases…</p>}
      {data?.items.map((item) => (
        <ReviewCase
          key={item.id + item.fingerprint}
          item={item}
          onSaved={() => {
            setMessage("Decision recorded. Identity links remain held.");
            reload();
          }}
        />
      ))}
      {data && !data.items.length && (
        <p>
          {data.counts.cases
            ? "No cases in this view."
            : "No directory conflict batch has been staged."}
        </p>
      )}
      {data && data.total > 20 && (
        <div className="identity-actions">
          <Button
            variant="outline"
            disabled={!offset}
            onClick={() => {
              setOffset((v) => Math.max(0, v - 20));
              setData(null);
            }}
          >
            Previous directory cases
          </Button>
          <span>
            {offset + 1}–{Math.min(offset + 20, data.total)} of {data.total}
          </span>
          <Button
            variant="outline"
            disabled={offset + 20 >= data.total}
            onClick={() => {
              setOffset((v) => v + 20);
              setData(null);
            }}
          >
            Next directory cases
          </Button>
        </div>
      )}
    </section>
  );
}

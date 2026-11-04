import { useEffect, useState } from "react";
import { api } from "../api";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import "../identity-review.css";
type Candidate = {
  id: string;
  name: string;
  status: string;
  source_date: string | null;
  role?: string;
};
type Item = {
  workId: string;
  position: number;
  title: string;
  doi: string | null;
  pmid: string | null;
  year: number;
  author: { name: string; affiliations: string[]; orcid?: string };
  status: string;
  label: string;
  reason: string;
  sourceHash: string;
  fingerprint: string;
  updatedAt: string;
  candidates: Candidate[];
  evidence: {
    metadata?: { status: string; retry_at?: string; reason?: string };
    supplementalMetadata?: {
      provider: string;
      status: string;
      retry_at?: string;
      reason?: string;
    }[];
  };
};
type Queue = {
  total: number;
  triageSummary: {
    attention: number;
    evidence: number;
    roles: number;
    total: number;
  };
  offset: number;
  limit: number;
  items: Item[];
  summary: {
    source: { appearances: number };
    missingInventoryAppearances: number;
    statuses: { status: string; appearances: number }[];
  };
};
const labels: Record<string, string> = {
  needs_metadata: "Metadata evidence queued",
  source_incomplete: "Publication identifier missing",
  needs_directory_context: "Directory context missing",
  needs_directory_history: "Historical directory evidence needed",
  needs_affiliation_evidence: "Individual affiliation missing",
  needs_identity_review: "Identity evidence needs review",
  blocked_identifier: "Conflicting identifiers",
  blocked_duplicate: "Repeated author in source",
  blocked_review: "Prior review needs attention",
  verified_role_unknown: "Identity linked; cluster unassigned",
};
function Case({ item, onChanged }: { item: Item; onChanged: () => void }) {
  const [query, setQuery] = useState(""),
    [found, setFound] = useState<Candidate[]>([]);
  const [personId, setPersonId] = useState(
    item.candidates.find((p) => p.status !== "context_missing")?.id || "",
  );
  const [basis, setBasis] = useState(""),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState("");
  useEffect(() => {
    if (query.trim().length < 3) return;
    let active = true;
    const timer = setTimeout(
      () =>
        api<Candidate[]>(`people?q=${encodeURIComponent(query.trim())}`)
          .then((rows) => {
            if (active) setFound(rows);
          })
          .catch((e) => {
            if (active) setMessage(e.message);
          }),
      250,
    );
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [query]);
  const choices = query
    ? found
    : item.candidates.filter((p) => p.status !== "context_missing");
  const submit = async (decision: "verified" | "rejected" | "retry") => {
    setBusy(true);
    setMessage("");
    try {
      if (decision === "retry")
        await api(
          `identity-resolution/${encodeURIComponent(item.workId)}/${item.position}/retry`,
          { sourceHash: item.sourceHash, basis },
        );
      else
        await api(
          `works/${encodeURIComponent(item.workId)}/authors/${item.position}/identity`,
          {
            personId,
            decision,
            basis,
            fingerprint: item.fingerprint,
            sourceHash: item.sourceHash,
          },
        );
      onChanged();
    } catch (e) {
      setMessage((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <details className="identity-case">
      <summary>
        <strong>{item.author.name}</strong> · {item.label}
        <small className="block muted">
          {item.year || "Year unavailable"} · {item.title}
        </small>
      </summary>
      <p>
        {item.reason.replaceAll("_", " ")}. Source checked{" "}
        {item.updatedAt.slice(0, 10)}.
      </p>
      {item.author.affiliations?.map((a, i) => (
        <p className="muted" key={i}>
          {a}
        </p>
      ))}
      <p>
        {item.doi && (
          <a
            href={`https://doi.org/${encodeURIComponent(item.doi)}`}
            target="_blank"
            rel="noreferrer"
          >
            Publisher record
          </a>
        )}
        {item.doi && item.pmid ? " · " : ""}
        {item.pmid && (
          <a
            href={`https://pubmed.ncbi.nlm.nih.gov/${item.pmid}/`}
            target="_blank"
            rel="noreferrer"
          >
            PubMed record
          </a>
        )}
        {item.author.orcid && <> · ORCID {item.author.orcid}</>}
      </p>
      {item.evidence.metadata && (
        <p>
          Primary metadata:{" "}
          {item.evidence.metadata.status === "complete"
            ? "checked"
            : item.evidence.metadata.status.replaceAll("_", " ")}
          {item.evidence.metadata.retry_at
            ? `; next retry ${item.evidence.metadata.retry_at.slice(0, 10)}`
            : ""}
          {item.evidence.metadata.reason
            ? `; ${item.evidence.metadata.reason.replaceAll("_", " ")}`
            : ""}
          .
        </p>
      )}
      {!!item.evidence.supplementalMetadata?.length && (
        <p>
          {item.evidence.supplementalMetadata
            .map(
              (m) =>
                `${m.provider === "crossref" ? "Crossref" : "Europe PMC"}: ${m.status === "complete" ? "checked" : m.status.replaceAll("_", " ")}${m.status === "conflict" && m.reason ? ` (${m.reason.replaceAll("_", " ")})` : ""}${m.retry_at ? `; retry ${m.retry_at.slice(0, 10)}` : ""}`,
            )
            .join(" · ")}
        </p>
      )}
      {!!item.candidates.length && (
        <ul>
          {item.candidates.map((p) => (
            <li key={p.id}>
              {p.status.replaceAll("_", " ")} · {p.name} ·{" "}
              {p.role
                ? `${p.status === "current" ? "" : "Last known "}${p.role.replaceAll("_", " ")}`
                : "Role unavailable"}{" "}
              · observed {p.source_date?.slice(0, 10) || "date unavailable"}
            </li>
          ))}
        </ul>
      )}
      <p className="muted">
        Verify only with author-specific source evidence. A publication
        affiliation does not establish a current DIR role. Source changes
        require a fresh review.
      </p>
      <label>
        Find a directory person
        <Input
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setPersonId("");
            setFound([]);
          }}
          placeholder="Enter at least three letters of the name"
          disabled={busy}
        />
      </label>
      <label>
        Directory person{" "}
        <select
          aria-label="Directory person"
          value={personId}
          onChange={(e) => setPersonId(e.target.value)}
          disabled={busy}
        >
          <option value="">Select a person</option>
          {choices.map((p) => (
            <option key={p.id} value={p.id}>
              {p.status.replaceAll("_", " ")} · {p.name} · observed{" "}
              {p.source_date?.slice(0, 10) || "date unavailable"}
            </option>
          ))}
        </select>
      </label>
      {query.trim().length >= 3 && !choices.length && (
        <p className="muted">
          No matching imported person. More directory evidence may be needed.
        </p>
      )}
      {found.length === 300 && (
        <p className="muted">
          The first 300 matches are shown. Enter more of the name to narrow the
          list.
        </p>
      )}
      <label>
        Evidence and source link
        <Input
          value={basis}
          onChange={(e) => setBasis(e.target.value)}
          minLength={12}
          maxLength={1500}
          disabled={busy}
        />
      </label>
      <div className="identity-actions">
        <Button
          size="sm"
          disabled={
            busy || !personId || basis.trim().length < 12 || item.position < 0
          }
          onClick={() => submit("verified")}
        >
          Verify identity
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={
            busy || !personId || basis.trim().length < 12 || item.position < 0
          }
          onClick={() => submit("rejected")}
        >
          Reject match
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={
            busy || basis.trim().length < 12 || !(item.doi || item.pmid)
          }
          onClick={() => submit("retry")}
        >
          Request source check
        </Button>
      </div>
      {message && <p role="alert">{message}</p>}
    </details>
  );
}
const RECENT_FROM_YEAR = String(new Date().getFullYear() - 1);
export function IdentityReviewQueue({
  onReviewed,
}: {
  onReviewed: () => void;
}) {
  const [year, setYear] = useState(RECENT_FROM_YEAR),
    [triage, setTriage] = useState("attention"),
    [status, setStatus] = useState(""),
    [offset, setOffset] = useState(0),
    [revision, setRevision] = useState(0),
    [data, setData] = useState<Queue | null>(null),
    [error, setError] = useState("");
  const change = (update: () => void) => {
    setData(null);
    setError("");
    update();
  };
  useEffect(() => {
    let active = true;
    api<Queue>(
      `identity-resolution?fromYear=${year}&triage=${triage}&status=${status}&limit=20&offset=${offset}`,
    )
      .then((r) => {
        if (!r.triageSummary)
          throw Error(
            "Priority filtering is unavailable on this server. Reload the page.",
          );
        if (active) setData(r);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [year, triage, status, offset, revision]);
  return (
    <section
      className="review-queue identity-queue"
      aria-label="Author identity review"
    >
      <h2>Author identities</h2>
      <p>
        Identity decisions come first. Evidence work and missing role
        information remain recorded separately.
      </p>
      <div className="identity-actions">
        <label>
          Priority{" "}
          <select
            value={triage}
            onChange={(e) =>
              change(() => {
                setTriage(e.target.value);
                setStatus("");
                setOffset(0);
              })
            }
          >
            <option value="attention">
              Identity decisions
              {data ? ` (${data.triageSummary.attention})` : ""}
            </option>
            <option value="evidence">
              Evidence work{data ? ` (${data.triageSummary.evidence})` : ""}
            </option>
            <option value="roles">
              Role information{data ? ` (${data.triageSummary.roles})` : ""}
            </option>
            <option value="all">
              All records{data ? ` (${data.triageSummary.total})` : ""}
            </option>
          </select>
        </label>
        <label>
          Period{" "}
          <select
            value={year}
            onChange={(e) =>
              change(() => {
                setYear(e.target.value);
                setOffset(0);
              })
            }
          >
            <option value={RECENT_FROM_YEAR}>Recent papers</option>
            <option value="all">All years</option>
          </select>
        </label>
        {triage === "all" && (
          <label>
            Outcome{" "}
            <select
              value={status}
              onChange={(e) =>
                change(() => {
                  setStatus(e.target.value);
                  setOffset(0);
                })
              }
            >
              <option value="">All review outcomes</option>
              {Object.entries(labels).map(([value, label]) => (
                <option value={value} key={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      {!data && !error && <p role="status">Loading author cases…</p>}
      {data && (
        <>
          <p>
            {data.total.toLocaleString()} cases in this view ·{" "}
            {data.triageSummary.total.toLocaleString()} recorded review
            appearances · {data.summary.source.appearances.toLocaleString()}{" "}
            source appearances
            {data.summary.missingInventoryAppearances
              ? ` · ${data.summary.missingInventoryAppearances} awaiting inventory update`
              : ""}
            .
          </p>
          {data.items.map((item) => (
            <Case
              key={`${item.workId}:${item.position}:${item.sourceHash}`}
              item={item}
              onChanged={() => {
                change(() => setRevision((v) => v + 1));
                onReviewed();
              }}
            />
          ))}
          {!data.items.length && (
            <p>
              {triage === "attention"
                ? "No priority identity cases in this period. Other evidence remains available in Priority."
                : "No cases in this view."}
            </p>
          )}
          <div className="identity-actions">
            <Button
              variant="outline"
              disabled={!offset}
              onClick={() => change(() => setOffset(Math.max(0, offset - 20)))}
            >
              Previous cases
            </Button>
            <span>
              {data.total
                ? `${offset + 1}–${Math.min(offset + 20, data.total)}`
                : "0"}{" "}
              of {data.total.toLocaleString()}
            </span>
            <Button
              variant="outline"
              disabled={offset + 20 >= data.total}
              onClick={() => change(() => setOffset(offset + 20))}
            >
              Next cases
            </Button>
          </div>
        </>
      )}
    </section>
  );
}

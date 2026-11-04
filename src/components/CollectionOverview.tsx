import type { ReactNode } from "react";
import type { Status } from "../types";
import { download } from "../api";
import { Button } from "./ui/button";
const fmt = (n?: number) => Number(n || 0).toLocaleString();
const sourceName = (s: string) =>
  ({
    pubmed: "PubMed",
    europepmc: "Europe PMC",
    biorxiv: "bioRxiv",
    crossref: "Crossref",
    openalex: "OpenAlex",
  })[s] || s;
export function CollectionOverview({
  status,
  onError,
  actions,
}: {
  status: Status | null;
  onError: (message: string) => void;
  actions?: ReactNode;
}) {
  const tasks = status?.harvest?.tasks || [];
  const snapshot = status?.metadataDatabases;
  const aiState =
    status?.ai.enabled && status.ai.configured
      ? status.ai.semanticReady
        ? "Generation and semantic search enabled"
        : "Generation enabled; semantic index unavailable"
      : "Awaiting configuration";
  return (
    <>
      <section className="page-intro compact">
        <h1>Collection</h1>
        {actions}
      </section>
      <dl className="collection-metrics">
        <div>
          <dt>Canonical papers</dt>
          <dd>{fmt(status?.counts.papers)}</dd>
        </div>
        <div>
          <dt>Manifestations</dt>
          <dd>{fmt(status?.counts.versions)}</dd>
        </div>
        <div>
          <dt>Stored full texts</dt>
          <dd>{fmt(status?.counts.local)}</dd>
        </div>
        <div>
          <dt>Directory people</dt>
          <dd>{fmt(status?.counts.people)}</dd>
        </div>
      </dl>
      <p className="collection-boundary">
        Author-affiliation corpus—not an approved institutional bibliography.
      </p>
      <div className="collection-details">
        <details className="collection-panel">
          <summary>Collection and directory evidence</summary>
          {status?.access?.canCurate && (
            <Button
              variant="outline"
              onClick={() =>
                download("funding-only", "nichd-funding-only.json").catch((e) =>
                  onError(e.message),
                )
              }
            >
              Funding observations
            </Button>
          )}
          <dl>
            <div>
              <dt>Curator-included papers</dt>
              <dd>{fmt(status?.counts.included)}</dd>
            </div>
            <div>
              <dt>Retained excluded records</dt>
              <dd>{fmt(status?.counts.excluded)}</dd>
            </div>
            <div>
              <dt>Corroborated directory identities</dt>
              <dd>{fmt(status?.counts.verifiedAuthors)}</dd>
            </div>
            <div>
              <dt>Unresolved authorships</dt>
              <dd>{fmt(status?.counts.unresolvedAuthorships)}</dd>
            </div>
            <div>
              <dt>Directory snapshot</dt>
              <dd>{status?.directory?.asOf || "Not imported"}</dd>
            </div>
          </dl>
          <p>
            Affiliation, verified identity and publication-time role are
            separate evidence. Only explicitly inactive DIR people are
            classified as alumni; no departure dates are inferred.
          </p>
        </details>
        <details className="collection-panel coverage-section">
          <summary>
            Historical collection coverage{" "}
            <span className="muted">
              {tasks.filter((t) => t.status === "complete").length} /{" "}
              {tasks.length} windows
            </span>
          </summary>
          <p>{status?.harvest?.scope}</p>
          <p>
            A completed window means its query results were exhausted, not that
            every NICHD paper was identified. Source observations include
            versions and are not unique-paper counts.
          </p>
          <div className="coverage-scroll">
            <table className="coverage-table">
              <thead>
                <tr>
                  <th>Source</th>
                  <th>Date window</th>
                  <th>Status</th>
                  <th>Scanned / reported</th>
                  <th>Retained</th>
                </tr>
              </thead>
              <tbody>
                {tasks.map((t) => (
                  <tr key={`${t.source}:${t.year}`}>
                    <td>{sourceName(t.source)}</td>
                    <td>{t.year === 1900 ? "Before 1962" : t.year}</td>
                    <td>
                      {t.status === "complete" ? "Searched to end" : t.status}
                      {t.error ? (
                        <small className="block muted">{t.error}</small>
                      ) : null}
                    </td>
                    <td>
                      {fmt(t.scanned)} /{" "}
                      {t.expected === null ? "unknown" : fmt(t.expected)}
                    </td>
                    <td>{fmt(t.retained)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
        <details className="collection-panel">
          <summary>
            Refresh and sources{" "}
            <span className="muted">
              {status?.dailyRefresh?.status || "Not run"}
            </span>
          </summary>
          <p>
            {status?.dailySchedule?.enabled
              ? "Metadata refresh: 6 a.m. America/New_York."
              : "Metadata schedule unavailable."}
          </p>
          {status?.dailyLastSuccess && (
            <p>
              Last successful service day: {status.dailyLastSuccess.day} ·{" "}
              {status.dailyLastSuccess.finished_at}.
            </p>
          )}
          {status?.sources.map((s) => (
            <div className="source-row" key={s.source}>
              <strong>{sourceName(s.source)}</strong>
              <span>{s.lastRun} UTC</span>
            </div>
          ))}
          <p>
            {status?.archivePolicy?.paused
              ? "Full-text downloads remain paused."
              : "Full text requires repository availability and a permitted license."}
          </p>
          {status?.dailyRefresh?.failures?.length ? (
            <p role="alert">
              {status.dailyRefresh.failures
                .map((f) => `${sourceName(f.source)}: ${f.error}`)
                .join(" · ")}
            </p>
          ) : null}
        </details>
        <details className="collection-panel">
          <summary>
            AI and semantic index <span className="muted">{aiState}</span>
          </summary>
          <dl>
            <div>
              <dt>Generation model</dt>
              <dd>{status?.ai.model || "Not selected"}</dd>
            </div>
            <div>
              <dt>Abstracts indexed</dt>
              <dd>
                {fmt(status?.ai.semanticIndex.indexed)} /{" "}
                {fmt(status?.ai.semanticIndex.eligible)}
              </dd>
            </div>
            <div>
              <dt>Embedding model</dt>
              <dd>{status?.ai.embeddingModel}</dd>
            </div>
            <div>
              <dt>Monthly tokens used / reserved</dt>
              <dd>{fmt(status?.ai.usedTokens)}</dd>
            </div>
            <div>
              <dt>Abstract-index tokens</dt>
              <dd>{fmt(status?.ai.abstractEmbeddingTokens)}</dd>
            </div>
            <div>
              <dt>Estimated cumulative spend / pilot cap</dt>
              <dd>
                $
                {status?.ai.budget.estimatedSpentAndReservedUSD.toFixed(2) ||
                  "0.00"}{" "}
                / ${status?.ai.budget.limitUSD.toFixed(2) || "25.00"}
              </dd>
            </div>
          </dl>
          <p>
            Costs include reservations and are application estimates, not
            provider invoices. Collection answers use keyword retrieval;
            semantic search uses title-and-abstract vectors. Neither constitutes
            complete-paper review.
          </p>
        </details>
        <details className="collection-panel">
          <summary>
            Analysis snapshots{" "}
            <span className="muted">
              {snapshot?.createdAt.slice(0, 10) || "Not prepared"}
            </span>
          </summary>
          {snapshot ? (
            <>
              <p>
                {snapshot.createdAt} ·{" "}
                {fmt(snapshot.counts.papers.canonical_papers)} canonical papers
                · {fmt(snapshot.counts.authors.authorships)} authorships.
              </p>
              <p>
                Paper and author files share one snapshot ID. They retain
                source/version/role evidence but do not update automatically.
                Unresolved authorships are not verified unique people.
              </p>
              {status?.access?.canCurate ? (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    download(
                      "analysis-files/manifest.json",
                      "nichd-metadata-manifest.json",
                    ).catch((e) => onError(e.message))
                  }
                >
                  Download snapshot manifest
                </Button>
              ) : (
                <p className="muted">Bulk downloads require curator access.</p>
              )}
            </>
          ) : (
            <p>
              No analysis snapshot is available. The live collection remains
              readable.
            </p>
          )}
        </details>
      </div>
    </>
  );
}

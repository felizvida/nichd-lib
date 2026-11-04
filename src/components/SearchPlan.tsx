import { useRef } from "react";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import type { ResearchSearchResult, SearchEdits } from "../types";

export function SearchPlan({
  result,
  busy,
  onEdit,
  onResearch,
  onRefine,
}: {
  result: ResearchSearchResult;
  busy: boolean;
  onEdit: (
    edits: SearchEdits,
    clearYear?: boolean,
    clearAccess?: boolean,
  ) => void;
  onResearch: () => void;
  onRefine: () => void;
}) {
  const { plan } = result;
  const groupLabel = (key: string) =>
    plan.authorGroupOptions?.find((option) => option.key === key)?.label || key;
  const details = useRef<HTMLDetailsElement>(null);
  const summary = [
    plan.contextQuery && `Following: ${plan.contextQuery}`,
    plan.authors.length &&
      `${plan.authors.length === 1 ? "Author" : plan.authorMode === "any" ? "Any of" : "Together"}: ${plan.authors.map((a) => a.name).join(" · ")}`,
    plan.excludedAuthors?.length &&
      `Without: ${plan.excludedAuthors.map((a) => a.name).join(" · ")}`,
    plan.authorGroups?.length &&
      `Verified authors (${plan.authorGroupMode === "any" ? "any group" : "every group"}): ${plan.authorGroups.map(groupLabel).join(" · ")}`,
    plan.excludedAuthorGroups?.length &&
      `Without verified: ${plan.excludedAuthorGroups.map(groupLabel).join(" · ")}`,
    plan.authorDirectoryStatus &&
      `Author status: ${plan.authorDirectoryStatus === "current" ? "current" : "inactive / historical"}`,
    (plan.yearFrom !== null || plan.yearTo !== null) &&
      `Published: ${plan.yearFrom ?? "earliest"}–${plan.yearTo ?? "present"}`,
    ...plan.identifiers.map((i) => `${i.kind.toUpperCase()}: ${i.value}`),
    plan.topic && `Topic: ${plan.topic}`,
    result.mode === "literal" && `Exact words: ${plan.query}`,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <section
      className="research-search-context"
      aria-label="Search interpretation"
      aria-busy={busy}
    >
      <p role="status">
        {summary || (result.mode === "metadata" ? "All papers" : plan.query)}
      </p>
      {result.status === "unavailable" && (
        <p role="alert">
          {result.message}{" "}
          {result.reason === "metadata_updating" ? (
            <button
              className="text-link"
              disabled={busy}
              onClick={() => onEdit({})}
            >
              Retry search
            </button>
          ) : (
            <button
              className="text-link"
              disabled={busy}
              onClick={() => {
                if (!details.current) return;
                details.current.open = true;
                details.current
                  .querySelector<HTMLInputElement>('input[name="topic"]')
                  ?.focus();
              }}
            >
              Edit topic
            </button>
          )}
        </p>
      )}
      {plan.clarification && (
        <div className="search-clarification">
          <p role="status">{plan.clarification.message}</p>
          <div className="search-name-choices">
            {plan.clarification.options?.map((o) => (
              <Button
                key={o.label}
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => onEdit(o.edits)}
              >
                {o.label}
              </Button>
            ))}
            {plan.clarification.choices.map((name) => (
              <Button
                key={name}
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => onEdit({ authors: [name] })}
              >
                {name}
              </Button>
            ))}
          </div>
          {!!plan.clarification.more && (
            <p className="muted">
              More names match. Enter a full name to narrow the choice.
            </p>
          )}
        </div>
      )}
      {plan.warnings
        .filter(
          (w) =>
            w.startsWith("Scientific conditions") ||
            w.startsWith("Author-group"),
        )
        .map((w) => (
          <p key={w}>{w}</p>
        ))}
      {result.status === "ready" && !result.total && (
        <div className="search-empty-options">
          <p>No papers matched this scope.</p>
          {result.mode === "literal" && (
            <>
              <p>
                Exact words searches for this wording literally. Use Natural
                language for a question or concept.
              </p>
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={onResearch}
              >
                Search by meaning
              </Button>
            </>
          )}
          {!!result.diagnostics?.length && (
            <>
              <p className="muted">
                Papers within these alternative metadata scopes; topic relevance
                is not assessed in these counts.
              </p>
              <div className="search-name-choices">
                {result.diagnostics.map((d) => (
                  <Button
                    key={d.label}
                    variant="outline"
                    size="sm"
                    disabled={busy || !d.count}
                    onClick={() =>
                      onEdit(d.edits || {}, d.clearYear, d.clearAccess)
                    }
                  >
                    {d.label} ({d.count})
                  </Button>
                ))}
              </div>
            </>
          )}
        </div>
      )}
      <details className="search-details" ref={details}>
        <summary>Search details</summary>
        {result.mode !== "literal" && (
          <form
            key={JSON.stringify([
              plan.topic,
              plan.yearFrom,
              plan.yearTo,
              plan.authorGroups,
              plan.excludedAuthorGroups,
              plan.authorDirectoryStatus,
            ])}
            className="search-plan-controls"
            onSubmit={(e) => {
              e.preventDefault();
              const values = new FormData(e.currentTarget),
                from = values.get("from"),
                to = values.get("to");
              onEdit({
                topic: String(values.get("topic") || ""),
                yearFrom: from ? Number(from) : null,
                yearTo: to ? Number(to) : null,
                authorGroups: values.getAll("authorGroups").map(String),
                excludedAuthorGroups: values
                  .getAll("excludedAuthorGroups")
                  .map(String),
                authorDirectoryStatus: String(
                  values.get("authorDirectoryStatus") || "",
                ) as "" | "current" | "alumni",
              });
            }}
          >
            {!!plan.authorGroupOptions?.length && (
              <>
                <label>
                  Author directory status
                  <select
                    name="authorDirectoryStatus"
                    defaultValue={plan.authorDirectoryStatus || ""}
                    disabled={busy}
                  >
                    <option value="">Any recorded status</option>
                    <option value="current">Current</option>
                    <option value="alumni">Inactive / historical</option>
                  </select>
                </label>
                <label>
                  Verified author groups
                  <select
                    name="authorGroups"
                    aria-label="Verified author groups"
                    multiple
                    defaultValue={plan.authorGroups || []}
                    disabled={busy}
                  >
                    {plan.authorGroupOptions.map((option) => (
                      <option key={option.key} value={option.key}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Excluded author groups
                  <select
                    name="excludedAuthorGroups"
                    aria-label="Excluded author groups"
                    multiple
                    defaultValue={plan.excludedAuthorGroups || []}
                    disabled={busy}
                  >
                    {plan.authorGroupOptions.map((option) => (
                      <option key={option.key} value={option.key}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </label>
                {(plan.authorGroups?.length || 0) > 1 && (
                  <label>
                    Group relationship
                    <select
                      aria-label="Author group relationship"
                      value={plan.authorGroupMode || "all"}
                      disabled={busy}
                      onChange={(event) =>
                        onEdit({
                          authorGroupMode: event.target.value as "all" | "any",
                        })
                      }
                    >
                      <option value="all">Every group on the paper</option>
                      <option value="any">Any of these groups</option>
                    </select>
                  </label>
                )}
              </>
            )}
            {plan.authors.length > 1 && (
              <label>
                Authors
                <select
                  aria-label="Author relationship"
                  value={plan.authorMode || "all"}
                  disabled={busy}
                  onChange={(e) =>
                    onEdit({ authorMode: e.target.value as "all" | "any" })
                  }
                >
                  <option value="all">Together on one version</option>
                  <option value="any">Any of these authors</option>
                </select>
              </label>
            )}
            {plan.authors.length > 1 && plan.authorMode === "any" && (
              <label className="search-joint-choice">
                <input
                  type="checkbox"
                  checked={!!plan.preferJoint}
                  disabled={busy}
                  onChange={(e) => onEdit({ preferJoint: e.target.checked })}
                />
                Show joint papers first
              </label>
            )}
            <label className="search-topic-control">
              Topic
              <Input name="topic" defaultValue={plan.topic} maxLength={1500} />
            </label>
            <label>
              Published from
              <Input
                name="from"
                type="number"
                min={1800}
                max={2099}
                defaultValue={plan.yearFrom ?? ""}
              />
            </label>
            <label>
              Through
              <Input
                name="to"
                type="number"
                min={1800}
                max={2099}
                defaultValue={plan.yearTo ?? ""}
              />
            </label>
            <Button type="submit" variant="outline" size="sm" disabled={busy}>
              Apply
            </Button>
          </form>
        )}
        {plan.warnings
          .filter(
            (w) =>
              !w.startsWith("Scientific conditions") &&
              !w.startsWith("Author-group"),
          )
          .map((w) => (
            <p className="muted" key={w}>
              {w}
            </p>
          ))}
        {result.mode === "hybrid" && (
          <p className="muted">
            {result.candidateCount} papers in scope · {result.indexedCount}{" "}
            indexed · {result.unindexedCount} without a compatible abstract
            index.{result.capped ? " Showing the top 100 ranked papers." : ""}
          </p>
        )}
        <p className="muted">
          Interpretation: {plan.interpretation || "rules"}.
        </p>
        {result.receipt && (
          <details>
            <summary>Search record</summary>
            <p>
              {new Date(result.receipt.executedAt).toLocaleString()} ·{" "}
              {result.receipt.version}
            </p>
            <p className="muted">
              {result.receipt.pagePaperIds.length} papers on this page. This
              record describes the search at this time; rerunning can return
              changed results.
            </p>
            <pre className="search-receipt">
              {JSON.stringify(result.receipt, null, 2)}
            </pre>
          </details>
        )}
        {result.status === "ready" && (
          <Button variant="ghost" size="sm" disabled={busy} onClick={onRefine}>
            Refine this search
          </Button>
        )}
      </details>
    </section>
  );
}

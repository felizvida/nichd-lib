import type { AIResult } from "../types";

const categoryNames: Record<string, string> = {
  population: "Population",
  methods: "Methods",
  controls: "Controls",
  outcomes: "Measured outcomes",
  findings: "Findings",
  limitations: "Limitations",
};

function Evidence({
  ids,
  result,
  onOpen,
}: {
  ids: string[];
  result: AIResult;
  onOpen: (id: string) => void;
}) {
  return (
    <details className="statement-evidence">
      <summary>
        Evidence <span>{ids.length}</span>
      </summary>
      {ids.map((id) => {
        const c = result.citations.find((c) => c.id === id);
        return c ? (
          <div className="source-excerpt" key={id}>
            <button onClick={() => onOpen(c.workId)}>
              {c.title || "Open paper"}
            </button>
            <small>
              {c.source === "fulltext"
                ? "Stored full-text excerpt"
                : "Abstract excerpt"}
            </small>
            <blockquote>{c.quote}</blockquote>
          </div>
        ) : null;
      })}
    </details>
  );
}

export function ResearchAnswer({
  result,
  onOpen,
}: {
  result: AIResult;
  onOpen: (id: string) => void;
}) {
  const comparison =
    result.task === "compare" && (result.papers?.length || 0) > 1;
  const paperFor = (statement: NonNullable<AIResult["statements"]>[number]) => {
    const ids = new Set(
      statement.span_ids.map(
        (id) => result.citations.find((c) => c.id === id)?.workId,
      ),
    );
    return ids.size === 1 ? [...ids][0] : undefined;
  };
  const cell = (paperId: string, category: string) => {
    const statements =
      result.statements?.filter(
        (s) => s.category === category && paperFor(s) === paperId,
      ) || [];
    return statements.length ? (
      statements.map((s) => (
        <div key={s.id}>
          <p>{s.text}</p>
          <Evidence ids={s.span_ids} result={result} onOpen={onOpen} />
        </div>
      ))
    ) : (
      <span className="muted">Not established from selected excerpts.</span>
    );
  };
  const narrative = comparison
    ? result.statements?.filter((s) => s.category === "answer" || !paperFor(s))
    : result.statements;
  return (
    <section className="research-answer" aria-label="Research answer">
      <p className="research-boundary">
        AI generated · Selected {result.sourceScope || "source excerpts"}
      </p>
      {result.insufficient_evidence && (
        <p className="research-gap">
          The supplied evidence does not fully answer this question.
        </p>
      )}
      {comparison && (
        <section
          className="research-comparison"
          aria-label="Evidence comparison"
        >
          <p className="muted">
            Fields reflect selected source excerpts. Empty fields do not
            establish that a paper omitted the information.
          </p>
          <div
            className="comparison-table-wrap"
            tabIndex={0}
            aria-label="Comparison table, scroll horizontally if needed"
          >
            <table>
              <thead>
                <tr>
                  <th scope="col">Field</th>
                  {result.papers?.map((p) => (
                    <th scope="col" key={p.id}>
                      <button onClick={() => onOpen(p.id)}>{p.title}</button>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {Object.entries(categoryNames).map(([key, label]) => (
                  <tr key={key}>
                    <th scope="row">{label}</th>
                    {result.papers?.map((p) => (
                      <td key={p.id}>{cell(p.id, key)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="comparison-mobile">
            {result.papers?.map((p) => (
              <details key={p.id} open>
                <summary>{p.title}</summary>
                <dl>
                  {Object.entries(categoryNames).map(([key, label]) => (
                    <div key={key}>
                      <dt>{label}</dt>
                      <dd>{cell(p.id, key)}</dd>
                    </div>
                  ))}
                </dl>
              </details>
            ))}
          </div>
        </section>
      )}
      <div className="research-statements">
        {narrative?.map((statement, index) => (
          <article key={statement.id} className="research-statement">
            {statement.category !== "answer" &&
              statement.category !== narrative?.[index - 1]?.category && (
                <h3>
                  {categoryNames[statement.category] || statement.category}
                </h3>
              )}
            <p>{statement.text}</p>
            <details className="statement-evidence">
              <summary>
                Evidence <span>{statement.span_ids.length}</span>
              </summary>
              {statement.span_ids.map((id) => {
                const citation = result.citations.find((c) => c.id === id);
                if (!citation) return null;
                return (
                  <div className="source-excerpt" key={id}>
                    <button onClick={() => onOpen(citation.workId)}>
                      {citation.title || "Open paper"}
                    </button>
                    <small>
                      {citation.source === "fulltext"
                        ? "Stored full-text excerpt"
                        : "Abstract excerpt"}
                    </small>
                    <blockquote>{citation.quote}</blockquote>
                  </div>
                );
              })}
            </details>
          </article>
        ))}
      </div>
      {!!result.limitations?.length && (
        <aside className="research-gaps" aria-label="Evidence gaps">
          <h3>What remains unanswered</h3>
          <ul>
            {result.limitations.map((gap, i) => (
              <li key={i}>{gap}</li>
            ))}
          </ul>
        </aside>
      )}
      {!!result.papers?.length && (
        <details className="research-sources">
          <summary>
            Sources and coverage <span>{result.papers.length}</span>
          </summary>
          <ul>
            {result.papers.map((paper) => (
              <li key={paper.id}>
                <button onClick={() => onOpen(paper.id)}>{paper.title}</button>
                <small>
                  {paper.year || "Year unavailable"}
                  {paper.type === "preprint" ? " · Preprint" : ""}
                  {!paper.evidenceAvailable
                    ? " · No usable excerpt"
                    : paper.cited === false
                      ? " · Not cited in the answer"
                      : ""}
                </small>
              </li>
            ))}
          </ul>
          {result.retrieval?.candidateCount !== undefined && (
            <p>
              {result.retrieval.selected} papers selected from{" "}
              {result.retrieval.candidateCount} metadata matches.
              {result.retrieval.capped
                ? " Topic ranking is limited to the top 100."
                : ""}
              {result.retrieval.unindexedCount
                ? ` ${result.retrieval.unindexedCount} lack a compatible abstract index.`
                : ""}
            </p>
          )}
          {result.coverage?.papers.map((paper) => (
            <p key={paper.workId}>
              {result.papers?.find((p) => p.id === paper.workId)?.title}:{" "}
              {paper.selectedPassages} of {paper.availablePassages} stored
              passages;{" "}
              {Math.round(
                (100 * paper.selectedCharacters) /
                  Math.max(1, paper.availableCharacters),
              )}
              % of stored text.
              {paper.omittedSections.length
                ? ` Not selected: ${paper.omittedSections.join(", ")}.`
                : ""}
            </p>
          ))}
        </details>
      )}
      <p className="research-footnote">
        {result.cached ? "Saved answer · " : ""}Excerpts verified; not a
        complete review.
      </p>
    </section>
  );
}

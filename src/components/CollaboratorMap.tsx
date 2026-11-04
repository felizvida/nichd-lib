import {
  useEffect,
  useRef,
  useState,
  useCallback,
  type CSSProperties,
} from "react";
import {
  mountCollaboratorMap,
  type MapSnapshot,
  type CollaboratorSelection,
} from "../lib/collaborator-map";
import { readApi } from "../api";
import type { Paper } from "../types";
import "./CollaboratorMap.css";

type AffiliationEvidence = {
  author: string;
  affiliation: string;
  method: string;
  organization: { id: string; label: string } | null;
  referenceVersion: string;
};
function PaperEvidence({ paperId, node }: { paperId: string; node: string }) {
  const [open, setOpen] = useState(false),
    [result, setResult] = useState<{
      items?: AffiliationEvidence[];
      error?: string;
    }>({});
  useEffect(() => {
    if (!open || result.items) return;
    const controller = new AbortController();
    let active = true;
    const load = async () => {
      try {
        const response = await readApi(
          `collaborators/papers/${encodeURIComponent(paperId)}/evidence?node=${encodeURIComponent(node)}`,
          controller.signal,
        );
        if (response.status === 202) {
          if (active)
            setResult({ error: "Evidence is being updated. Reopen to retry." });
          return;
        }
        const data = await response.json();
        if (active) setResult({ items: data.items });
      } catch (error) {
        if (active) setResult({ error: (error as Error).message });
      }
    };
    void load();
    return () => {
      active = false;
      controller.abort();
    };
  }, [open, paperId, node, result.items]);
  return (
    <details
      className="ca-paper-evidence"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>Affiliation evidence</summary>
      {open &&
        (result.error ? (
          <p role="alert">{result.error}</p>
        ) : !result.items ? (
          <p>Loading evidence…</p>
        ) : (
          <ul>
            {result.items.map((item, i) => (
              <li key={i}>
                <strong>{item.author}</strong>
                <p>{item.affiliation}</p>
                <small>
                  {item.method}
                  {item.organization && (
                    <>
                      {" "}
                      ·{" "}
                      <a
                        href={item.organization.id}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {item.organization.label}
                      </a>
                    </>
                  )}{" "}
                  · ROR {item.referenceVersion}
                </small>
              </li>
            ))}
          </ul>
        ))}
    </details>
  );
}

export default function CollaboratorMap({
  onOpen,
}: {
  onOpen: (id: string) => void;
}) {
  const rootRef = useRef<HTMLElement>(null);
  const clearRef = useRef<() => void>(() => {}),
    selectionRef = useRef<string | undefined>(undefined);
  const [snapshot, setSnapshot] = useState<MapSnapshot | null>(null),
    [mapError, setMapError] = useState("");
  const [selection, setSelection] = useState<CollaboratorSelection | null>(
      null,
    ),
    [offset, setOffset] = useState(0);
  const select = useCallback((value: CollaboratorSelection | null) => {
    selectionRef.current = value?.id;
    setSelection(value);
    setOffset(0);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    let tag: string | undefined,
      timer: ReturnType<typeof setTimeout>,
      active = true;
    const poll = () => {
      if (!active) return;
      if (document.visibilityState === "visible") void load();
      else timer = setTimeout(poll, 30000);
    };
    const load = async () => {
      let delay = 30000;
      try {
        const response = await readApi(
          "collaborators/map",
          controller.signal,
          tag,
        );
        if (!active) return;
        if (response.status === 202) {
          delay = 1000;
        } else if (response.status !== 304) {
          tag = response.headers.get("etag") || undefined;
          setSnapshot(await response.json());
          setMapError("");
        } else setMapError("");
      } catch (error) {
        if (active) setMapError((error as Error).message);
      } finally {
        if (active) timer = setTimeout(poll, delay);
      }
    };
    void load();
    return () => {
      active = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, []);
  useEffect(() => {
    if (!rootRef.current || !snapshot) return;
    rootRef.current.setAttribute("aria-busy", "true");
    const map = mountCollaboratorMap(
      rootRef.current,
      snapshot,
      select,
      selectionRef.current,
    );
    clearRef.current = map.clearSelection;
    return map.dispose;
  }, [snapshot, select]);
  const key = selection
    ? JSON.stringify([
        selection.id,
        selection.from,
        selection.through,
        offset,
        snapshot?.revision,
      ])
    : "";
  const [papers, setPapers] = useState<{
    key: string;
    items?: Paper[];
    total?: number;
    error?: string;
  }>({ key: "" });
  useEffect(() => {
    if (!selection) return;
    const controller = new AbortController();
    let active = true,
      timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const query = new URLSearchParams({
          node: selection.id,
          from: String(selection.from),
          through: String(selection.through),
          offset: String(offset),
        });
        const response = await readApi(
          "collaborators/papers?" + query,
          controller.signal,
        );
        if (!active) return;
        if (response.status === 202) {
          timer = setTimeout(() => void load(), 1000);
          return;
        }
        const result = await response.json();
        if (active)
          setPapers({ key, items: result.items, total: result.total });
      } catch (error) {
        if (active) setPapers({ key, error: (error as Error).message });
      }
    };
    // Coalesce slider movement before querying; node switches still cancel old responses.
    timer = setTimeout(() => void load(), 120);
    return () => {
      active = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, [selection, offset, key]);
  const current = papers.key === key ? papers : null;
  return (
    <section
      ref={rootRef}
      id="collab-atlas"
      aria-busy="true"
      className="collab-atlas"
      aria-label="NICHD external collaborator map"
    >
      <div className="ca-heading">
        <div className="ca-total">
          <b id="ca-destination-total">—</b>
          <span>destinations with visible arches</span>
        </div>
      </div>
      {mapError && (
        <p className="ca-error" role="alert">
          {mapError}
        </p>
      )}
      <div className="ca-controls" aria-label="Map controls">
        <div className="ca-control">
          <label className="ca-label" htmlFor="ca-threshold">
            <span>Show an arch from</span>
            <output id="ca-threshold-out">100 papers</output>
          </label>
          <input
            id="ca-threshold"
            type="range"
            min="1"
            max="281"
            defaultValue="100"
            step="1"
            aria-label="Minimum shared papers required to show an arch"
          />
        </div>
        <div className="ca-control">
          <div className="ca-label">
            <span>Publication window</span>
            <output id="ca-years-out">1966 — 2026</output>
          </div>
          <div
            className="ca-years"
            id="ca-year-range"
            role="group"
            aria-label="Publication year range"
          >
            <span className="ca-range-track" aria-hidden="true"></span>
            <span className="ca-range-selected" aria-hidden="true"></span>
            <input
              id="ca-from"
              type="range"
              min="1966"
              max="2026"
              defaultValue="1966"
              step="1"
              aria-label="Start year"
            />
            <input
              id="ca-through"
              type="range"
              min="1966"
              max="2026"
              defaultValue="2026"
              step="1"
              aria-label="End year"
            />
          </div>
        </div>
        <button className="ca-reset" id="ca-reset" type="button">
          Reset view
        </button>
      </div>
      <div className="ca-summary">
        <span id="ca-summary-left" aria-live="polite">
          Preparing map…
        </span>
        <span id="ca-summary-right"></span>
      </div>
      <div className="ca-frame-scroll">
        <div className="ca-frame">
          <svg
            className="ca-geography"
            viewBox="0 0 1480 760"
            aria-hidden="true"
          >
            <g id="ca-us-geo"></g>
            <g
              className="ca-direction-labels"
              fill="var(--ca-muted)"
              fontSize="9"
              fontWeight="700"
              letterSpacing="1.2"
            >
              <text x="740" y="34" textAnchor="middle">
                N
              </text>
              <text x="1455" y="390" textAnchor="end">
                E
              </text>
              <text x="740" y="744" textAnchor="middle">
                S
              </text>
              <text x="25" y="390">
                W
              </text>
            </g>
          </svg>
          <canvas className="ca-flow" aria-hidden="true"></canvas>
          <svg
            className="ca-marks"
            viewBox="0 0 1480 760"
            role="img"
            aria-label="Interactive U.S. map with foreign-country aggregates placed around it by compass direction. Hover or focus a point for paper counts; drag to pan or use the wheel to zoom."
          >
            <desc>
              Blue-green arches connect NICHD to an external institution or
              country. Coral arches connect two collaborator destinations. Use
              the sliders to filter by shared-paper count and years.
            </desc>
            <rect
              id="ca-map-hit"
              className="ca-zoom-hit"
              x="0"
              y="35"
              width="1480"
              height="690"
            ></rect>
            <g id="ca-map-marks"></g>
          </svg>
        </div>
      </div>
      <div className="ca-legend" aria-label="Map legend">
        <span className="ca-legend-item">
          <i
            className="ca-dot"
            style={{ "--dot": "var(--ca-nichd)" } as CSSProperties}
          ></i>
          NICHD
        </span>
        <span className="ca-legend-item">
          <i
            className="ca-dot"
            style={{ "--dot": "var(--ca-university)" } as CSSProperties}
          ></i>
          Universities
        </span>
        <span className="ca-legend-item">
          <i
            className="ca-dot"
            style={{ "--dot": "var(--ca-hospital)" } as CSSProperties}
          ></i>
          Hospitals
        </span>
        <span className="ca-legend-item">
          <i
            className="ca-dot"
            style={{ "--dot": "var(--ca-institute)" } as CSSProperties}
          ></i>
          Institutes &amp; other organizations
        </span>
        <span className="ca-legend-item">
          <i
            className="ca-dot"
            style={{ "--dot": "var(--ca-country)" } as CSSProperties}
          ></i>
          Foreign country
        </span>
        <span className="ca-legend-item">
          <i
            className="ca-line-swatch"
            style={{ "--swatch": "var(--ca-nichd)" } as CSSProperties}
          ></i>
          NICHD connection
        </span>
        <span className="ca-legend-item">
          <i
            className="ca-line-swatch"
            style={{ "--swatch": "var(--ca-peer)" } as CSSProperties}
          ></i>
          Shared collaborator papers
        </span>
      </div>
      <div className="ca-foot">
        <span id="ca-coverage"></span>
      </div>
      {selection && (
        <section
          className="ca-papers"
          aria-label="Papers for selected destination"
          aria-busy={!current}
        >
          <div className="ca-paper-heading">
            <h3>{selection.label}</h3>
            <button
              type="button"
              className="ca-reset"
              onClick={() => clearRef.current()}
            >
              Clear selection
            </button>
          </div>
          <p className="ca-paper-summary" aria-live="polite">
            {selection.from}–{selection.through}
            {current?.error
              ? " · Papers unavailable"
              : current?.total !== undefined
                ? ` · ${current.total.toLocaleString()} papers`
                : " · Loading papers…"}
          </p>
          {current?.error ? (
            <p role="alert">{current.error}</p>
          ) : current?.items?.length === 0 ? (
            <p>No current papers in this publication window.</p>
          ) : (
            <ol className="ca-paper-list" start={offset + 1}>
              {current?.items?.map((paper) => (
                <li key={paper.id}>
                  <button
                    type="button"
                    className="ca-paper-title"
                    onClick={() => onOpen(paper.id)}
                  >
                    {paper.title}
                  </button>
                  <p>
                    {[paper.journal, paper.published || paper.year]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                  <PaperEvidence
                    key={selection.id + snapshot?.revision}
                    paperId={paper.id}
                    node={selection.id}
                  />
                </li>
              ))}
            </ol>
          )}
          {current?.total !== undefined && current.total > 30 && (
            <div className="ca-paper-pagination">
              <button
                type="button"
                disabled={!offset}
                onClick={() => setOffset((n) => Math.max(0, n - 30))}
              >
                Previous
              </button>
              <span>
                {offset + 1}–{Math.min(offset + 30, current.total)} of{" "}
                {current.total}
              </span>
              <button
                type="button"
                disabled={offset + 30 >= current.total}
                onClick={() => setOffset((n) => n + 30)}
              >
                Next
              </button>
            </div>
          )}
        </section>
      )}
      <details>
        <summary>Data and matching notes</summary>
        <div className="ca-source" id="ca-source"></div>
      </details>
      <div
        className="ca-point-tooltip"
        id="ca-point-tooltip"
        role="tooltip"
        hidden
      />
    </section>
  );
}

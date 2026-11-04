import type { CSSProperties } from "react";
import highlights from "../highlights-2026.json";
import "./Highlights2026.css";

// Confetti is decorative and deterministic: the same scatter on every visit,
// kept to the hero's outer bands so it never sits on the year.
const CONFETTI = (() => {
  let seed = 2026;
  const rand = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
  const colors = ["gold", "rose", "teal", "lilac", "ivory"];
  const shapes = ["chip", "dot", "ribbon"];
  return Array.from({ length: 46 }, (_, i) => {
    const side = i % 2 ? 1 : 0;
    const x = side ? 76 + rand() * 22 : 2 + rand() * 22;
    return {
      shape: shapes[Math.floor(rand() * shapes.length)],
      color: colors[i % colors.length],
      style: {
        "--x": `${x.toFixed(1)}%`,
        "--y": `${(6 + rand() * 84).toFixed(1)}%`,
        "--r": `${Math.round(rand() * 360)}deg`,
        "--d": `${(rand() * 0.9).toFixed(2)}s`,
        "--fall": `${Math.round(140 + rand() * 160)}px`,
      } as CSSProperties,
    };
  });
})();

// A laurel branch shaped like "(": leaves pair along an arc and shrink toward
// the tip. The right branch is the same drawing mirrored in CSS.
const LAUREL = (() => {
  const cx = 66, cy = 60, r = 46;
  const at = (deg: number) => {
    const a = (deg * Math.PI) / 180;
    return { x: cx + r * Math.cos(a), y: cy + r * Math.sin(a), a };
  };
  const start = at(98), end = at(238);
  const stem = `M${start.x.toFixed(1)} ${start.y.toFixed(1)} A${r} ${r} 0 0 1 ${end.x.toFixed(1)} ${end.y.toFixed(1)}`;
  const leaves = Array.from({ length: 9 }, (_, i) => {
    const t = i / 8;
    const p = at(106 + t * 128);
    const tangent = (Math.atan2(Math.cos(p.a), -Math.sin(p.a)) * 180) / Math.PI;
    const size = 1.15 - t * 0.45;
    return [-38, 38].map((spread) => {
      const dir = ((tangent + spread) * Math.PI) / 180;
      return {
        x: p.x + Math.cos(dir) * 8 * size,
        y: p.y + Math.sin(dir) * 8 * size,
        rot: tangent + spread,
        rx: 10 * size,
        ry: 4.2 * size,
      };
    });
  }).flat();
  return { stem, leaves };
})();

function Laurel({ side }: { side: "left" | "right" }) {
  return (
    <svg className={`hl-laurel hl-laurel-${side}`} viewBox="0 0 80 120" aria-hidden="true">
      <path d={LAUREL.stem} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      {LAUREL.leaves.map((l, i) => (
        <ellipse
          key={i}
          cx={l.x.toFixed(1)}
          cy={l.y.toFixed(1)}
          rx={l.rx.toFixed(1)}
          ry={l.ry.toFixed(1)}
          transform={`rotate(${l.rot.toFixed(1)} ${l.x.toFixed(1)} ${l.y.toFixed(1)})`}
          fill="currentColor"
        />
      ))}
    </svg>
  );
}

export function Highlights2026() {
  return (
    <div className="highlights">
      <p role="note">Synthetic demonstration — these are not real publication rankings.</p>
      <header className="hl-hero">
        <div className="hl-confetti" aria-hidden="true">
          {CONFETTI.map((piece, i) => (
            <i key={i} className={`hl-${piece.shape} hl-${piece.color}`} style={piece.style} />
          ))}
        </div>
        <h1>
          <span className="hl-year">
            <Laurel side="left" />
            2026
            <Laurel side="right" />
          </span>{" "}
          <span className="hl-word">Highlights</span>
        </h1>
      </header>
      <div className="highlights-list">
        {highlights.groups.map((group) => (
          <section className="highlight-group" key={group.title} aria-label={group.title}>
            <header>
              <h2>{group.title}</h2>
              <p>{group.definition}</p>
            </header>
            <ul>
              {group.papers.map((paper) => (
                <li key={paper.doi}>
                  <article>
                    <h3>
                      <a href={`https://doi.org/${paper.doi}`} target="_blank" rel="noreferrer">
                        {paper.title}
                      </a>
                    </h3>
                    <p>
                      {paper.journal} · {paper.date}
                    </p>
                  </article>
                  <p className="highlight-count">
                    <strong>{paper.count.toLocaleString()}</strong>
                    <span>{group.unit}</span>
                  </p>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
      <details className="highlight-methods">
        <summary>Sources and scope</summary>
        <p>
          All titles, identifiers and counts on this page are synthetic examples.
          Replace these examples with your own reviewed, dated metrics before using this view.
        </p>
        <p>
          Define citation, discussion, save and usage measures separately. Record the source,
          observation date and coverage limits. Missing counts are not zero, and usage counts
          do not necessarily identify unique readers.
        </p>
        <p>
          <a href="https://www.elsevier.com/insights/metrics/plumx" target="_blank" rel="noreferrer">
            PlumX metric definitions
          </a>{" "}
          ·{" "}
          <a href="https://docs.openalex.org/" target="_blank" rel="noreferrer">
            OpenAlex
          </a>
        </p>
      </details>
    </div>
  );
}

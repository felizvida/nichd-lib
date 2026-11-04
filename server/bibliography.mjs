import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { decode } from "html-entities";

const run = promisify(execFile);
const fail = (message, status = 503) => Object.assign(Error(message), { status });
// Control characters cannot introduce extra RIS fields or TeX lines.
// oxlint-disable-next-line no-control-regex
const plain = (value) => decode(String(value ?? "")).normalize("NFC").replace(/[\x00-\x1f\x7f]/g, " ");
const escapes = { "\\": "\\textbackslash{}", "{": "\\{", "}": "\\}", "$": "\\$", "&": "\\&", "#": "\\#", "%": "\\%", "_": "\\_", "~": "\\textasciitilde{}", "^": "\\textasciicircum{}" };
export function texText(value) {
  return Array.from(plain(value), (c) => escapes[c] ||
    (/[\u0370-\u03ff\u2070-\u209f\u2190-\u22ff]/u.test(c) ? `\\ensuremath{${c}}` : c)).join("");
}
function paperLink(w) {
  if (w.doi) return `https://doi.org/${encodeURIComponent(plain(w.doi)).replace(/%2F/gi, "/")}`;
  if (/^\d+$/.test(w.pmid || "")) return `https://pubmed.ncbi.nlm.nih.gov/${w.pmid}/`;
  return "";
}
export function bibliographyRIS(rows) {
  return rows.map((w) => [
    `TY  - ${/preprint/i.test(w.type || "") ? "UNPB" : w.type === "book-chapter" ? "CHAP" : "JOUR"}`,
    `TI  - ${plain(w.title)}`,
    ...(w.authors || []).map((a) => `AU  - ${plain(a.name)}`),
    `JO  - ${plain(w.journal)}`,
    `PY  - ${plain(w.year || w.published?.slice(0, 4))}`,
    `DA  - ${plain(w.published)}`,
    `DO  - ${plain(w.doi)}`,
    `AN  - ${plain(w.pmid)}`,
    `UR  - ${paperLink(w)}`,
    ...(w.abstract ? [`AB  - ${plain(w.abstract)}`] : []),
    "ER  - ",
  ].join("\r\n")).join("\r\n\r\n") + "\r\n";
}

// All metadata is text, never TeX. Even URLs are encoded before TeX escaping.
export function bibliographyTeX({ title = "Selected papers", subtitle = "", rows = [], generatedAt = new Date().toISOString() }) {
  const entries = rows.map((w, i) => {
    const url = paperLink(w);
    const authors = (w.authors || []).map((a) => texText(a.name)).join("; ");
    return String.raw`\needspace{7\baselineskip}
\noindent{\sffamily\footnotesize\color{muted}${String(i + 1).padStart(2, "0")}}\quad
{\large\bfseries ${texText(w.title)}}\par\nobreak\vspace{4pt}
{\small ${authors || "Author information unavailable."}}\par\nobreak\vspace{3pt}
{\small\itshape ${texText(w.journal || "Venue not recorded")}}{\small${w.published ? `\\enspace·\\enspace ${texText(w.published)}` : ""}${/preprint/i.test(w.type || "") ? " · Preprint" : ""}}\par
${url ? String.raw`{\footnotesize\sffamily\href{${texText(url)}}{${w.doi ? `DOI: \\nolinkurl{${texText(w.doi)}}` : `PubMed: ${texText(w.pmid)}`}}}\par` : ""}
\vspace{15pt}`;
  }).join("\n");
  return String.raw`\documentclass[11pt,letterpaper]{article}
\usepackage[margin=0.85in,headheight=14pt,headsep=22pt,footskip=28pt]{geometry}
\usepackage{fontspec,unicode-math,microtype,xcolor,needspace,fancyhdr,xurl}
\setmainfont{texgyrepagella}[Extension=.otf,UprightFont=*-regular,BoldFont=*-bold,ItalicFont=*-italic,BoldItalicFont=*-bolditalic]
\setsansfont{texgyreheros}[Extension=.otf,UprightFont=*-regular,BoldFont=*-bold,ItalicFont=*-italic,BoldItalicFont=*-bolditalic]
\setmathfont{texgyrepagella-math.otf}
\definecolor{ink}{HTML}{202725}
\definecolor{muted}{HTML}{59635E}
\usepackage[unicode,colorlinks=true,urlcolor=ink,linkcolor=ink,pdftitle={${texText(title)}},pdfauthor={NICHD Research Library}]{hyperref}
\urlstyle{same}
\color{ink}\setlength{\parindent}{0pt}\setlength{\parskip}{0pt}
\linespread{1.08}\emergencystretch=3em
\widowpenalty=10000\clubpenalty=10000
\pagestyle{fancy}\fancyhf{}
\fancyhead[L]{\sffamily\scriptsize\color{muted}NICHD RESEARCH LIBRARY}
\fancyhead[R]{\sffamily\scriptsize\color{muted}${texText(title)}}
\fancyfoot[L]{\sffamily\scriptsize\color{muted}${texText(generatedAt.slice(0, 10))}}
\fancyfoot[R]{\sffamily\scriptsize\color{muted}\thepage}
\fancypagestyle{firstpage}{\fancyhead{}}
\renewcommand{\headrulewidth}{0pt}\renewcommand{\footrulewidth}{0pt}
\begin{document}
\thispagestyle{firstpage}
{\sffamily\small\color{muted}NICHD RESEARCH LIBRARY}\par\vspace{13pt}
{\fontsize{29}{34}\selectfont ${texText(title)}}\par\vspace{9pt}
{\sffamily\small ${texText(subtitle)}${subtitle ? " · " : ""}${rows.length} ${rows.length === 1 ? "paper" : "papers"}}\par\vspace{18pt}
{\color{muted}\hrule height 0.4pt}\vspace{20pt}
${entries || "No publications in this period.\\par"}
\end{document}
`;
}

let activeCompiles = 0;
export async function renderBibliographyPDF(document) {
  if (document.rows.length > 2000) throw fail("This report exceeds 2,000 papers. Select a shorter period.", 413);
  if (activeCompiles >= 2) throw fail("Two PDFs are being prepared. Please try again shortly.", 429);
  activeCompiles++;
  let directory;
  try {
    directory = await mkdtemp(path.join(tmpdir(), "nichd-pdf-"));
    const source = bibliographyTeX(document);
    if (Buffer.byteLength(source) > 8 * 1024 * 1024) throw fail("This bibliography is too large to typeset in one request.", 413);
    await writeFile(path.join(directory, "report.tex"), source, { mode: 0o600 });
    await run(process.env.LATEX_ENGINE || "xelatex", ["-no-shell-escape", "-interaction=nonstopmode", "-halt-on-error", "report.tex"], {
      cwd: directory, timeout: 60000, maxBuffer: 4 * 1024 * 1024,
      env: { PATH: process.env.PATH, HOME: directory, TEXMFVAR: path.join(directory, "tex-cache"),
        openin_any: "p", openout_any: "p", shell_escape: "f" },
    });
    const log = await readFile(path.join(directory, "report.log"), "utf8");
    if (/Missing character:/.test(log)) throw fail("Some characters could not be typeset. Please export RIS or CSV while font support is updated.", 422);
    const pdf = await readFile(path.join(directory, "report.pdf"));
    if (pdf.subarray(0, 5).toString() !== "%PDF-") throw Error("Invalid PDF output");
    return pdf;
  } catch (error) {
    if (error.status) throw error;
    throw fail(error.code === "ENOENT" ? "PDF typesetting is unavailable: XeLaTeX must be installed on the server." : "PDF typesetting failed. Please try a smaller selection or contact the curator.");
  } finally {
    try { if (directory) await rm(directory, { recursive: true, force: true }); }
    finally { activeCompiles--; }
  }
}

import { useEffect, useState, type ReactNode } from "react";
import { api } from "../api";
import type { Detail, DuplicatePair, Paper, VersionComparison } from "../types";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "./ui/dialog";

function StoredText({ paper }: { paper: Paper }) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <details
      className="comparison-stored-text"
      onToggle={async (e) => {
        if (!e.currentTarget.open || detail || busy) return;
        setBusy(true);
        setError("");
        try {
          setDetail(await api<Detail>("works/" + encodeURIComponent(paper.id)));
        } catch (e) {
          setError((e as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <summary>Stored full text</summary>
      {busy && <p role="status">Loading stored text…</p>}
      {error && (
        <p role="alert">{error} Close and reopen this section to retry.</p>
      )}
      {detail && (
        <>
          <p className="muted">{paper.files[0]?.license}</p>
          {detail.passages
            .filter((p) => p.source === "fulltext")
            .map((p) => (
              <p key={p.id}>{p.text}</p>
            ))}
          {!detail.passages.some((p) => p.source === "fulltext") && (
            <p>No extracted text is stored for this version.</p>
          )}
        </>
      )}
    </details>
  );
}

export function DuplicateReview({
  pair,
  canCurate,
  onReviewed,
  renderAuthors,
}: {
  pair: DuplicatePair;
  canCurate: boolean;
  onReviewed: () => void;
  renderAuthors: (authors: Paper["authors"]) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [comparison, setComparison] = useState<VersionComparison | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  useEffect(() => {
    if (!open) return;
    let active = true;
    api<VersionComparison>(
      `duplicate-candidates/${encodeURIComponent(pair.left_id)}/${encodeURIComponent(pair.right_id)}`,
    )
      .then((data) => {
        if (active) setComparison(data);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [open, pair.left_id, pair.right_id, attempt]);
  const rationale = comparison?.pair || pair;
  return (
    <div className="duplicate-review-row">
      <div>
        <p>
          {pair.left_title}
          {pair.right_title !== pair.left_title && (
            <>
              <br />
              {pair.right_title}
            </>
          )}
        </p>
        {pair.blocker && <p className="muted">{pair.blocker}</p>}
      </div>
      <Dialog
        open={open}
        onOpenChange={(v) => {
          if (saving) return;
          if (v) {
            setComparison(null);
            setError("");
            setSaveError("");
          }
          setOpen(v);
        }}
      >
        <DialogTrigger asChild>
          <Button variant="outline" size="sm">
            Compare versions
          </Button>
        </DialogTrigger>
        <DialogContent className="comparison-dialog">
          <DialogHeader>
            <DialogTitle>Compare paper versions</DialogTitle>
            <DialogDescription>
              {rationale.blocker ||
                "Automatic grouping did not establish that these are the same paper."}
            </DialogDescription>
            {rationale.reviewHint && (
              <p className="comparison-hint">{rationale.reviewHint}</p>
            )}
          </DialogHeader>
          {error ? (
            <div role="alert">
              <p>{error}</p>
              <Button
                variant="outline"
                onClick={() => {
                  setError("");
                  setAttempt((a) => a + 1);
                }}
              >
                Retry comparison
              </Button>
            </div>
          ) : !comparison ? (
            <p role="status">Loading both versions…</p>
          ) : (
            <div className="comparison-columns">
              {comparison.versions.map((paper, index) => (
                <article
                  className="comparison-version"
                  key={paper.id}
                  aria-label={`Version ${index + 1}`}
                >
                  <div className="comparison-meta">
                    {paper.journal || "Venue not recorded"} ·{" "}
                    {paper.published || "Date not recorded"}
                  </div>
                  <h3>{paper.title}</h3>
                  <p className="comparison-authors">
                    {renderAuthors(paper.authors)}
                  </p>
                  <p className="comparison-meta">
                    {
                      (
                        {
                          preprint: "Preprint · not peer reviewed",
                          retracted: "Retracted publication",
                          notice: "Correction / notice",
                          abstract: "Poster / meeting abstract",
                          commentary: "Commentary",
                        } as Record<string, string>
                      )[paper.publicationKind]
                    }
                    {paper.review_status === "excluded" &&
                      " · Excluded from collection"}
                  </p>
                  <div className="comparison-identifiers">
                    {paper.doi && (
                      <a
                        href={`https://doi.org/${encodeURIComponent(paper.doi)}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        DOI: {paper.doi}
                      </a>
                    )}
                    {paper.pmid && (
                      <a
                        href={`https://pubmed.ncbi.nlm.nih.gov/${encodeURIComponent(paper.pmid)}/`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        PMID: {paper.pmid}
                      </a>
                    )}
                    {paper.pmcid && (
                      <a
                        href={`https://pmc.ncbi.nlm.nih.gov/articles/${encodeURIComponent(paper.pmcid)}/`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {paper.pmcid}
                      </a>
                    )}
                  </div>
                  {(paper.sourceRelations.length > 0 ||
                    paper.publicationTypes.length > 0) && (
                    <details className="comparison-source-links">
                      <summary>Source evidence</summary>
                      {paper.publicationTypes.length > 0 && (
                        <p>{paper.publicationTypes.join(" · ")}</p>
                      )}
                      {paper.sourceRelations.map((r, i) => (
                        <p key={i}>
                          {r.kind} ·{" "}
                          <a
                            href={`https://pubmed.ncbi.nlm.nih.gov/${encodeURIComponent(r.pmid)}/`}
                            target="_blank"
                            rel="noreferrer"
                          >
                            PMID {r.pmid}
                          </a>{" "}
                          · {r.source}
                        </p>
                      ))}
                    </details>
                  )}
                  <h4>Abstract</h4>
                  <p className="comparison-abstract">
                    {paper.abstract || "No abstract."}
                  </p>
                  {paper.files.length > 0 && <StoredText paper={paper} />}
                </article>
              ))}
            </div>
          )}
          {canCurate && (
            <form
              className="comparison-decision"
              onSubmit={async (e) => {
                e.preventDefault();
                if (
                  !canCurate ||
                  !comparison ||
                  comparison.pair.status !== "review" ||
                  saving
                )
                  return;
                const decision = (
                  (e.nativeEvent as SubmitEvent).submitter as HTMLButtonElement
                )?.value;
                if (!decision) return;
                const basis = String(
                  new FormData(e.currentTarget).get("basis") || "",
                );
                setSaving(true);
                setSaveError("");
                try {
                  await api("paper-relationships/review", {
                    fromId: pair.left_id,
                    toId: pair.right_id,
                    decision,
                    basis,
                  });
                  setOpen(false);
                  onReviewed();
                } catch (e) {
                  setSaveError((e as Error).message);
                } finally {
                  setSaving(false);
                }
              }}
            >
              {saveError && <p role="alert">{saveError}</p>}
              {comparison && comparison.pair.status !== "review" && (
                <p role="status">
                  This pair has already been reviewed. Close this comparison and
                  refresh the list.
                </p>
              )}
              <Input
                name="basis"
                required
                minLength={12}
                aria-label="Publication relationship evidence"
                placeholder="Evidence supporting your decision"
                disabled={
                  !canCurate ||
                  !comparison ||
                  comparison.pair.status !== "review" ||
                  saving
                }
              />
              <div className="comparison-decision-buttons">
                <Button
                  type="submit"
                  name="decision"
                  value="verified"
                  disabled={
                    !canCurate ||
                    !comparison ||
                    comparison.pair.status !== "review" ||
                    saving
                  }
                >
                  {saving ? "Saving…" : "Same paper — group versions"}
                </Button>
                <Button
                  type="submit"
                  name="decision"
                  value="rejected"
                  variant="outline"
                  disabled={
                    !canCurate ||
                    !comparison ||
                    comparison.pair.status !== "review" ||
                    saving
                  }
                >
                  Distinct papers — keep separate
                </Button>
              </div>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

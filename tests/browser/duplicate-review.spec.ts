import { test, expect, type Page } from "@playwright/test";
const pair = {
  left_id: "exact-preprint",
  right_id: "exact-journal",
  left_title: "Earlier preprint title",
  right_title: "Revised journal title",
  basis: "Fixture candidate",
  status: "review",
  blocker:
    "A version is marked retracted; a valid replacement is not established.",
  reviewHint:
    "Check the retraction or republication notice for an explicit replacement link.",
};
const comparison = {
  pair,
  versions: [0, 1].map((i) => ({
    id: i ? pair.right_id : pair.left_id,
    title: i ? pair.right_title : pair.left_title,
    abstract: `${i ? "Revised" : "Original"} abstract: a complete synthetic study of placental cells. End of version ${i + 1}.`,
    journal: i ? "Published Journal" : "bioRxiv",
    published: i ? "2026-10-01" : "2025-01-01",
    doi: i ? "10.1234/final" : "10.1101/earlier",
    pmid: i ? "12345" : null,
    authors: Array.from({ length: 15 }, (_, j) => ({
      name: `Author ${j + 1}`,
    })),
    topics: [],
    files: [],
    sources: ["fixture"],
    review_status: "candidate",
    publicationKind: i ? "article" : "preprint",
    publicationTypes: [i ? "Journal Article" : "Preprint"],
    sourceRelations: i
      ? []
      : [{ kind: "retractionin", pmid: "98765", source: "pubmed" }],
  })),
};
async function setup(page: Page) {
  await page.route("**/api/duplicate-candidates", (r) =>
    r.fulfill({ json: [pair] }),
  );
  await page.route(
    "**/api/duplicate-candidates/exact-preprint/exact-journal",
    (r) => r.fulfill({ json: comparison }),
  );
  await page.goto("/nichd-pub/");
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await page
    .getByRole("button", { name: "Compare versions", exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: "Compare paper versions" });
  await expect(
    dialog.getByRole("article", { name: "Version 1", exact: true }),
  ).toBeVisible();
  return dialog;
}
test("Curator compares exact versions and rationale together, with responsive columns and all authors", async ({
  page,
  isMobile,
}) => {
  const dialog = await setup(page);
  const left = dialog.getByRole("article", { name: "Version 1", exact: true });
  const right = dialog.getByRole("article", { name: "Version 2", exact: true });
  await expect(left.getByText(pair.left_title, { exact: true })).toBeVisible();
  await expect(
    right.getByText(pair.right_title, { exact: true }),
  ).toBeVisible();
  await expect(left.getByText(/End of version 1/)).toBeVisible();
  await expect(right.getByText(/End of version 2/)).toBeVisible();
  await expect(left.getByText("Author 15", { exact: true })).toBeVisible();
  await expect(dialog.getByText(pair.blocker, { exact: true })).toBeVisible();
  await expect(
    dialog.getByText(pair.reviewHint, { exact: true }),
  ).toBeVisible();
  await expect(dialog.locator("form")).toHaveCount(1);
  await expect(
    dialog.getByRole("button", { name: "Same paper — group versions" }),
  ).toBeVisible();
  await right.scrollIntoViewIfNeeded();
  const a = await left.boundingBox(),
    b = await right.boundingBox();
  expect(a).not.toBeNull();
  expect(b).not.toBeNull();
  if (isMobile) {
    expect(Math.abs(a!.x - b!.x)).toBeLessThan(2);
    expect(b!.y).toBeGreaterThan(a!.y);
  } else {
    expect(b!.x).toBeGreaterThan(a!.x + a!.width - 2);
    expect(Math.abs(a!.y - b!.y)).toBeLessThan(2);
  }
  expect(
    await dialog.evaluate((el) => el.scrollWidth > el.clientWidth + 1),
  ).toBe(false);
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  await expect(
    page.getByRole("button", { name: "Compare versions", exact: true }),
  ).toBeFocused();
});
test("Curator decision preserves exact IDs and evidence, closes and refreshes after success", async ({
  page,
}) => {
  let saved: unknown;
  await page.route("**/api/paper-relationships/review", async (r) => {
    saved = r.request().postDataJSON();
    await page.route("**/api/duplicate-candidates", (r) =>
      r.fulfill({ json: [] }),
    );
    await r.fulfill({ json: { reviewed: true } });
  });
  const dialog = await setup(page);
  await dialog
    .getByLabel("Publication relationship evidence")
    .fill("Publisher notice confirms these are distinct studies.");
  await dialog
    .getByRole("button", { name: "Distinct papers — keep separate" })
    .click();
  await expect(dialog).not.toBeVisible();
  expect(saved).toEqual({
    fromId: pair.left_id,
    toId: pair.right_id,
    decision: "rejected",
    basis: "Publisher notice confirms these are distinct studies.",
  });
  await expect(page.locator(".duplicate-review-row")).toHaveCount(0);
});
test("Stored full text opens inside its own version column without a download", async ({
  page,
}) => {
  const dialog = await setup(page);
  await page.keyboard.press("Escape");
  const withText = structuredClone(comparison);
  Object.assign(withText.versions[0], {
    files: [{ id: "stored-source", license: "CC BY test fixture" }],
  });
  await page.route(
    "**/api/duplicate-candidates/exact-preprint/exact-journal",
    (r) => r.fulfill({ json: withText }),
  );
  await page.route("**/api/works/exact-preprint", (r) =>
    r.fulfill({
      json: {
        ...withText.versions[0],
        passages: [
          {
            id: "stored-passage",
            source: "fulltext",
            text: "Existing licensed full text, loaded only when expanded.",
          },
        ],
      },
    }),
  );
  await page
    .getByRole("button", { name: "Compare versions", exact: true })
    .click();
  const left = dialog.getByRole("article", { name: "Version 1", exact: true });
  await left.getByText("Stored full text", { exact: true }).click();
  await expect(
    left.getByText("Existing licensed full text, loaded only when expanded."),
  ).toBeVisible();
  await expect(
    dialog
      .getByRole("article", { name: "Version 2", exact: true })
      .getByText(pair.right_title, { exact: true }),
  ).toBeVisible();
});
test("Comparison load errors retry and save errors retain the reviewer evidence", async ({
  page,
}) => {
  let calls = 0;
  await page.route("**/api/paper-relationships/review", (r) =>
    r.fulfill({ status: 500, json: { error: "Synthetic save failure" } }),
  );
  await setup(page);
  await page.keyboard.press("Escape");
  await page.route(
    "**/api/duplicate-candidates/exact-preprint/exact-journal",
    (r) => {
      calls++;
      return calls === 1
        ? r.fulfill({
            status: 503,
            json: { error: "Synthetic comparison unavailable" },
          })
        : r.fulfill({ json: comparison });
    },
  );
  await page
    .getByRole("button", { name: "Compare versions", exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: "Compare paper versions" });
  await expect(
    dialog.getByText("Synthetic comparison unavailable"),
  ).toBeVisible();
  await dialog.getByRole("button", { name: "Retry comparison" }).click();
  await expect(
    dialog.getByRole("article", { name: "Version 1", exact: true }),
  ).toBeVisible();
  await dialog
    .getByLabel("Publication relationship evidence")
    .fill("Keep this review evidence after a failed save.");
  await dialog
    .getByRole("button", { name: "Same paper — group versions" })
    .click();
  await expect(dialog.getByText("Synthetic save failure")).toBeVisible();
  await expect(
    dialog.getByLabel("Publication relationship evidence"),
  ).toHaveValue("Keep this review evidence after a failed save.");
});

import { test, expect } from "@playwright/test";

test("typing preserves results and submits one explicit search with editable author logic", async ({
  page,
}, info) => {
  let calls = 0;
  await page.route("**/api/search", async (route) => {
    calls++;
    await route.continue();
  });
  await page.goto("/nichd-pub/");
  const input = page.getByLabel("Search papers");
  await expect(page.locator(".paper-row")).toHaveCount(5);
  await input.fill("Test Scientist or Example Collaborator");
  await page.waitForTimeout(350);
  expect(calls).toBe(0);
  await input.press("Enter");
  const plan = page.getByRole("region", { name: "Search interpretation" });
  await expect(plan).toContainText(
    "Any of: Test Scientist · Example Collaborator",
  );
  await expect(page.locator(".paper-row")).toHaveCount(5);
  expect(calls).toBe(1);
  await input.fill("unsent draft");
  await expect(page.getByText('Showing results for “Test Scientist or Example Collaborator”.', { exact: true })).toBeVisible();
  await expect(page.locator(".paper-row")).toHaveCount(5);
  expect(calls).toBe(1);
  await plan.getByText("Search details", { exact: true }).click();
  await page.getByLabel("Show joint papers first").check();
  await expect(page.getByLabel("Show joint papers first")).toBeChecked();
  await page.getByLabel("Author relationship").selectOption("all");
  await expect(plan).toContainText(
    "Together: Test Scientist · Example Collaborator",
  );
  await expect(page.locator(".paper-row")).toHaveCount(5);
  await page.locator(".paper-match-reason summary").first().click();
  await expect(page.locator(".paper-match-reason").first()).toContainText(
    "Author match",
  );
  await page.screenshot({
    path: `test-results/research-plan-${info.project.name}.png`,
  });
  await plan.screenshot({
    path: `test-results/research-controls-${info.project.name}.png`,
  });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth + 1,
    ),
  ).toBe(true);
});

test("date conflict and recency require a choice, and follow-up history replays its accepted scope", async ({
  page,
}) => {
  await page.goto("/nichd-pub/");
  const input = page.getByLabel("Search papers"),
    plan = page.getByRole("region", { name: "Search interpretation" });
  await page
    .getByLabel("Publication year", { exact: true })
    .selectOption("2026");
  await input.fill("Test Scientist before 2020");
  await input.press("Enter");
  await expect(plan).toContainText("conflicts with the year filter");
  await plan.getByRole("button", { name: "Use filter year" }).click();
  await expect(page.locator(".paper-row")).toHaveCount(5);
  await page.getByRole("button", { name: "Reset", exact: true }).click();
  await input.fill("recent Test Scientist papers");
  await input.press("Enter");
  await expect(
    page.getByRole("heading", { name: "A search choice is needed" }),
  ).toBeVisible();
  await expect(page.getByText("0 results", { exact: true })).toHaveCount(0);
  await plan.getByRole("button", { name: "Newest first, all years" }).click();
  await expect(page.locator(".paper-row")).toHaveCount(5);
  await plan.getByText("Search details", { exact: true }).click();
  await plan.getByRole("button", { name: "Refine this search" }).click();
  await input.fill("since 2026");
  await input.press("Enter");
  await expect(plan).toContainText("Following: recent Test Scientist papers");
  await expect(plan).toContainText("Author: Test Scientist");
  await expect(page.locator(".paper-row")).toHaveCount(5);
  await page.getByRole("button", { name: "Reset", exact: true }).click();
  await page.locator(".search-history summary").click();
  await page
    .locator(".search-history")
    .getByRole("button", { name: /^since 2026/ })
    .click();
  await expect(plan).toContainText("Author: Test Scientist");
  await expect(plan).toContainText("Published: 2026");
  await expect(page.locator(".paper-row")).toHaveCount(5);
});

test("unavailable interpretation keeps the question and opens editable topic without claiming zero hits", async ({
  page,
}) => {
  await page.goto("/nichd-pub/");
  await page.getByLabel("Search papers").fill("human studies only on diabetes");
  await page.getByLabel("Search papers").press("Enter");
  const plan = page.getByRole("region", { name: "Search interpretation" });
  await expect(plan).toContainText("assisted interpretation");
  await expect(page.getByLabel("Search papers")).toHaveValue(
    "human studies only on diabetes",
  );
  await expect(
    page.getByRole("heading", { name: "Search could not complete" }),
  ).toBeVisible();
  await expect(page.getByText("0 results", { exact: true })).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "No papers in this view" }),
  ).toHaveCount(0);
  await plan.getByRole("button", { name: "Edit topic" }).click();
  await expect(plan.getByLabel("Topic", { exact: true })).toBeFocused();
  await expect(page.getByLabel("Search method")).toHaveValue("research");
});

test("empty literal questions offer research search and cannot feed an empty Ask scope", async ({
  page,
}) => {
  let aiCalls = 0;
  await page.route("**/api/ai", async (route) => {
    aiCalls++;
    await route.abort();
  });
  await page.goto("/nichd-pub/");
  await page
    .getByLabel("Search papers")
    .fill("how do we change zebrafish color by adjusting their genes?");
  await page.getByLabel("Search method").selectOption("literal");
  await page.getByLabel("Search papers").press("Enter");
  const plan = page.getByRole("region", { name: "Search interpretation" });
  await expect(plan).toContainText(
    "Exact words: how do we change zebrafish color by adjusting their genes?",
  );
  await expect(plan).toContainText("No papers matched this scope");
  await expect(page.getByLabel("Search method")).toHaveValue("literal");
  await page
    .getByRole("button", { name: "Ask the collection", exact: true })
    .click();
  await expect(page.getByRole("alert")).toContainText(
    "There are no papers in this search to ask about",
  );
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(aiCalls).toBe(0);
  await plan.getByRole("button", { name: "Search by meaning" }).click();
  await expect(page.getByLabel("Search method")).toHaveValue("research");
  await expect(plan).toContainText("assisted interpretation");
  await expect(page.getByText("0 results", { exact: true })).toHaveCount(0);
});

test("a failed search request is not shown as a completed zero-result search", async ({
  page,
}) => {
  await page.route("**/api/search", (route) =>
    route.fulfill({
      status: 503,
      json: { error: "Search service is unavailable." },
    }),
  );
  await page.goto("/nichd-pub/");
  await page.getByLabel("Search papers").fill("zebrafish");
  await page.getByLabel("Search papers").press("Enter");
  await expect(page.getByRole("alert")).toContainText(
    "Search service is unavailable",
  );
  await expect(
    page.getByRole("heading", { name: "Search could not complete" }),
  ).toBeVisible();
  await expect(page.getByText("0 results", { exact: true })).toHaveCount(0);
});

test("comparison displays source-bound fields and honest gaps on desktop and phone", async ({
  page,
  isMobile,
}, info) => {
  await page.route("**/api/status", async (route) => {
    const status = await (await route.fetch()).json();
    await route.fulfill({
      json: {
        ...status,
        ai: { ...status.ai, enabled: true, configured: true },
      },
    });
  });
  await page.route("**/api/ai", async (route) => {
    const ids = route.request().postDataJSON().workIds;
    await route.fulfill({
      json: {
        task: "compare",
        evidenceVersion: "source-spans-v1",
        model: "synthetic-browser-fixture",
        sourceScope: "abstract excerpts",
        papers: ids.map((id: string, i: number) => ({
          id,
          title: `Synthetic source ${i + 1}`,
          year: 2026,
          type: "journal-article",
          evidenceAvailable: true,
        })),
        statements: [
          {
            id: "C1",
            text: "The first study used microscopy.",
            category: "methods",
            span_ids: ["S1"],
          },
          {
            id: "C2",
            text: "The second study found no detectable change.",
            category: "findings",
            span_ids: ["S2"],
          },
        ],
        citations: ids.map((workId: string, i: number) => ({
          id: `S${i + 1}`,
          workId,
          title: `Synthetic source ${i + 1}`,
          source: "abstract",
          quote: i
            ? "No detectable change was observed in the measured signal."
            : "We used microscopy to measure the signal.",
        })),
        limitations: ["The excerpts do not establish study controls."],
        insufficient_evidence: false,
      },
    });
  });
  await page.goto("/nichd-pub/");
  await page.getByRole("button", { name: "Use dark theme" }).click();
  const boxes = page.getByRole("checkbox", { name: /^Select Synthetic/ });
  await boxes.nth(0).check();
  await boxes.nth(1).check();
  await page
    .getByRole("button", { name: "Compare papers", exact: true })
    .click();
  await page.getByRole("button", { name: "Compare", exact: true }).click();
  const comparison = page.locator(
    isMobile ? ".comparison-mobile" : ".comparison-table-wrap",
  );
  await expect(comparison).toContainText(
    "The second study found no detectable change",
  );
  await expect(comparison).toContainText(
    "Not established from selected excerpts",
  );
  await comparison.locator(".statement-evidence summary").first().click();
  await expect(comparison.locator("blockquote").first()).toBeVisible();
  const panel = page.locator(".research-workspace");
  expect(
    await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
  ).toBe(true);
  await panel.screenshot({
    path: `test-results/research-comparison-${info.project.name}.png`,
  });
});

import { test, expect } from "@playwright/test";

async function enableFixtureAI(page: import("@playwright/test").Page) {
  await page.route("**/api/status", async (route) => {
    const response = await route.fetch(),
      status = await response.json();
    await route.fulfill({
      json: {
        ...status,
        ai: { ...status.ai, enabled: true, configured: true },
      },
    });
  });
}

test("comparison selection stays in Library", async ({
  page,
}) => {
  await page.goto("/nichd-pub/");
  const boxes = page.getByRole("checkbox", { name: /^Select Synthetic/ });
  await expect(boxes).toHaveCount(5);
  await boxes.nth(0).check();
  await expect(
    page.getByRole("button", { name: "Compare papers", exact: true }),
  ).toBeDisabled();
  await boxes.nth(1).check();
  await expect(page.getByLabel("Paper selection and exports")).toContainText(
    "2 selected",
  );
  await expect(
    page.getByRole("button", { name: /Reading list/ }),
  ).toHaveCount(0);
  await page
    .getByRole("button", { name: "Compare papers", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Compare papers", exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel("Selected papers").locator("li")).toHaveCount(2);
  await expect(
    page.getByText("AI is not configured", { exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByLabel("Paper selection and exports")).toContainText(
    "2 selected",
  );
  await page
    .getByLabel("Paper selection and exports")
    .getByRole("button", { name: "Clear", exact: true })
    .click();
  await expect(page.getByLabel("Paper selection and exports")).not.toContainText("selected");
  await expect(
    page.getByRole("button", { name: "Spark Lab", exact: true }),
  ).toHaveCount(0);
});

test("comparison links each statement to inline evidence and returns from the paper", async ({
  page,
  isMobile,
}) => {
  await enableFixtureAI(page);
  let calls = 0;
  await page.route("**/api/ai", async (route) => {
    calls++;
    const body = route.request().postDataJSON();
    expect(body.task).toBe("compare");
    expect(body.workIds).toHaveLength(2);
    expect(body.evidenceVersion).toBe("source-spans-v1");
    await route.fulfill({
      json: {
        evidenceVersion: "source-spans-v1",
        model: "synthetic-browser-fixture",
        sourceScope: "full-text excerpts",
        statements: [
          {
            id: "C1",
            text: "Both synthetic studies used microscopy to examine placental cells.",
            category: "methods",
            span_ids: ["S1", "S2"],
          },
        ],
        citations: body.workIds.map((workId: string, index: number) => ({
          id: `S${index + 1}`,
          workId,
          passage_id: "synthetic-passage",
          title: `Synthetic comparison source ${index + 1}`,
          source: "fulltext",
          quote: "The investigators examined placental cells using microscopy.",
        })),
        papers: body.workIds.map((id: string, index: number) => ({
          id,
          title: `Synthetic comparison source ${index + 1}`,
          year: 2026,
          type: "journal-article",
          evidenceAvailable: true,
        })),
        limitations: [
          "The supplied excerpts do not establish long-term outcomes.",
        ],
        insufficient_evidence: false,
      },
    });
  });
  await page.goto("/nichd-pub/");
  const boxes = page.getByRole("checkbox", { name: /^Select Synthetic/ });
  await boxes.nth(0).check();
  await boxes.nth(1).check();
  await page
    .getByRole("button", { name: "Compare papers", exact: true })
    .click();
  await page.getByRole("button", { name: "Compare", exact: true }).click();
  await expect(page.getByLabel("Research answer")).toContainText(
    "Both synthetic studies",
  );
  await page.locator(".statement-evidence summary").click();
  await expect(page.locator(".source-excerpt")).toHaveCount(2);
  await expect(page.getByLabel("Evidence gaps")).toContainText(
    "long-term outcomes",
  );
  const panel = page.locator(".research-workspace");
  expect(
    await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
  ).toBe(true);
  await panel.screenshot({
    path: `docs/research-workspace-fixture-${isMobile ? "mobile" : "desktop"}.png`,
  });
  await page.locator(".source-excerpt button").first().click();
  await expect(page.locator(".reader-title")).toBeVisible();
  await page
    .getByRole("button", { name: "Back to answer", exact: true })
    .click();
  await expect(page.getByLabel("Research answer")).toContainText(
    "Both synthetic studies",
  );
  await page
    .getByLabel("Your research question")
    .fill("What did the studies report about follow-up?");
  await expect(page.getByLabel("Research answer")).toHaveCount(0);
  expect(calls).toBe(1);
});

test("research questions retain scope, preserve errors and do not submit twice", async ({
  page,
  isMobile,
}) => {
  await enableFixtureAI(page);
  let calls = 0;
  await page.route("**/api/ai", async (route) => {
    calls++;
    const body = route.request().postDataJSON();
    expect(body.filters.year).toBe("2026");
    expect(body.searchScope.query).toBe("placental");
    expect(body.searchScope.mode).toBe("research");
    expect(body.searchScope.planRef).toMatch(/^[a-f0-9]{48}$/);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await route.fulfill({
      status: 503,
      json: {
        error:
          "The answer service is unavailable. Your question and selection are retained.",
      },
    });
  });
  await page.goto("/nichd-pub/");
  await page.getByLabel("Search papers").fill("placental");
  await page.getByLabel("Search method").selectOption("literal");
  await page.getByLabel("Search papers").press("Enter");
  await expect(page.locator(".paper-row")).toHaveCount(5);
  await page.getByLabel("Publication year").selectOption("2026");
  await page
    .getByRole("button", { name: "Use dark theme", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Ask the collection", exact: true })
    .click();
  await expect(
    page.locator(".research-workspace [data-slot=dialog-description]"),
  ).toContainText("2026");
  await page
    .getByLabel("Your research question")
    .fill("How were cells measured?");
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Ask", exact: true }),
  ).toBeDisabled();
  await expect(page.getByRole("alert")).toContainText(
    "answer service is unavailable",
  );
  await expect(page.getByRole("alert")).toBeInViewport();
  await expect(page.getByLabel("Your research question")).toHaveValue(
    "How were cells measured?",
  );
  expect(calls).toBe(1);
  expect(
    await page
      .locator(".research-workspace")
      .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
  ).toBe(true);
  await page.locator(".research-workspace").screenshot({
    path: `docs/research-workspace-fixture-dark-${isMobile ? "mobile" : "desktop"}.png`,
  });
});

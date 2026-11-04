import { test, expect } from "@playwright/test";
test("Funding observations do not produce a public funding label or alter author colors", async ({
  page,
}) => {
  await page.goto("/nichd-pub/");
  const paper = page
    .locator(".paper-row")
    .filter({ hasText: "Synthetic browser test paper 5:" });
  const response = await page.request.get(
    "/nichd-pub/api/works?q=Synthetic%20browser%20test%20paper%205",
  );
  const data = await response.json();
  expect(data.items[0].funding.nichdFunded).toBe(true);
  expect(
    data.items[0].funding.evidence.some(
      (e: { award_id: string }) => e.award_id === "1ZIAHD000711",
    ),
  ).toBe(true);
  await expect(page.getByText("NICHD funded", { exact: true })).toHaveCount(0);
  await expect(paper.locator("[data-author-role=pi]")).toBeVisible();
  await paper.locator(".paper-title").click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(
    page.getByRole("dialog").locator("[data-author-role=pi]"),
  ).toBeVisible();
  await expect(
    page.getByRole("dialog").getByText("NICHD funded", { exact: true }),
  ).toHaveCount(0);
});
test("Every unresolved pair is visible beyond the former twelve-item cutoff", async ({
  page,
}) => {
  const pairs = Array.from({ length: 13 }, (_, i) => ({
    left_id: `left-${i}`,
    right_id: `right-${i}`,
    left_title: `Left paper ${i + 1}`,
    right_title: `Right paper ${i + 1}`,
    basis: "Fixture",
    blocker: `Pair ${i + 1}: version relationship unconfirmed.`,
    reviewHint: "Check publisher version links.",
  }));
  await page.route("**/api/duplicate-candidates", (route) =>
    route.fulfill({ json: pairs }),
  );
  await page.goto("/nichd-pub/");
  await page.getByRole("button", { name: "Review", exact: true }).click();
  const section = page.getByRole("region", { name: "Unresolved paper pairs" });
  await expect(section.locator(".duplicate-review-row")).toHaveCount(13);
  await expect(
    section.getByText("Left paper 13", { exact: false }),
  ).toBeVisible();
  await expect(
    section.getByText("Pair 13: version relationship unconfirmed."),
  ).toBeVisible();
});
test("Monthly publication desk separates dates and exposes newsletter exports", async ({
  page,
}) => {
  await page.goto("/nichd-pub/");
  await page
    .getByRole("button", { name: "Recent publications", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Recent publications", exact: true }),
  ).toBeVisible();
  await page.getByLabel("Publication month", { exact: true }).fill("2026-01");
  await expect(page.locator(".publication-row")).toHaveCount(5);
  for (const role of [
    "pi",
    "staff_scientist",
    "trainee",
    "special_volunteer",
    "alumni",
  ]) {
    await expect(
      page.locator(`.publication-row .nichd-role-${role}`).first(),
    ).toBeVisible();
  }
  await expect(page.getByLabel("Publication cohort")).toHaveCount(0);
  await expect(
    page.getByText("Dates and evidence", { exact: true }),
  ).toHaveCount(0);
  await expect(page.locator(".publication-evidence")).toHaveCount(0);
  await expect(
    page.getByText("Saved monthly drafts", { exact: true }),
  ).toHaveCount(0);
  await expect(page.getByText(/Immutable snapshots/)).toHaveCount(0);
  await expect(
    page.getByRole("button", {
      name: "Download PDF",
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Export CSV", exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel("Publication date basis")).toHaveValue(
    "publication",
  );
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page
      .getByRole("button", { name: "Download PDF", exact: true })
      .click(),
  ]);
  expect(download.suggestedFilename()).toBe("nichd-publications-2026-01-publication.pdf");
  const newsletter = await page.context().newPage();
  const exported = await page.request.get(
    "/nichd-pub/api/publications/export?month=2026-01&format=html",
  );
  await newsletter.setContent(await exported.text());
  await expect(newsletter.getByRole("heading", { level: 1 })).toHaveText(
    "NICHD DIR publications — 2026-01",
  );
  await expect(newsletter.locator("header p")).toHaveText(/^Generated /);
  const colors = new Set<string>();
  for (const role of [
    "pi",
    "staff_scientist",
    "trainee",
    "special_volunteer",
    "alumni",
  ]) {
    const el = newsletter.locator(`.nichd-role-${role}`).first();
    await expect(el).toBeVisible();
    colors.add(await el.evaluate((n) => getComputedStyle(n).color));
  }
  expect(colors.size).toBe(5);
  await expect(
    newsletter.getByText("None this month.", { exact: true }),
  ).toHaveCount(2);
  expect(
    await newsletter.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth + 1,
    ),
  ).toBe(true);
  await newsletter.close();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth + 1,
    ),
  ).toBe(true);
});
test("Historical source/date coverage is visible without implying a complete bibliography", async ({
  page,
}) => {
  await page.goto("/nichd-pub/");
  await page.getByRole("button", { name: "Collection", exact: true }).click();
  await expect(page.getByText(/Historical collection coverage/)).toBeVisible();
  await expect(page.locator(".coverage-section summary")).toContainText(
    "1 / 1",
  );
  await page.locator(".coverage-section summary").click();
  await expect(page.locator(".coverage-table")).toContainText("bioRxiv");
  await expect(page.locator(".coverage-table")).toContainText("2013");
  await expect(page.locator(".coverage-section")).toContainText(
    "not that every NICHD paper",
  );
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth + 1,
    ),
  ).toBe(true);
});
test("Author search works on Enter even when the topic index is unavailable", async ({
  page,
}) => {
  await page.route("**/nichd-pub/api/status", async (route) => {
    const response = await route.fetch();
    const status = await response.json();
    await route.fulfill({
      json: {
        ...status,
        ai: {
          ...status.ai,
          enabled: true,
          configured: true,
          compatibleEmbeddingCount: 0,
          semanticReady: false,
        },
      },
    });
  });
  await page.goto("/nichd-pub/");
  const semantic = page.getByRole("button", { name: "Search", exact: true });
  await page
    .getByRole("textbox", { name: "Search papers" })
    .fill("Test Scientist");
  await expect(semantic).toBeEnabled();
  await expect(
    page.getByText(
      /Topic search is unavailable until its abstract index is built/,
    ),
  ).toBeVisible();
  await page.getByRole("textbox", { name: "Search papers" }).press("Enter");
  await expect(
    page.getByRole("region", { name: "Search interpretation" }),
  ).toContainText("Author: Test Scientist");
  await expect(page.locator(".paper-row")).toHaveCount(5);
  await page.getByRole("button", { name: "Collection", exact: true }).click();
  await expect(
    page.getByText("Generation enabled; semantic index unavailable"),
  ).toBeVisible();
});
test("A stale saved token falls back to the default read-only library without asking", async ({
  page,
}) => {
  await page.addInitScript(() =>
    sessionStorage.setItem("nichd-access-token", "stale-token"),
  );
  let statusCalls = 0;
  await page.route("**/nichd-pub/api/status", async (route) => {
    statusCalls += 1;
    if (statusCalls === 1)
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({ error: "Expired token" }),
      });
    else await route.continue();
  });
  await page.goto("/nichd-pub/");
  await expect(page.getByRole("heading", { name: /^Library/ })).toBeVisible();
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
  expect(statusCalls).toBeGreaterThanOrEqual(2);
  expect(
    await page.evaluate(() => sessionStorage.getItem("nichd-access-token")),
  ).toBeNull();
});
test("Every reported NICHD affiliation is marked without repeated NICHD badges or an invented role color", async ({
  page,
}) => {
  await page.goto("/nichd-pub/");
  const firstAuthors = page.locator(".paper-row .paper-authors").first();
  await expect(firstAuthors).toContainText("Affiliated Scientist");
  await expect(firstAuthors).not.toContainText(/\+\d+ authors/);
  await expect(page.locator(".additional-nichd-authors")).toHaveCount(0);
  const affiliated = page.locator(
    '.paper-list [data-author-evidence="affiliation"]:not([data-author-role])',
  );
  await expect(affiliated.first()).toHaveAttribute(
    "aria-label",
    /NICHD affiliation reported/,
  );
  expect(await affiliated.count()).toBeGreaterThan(0);
  expect(
    await affiliated.evaluateAll((nodes) =>
      nodes.every((node) => {
        const style = getComputedStyle(node);
        return style.color === "rgb(71, 85, 105)" && style.fontWeight === "600";
      }),
    ),
  ).toBe(true);
  await expect(
    page
      .locator(
        '.paper-list [data-author-evidence="affiliation"][data-author-role="research_support_staff"]',
      )
      .first(),
  ).toHaveCSS("color", "rgb(39, 99, 56)");
  await expect(page.locator(".author-affiliation-mark")).toHaveCount(0);
  await expect(page.locator(".paper-list")).not.toContainText(/\bNICHD\b/);
  await page.getByText("Author colors", { exact: true }).click();
  await expect(page.locator(".author-legend")).toContainText(
    /pending verification/i,
  );
  await expect(page.locator(".author-legend")).toContainText(
    /affiliation only/i,
  );
});
test("Verified clusters have fourteen distinct colors and unresolved affiliations retain uncertainty styling", async ({
  page,
}) => {
  await page.goto("/nichd-pub/");
  for (const role of [
    "pi",
    "staff_scientist",
    "trainee",
    "special_volunteer",
    "alumni",
  ])
    await expect(
      page.locator(`.paper-row [data-author-role="${role}"]`).first(),
    ).toBeVisible();
  const colors = await page
    .locator(".paper-row")
    .first()
    .locator("[data-author-role]")
    .evaluateAll((nodes) => nodes.map((n) => getComputedStyle(n).color));
  expect(new Set(colors).size).toBe(14);
  const volunteer = page
    .locator('.paper-row [data-author-role="special_volunteer"]')
    .first();
  await expect(volunteer).toHaveCSS("color", "rgb(190, 24, 93)");
  await expect(volunteer).toHaveAttribute("title", "Special volunteer");
  await page.getByText("Author colors", { exact: true }).click();
  await expect(page.locator(".author-legend")).toContainText(
    "Volunteer / emeritus",
  );
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await expect(volunteer).toHaveCSS("color", "rgb(249, 168, 212)");
  await expect(page.locator(".author-role-mark")).toHaveCount(0);
  await expect(page.locator(".role-date-note")).toHaveCount(0);
  await expect(
    page.locator(".paper-list .nichd-affiliation-unresolved").first(),
  ).not.toHaveAttribute("title");
  await expect(
    page.locator(".paper-list .nichd-affiliation-unresolved").first(),
  ).toHaveAttribute("aria-label", /identity unverified/i);
});
test("Author hover gives a brief introduction or stays empty across reading views", async ({
  page,
}) => {
  await page.goto("/nichd-pub/");
  const intro =
    "Postbac with the Section on Example Research";
  const firstPaper = page.locator(".paper-row").first();
  await expect(
    firstPaper.locator('[data-author-role="trainee"]'),
  ).toHaveAttribute("title", intro);
  await expect(
    firstPaper.locator('[data-author-role="alumni"]'),
  ).not.toHaveAttribute("title");
  await expect(
    firstPaper.locator(".nichd-affiliation-unresolved"),
  ).not.toHaveAttribute("title");
  await firstPaper.locator(".paper-title").click();
  const reader = page.getByRole("dialog");
  await expect(reader.locator('[data-author-role="trainee"]')).toHaveAttribute(
    "title",
    intro,
  );
  await reader.getByRole("button", { name: "Close", exact: true }).click();
  await page
    .getByRole("button", { name: "Recent publications", exact: true })
    .click();
  await page.getByLabel("Publication month", { exact: true }).fill("2026-01");
  await expect(
    page.locator('.publication-row [data-author-role="trainee"]').first(),
  ).toHaveAttribute("title", intro);
});
test("Atlas focuses on verified collaboration and publication activity", async ({
  page,
}) => {
  await page.goto("/nichd-pub/");
  await page
    .getByRole("button", { name: "Research atlas", exact: true })
    .click();
  await page
    .getByRole("tab", { name: "Coauthor network", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Coauthor connections" }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Publication years" }),
  ).toBeVisible();
  await expect(page.getByText(/MeSH/)).toHaveCount(0);
  await expect(page.getByText(/RCDC/)).toHaveCount(0);
});
test("Read a locally stored paper and inspect provenance", async ({ page }) => {
  await page.goto("/nichd-pub/");
  await expect(page.getByRole("heading", { name: /^Library/ })).toBeVisible();
  await page.getByLabel("Paper access", { exact: true }).selectOption("local");
  await expect(page.locator(".paper-row")).toHaveCount(5);
  await page.locator(".paper-title").first().click();
  await page.getByRole("tab", { name: /Local full text/ }).click();
  await expect(page.locator(".reading-license")).toContainText(
    "creativecommons.org",
  );
  await expect(page.locator(".reading-text p").nth(1)).not.toBeEmpty();
  await page.getByRole("tab", { name: "Evidence", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Source observations" }),
  ).toBeVisible();
});
test("Library AI accurately reports pending configuration", async ({
  page,
}) => {
  await page.goto("/nichd-pub/");
  await expect(page.locator(".paper-row").first()).toBeVisible();
  await page
    .getByRole("button", { name: "Ask the collection", exact: true })
    .click();
  await expect(
    page.getByText("AI is not configured", { exact: true }),
  ).toBeVisible();
});
test("Atlas and people views render without horizontal page overflow", async ({
  page,
}) => {
  await page.goto("/nichd-pub/");
  await page
    .getByRole("button", { name: "Research atlas", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Research atlas", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("tab", { name: "Coauthor network", exact: true })
    .click();
  await expect(page.locator(".react-flow__node").first()).toBeVisible();
  await page
    .getByRole("button", { name: "People & labs", exact: true })
    .click();
  await page
    .getByLabel("Search people", { exact: true })
    .fill("Test Scientist");
  await expect(page.locator(".person-card")).toHaveCount(1);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth + 1,
    ),
  ).toBe(true);
});
test("AI answers disclose excerpt coverage and unsupported evidence without making provider calls", async ({
  page,
}) => {
  await page.route("**/nichd-pub/api/status", async (route) => {
    const response = await route.fetch();
    const status = await response.json();
    await route.fulfill({
      json: {
        ...status,
        ai: { ...status.ai, enabled: true, configured: true },
      },
    });
  });
  await page.route("**/nichd-pub/api/ai", (route) =>
    route.fulfill({
      json: {
        model: "synthetic-browser-fixture",
        answer:
          "The synthetic evidence does not describe the laboratory wall color.",
        insufficient_evidence: true,
        citations: [],
        sourceScope: "full-text excerpts",
        coverage: {
          excerptsOnly: true,
          selectionMethod: "section-query-v2",
          sectionBasis: "Inferred headings",
          papers: [
            {
              workId: "fixture",
              selectedPassages: 18,
              availablePassages: 100,
              selectedCharacters: 200,
              availableCharacters: 1000,
              sections: ["methods", "discussion"],
              omittedSections: ["results"],
            },
          ],
        },
      },
    }),
  );
  await page.goto("/nichd-pub/");
  await page
    .getByRole("button", { name: "Ask the collection", exact: true })
    .click();
  await page
    .getByLabel("Your research question")
    .fill("What color were the laboratory walls?");
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  await expect(
    page.getByText("Insufficient evidence for the requested answer."),
  ).toBeVisible();
  const coverage = page.getByLabel("AI evidence coverage");
  await expect(coverage).toContainText("18 of 100 stored passages");
  await expect(coverage).toContainText("20% of stored text");
  await expect(coverage).toContainText("Not selected: results");
  await expect(coverage).toContainText("not a complete-paper review");
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth + 1,
    ),
  ).toBe(true);
});

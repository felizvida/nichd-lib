import { test, expect } from "@playwright/test";
test("Layout leads with papers and keeps evidence accessible without repeated labels", async ({
  page,
  isMobile,
}) => {
  await page.goto("/nichd-pub/");
  await expect(page.locator(".paper-row").first()).toBeVisible();
  await expect(
    page.locator(
      ".intro-label,.sidebar-note,.pilot-label,.nav-caption,.page-footer,.paper-bottom",
    ),
  ).toHaveCount(0);
  expect(
    (await page.locator(".paper-row").first().boundingBox())!.y,
  ).toBeLessThan(isMobile ? 620 : 430);
  await page.screenshot({
    path: `docs/ui-v0412-fixture-library-${isMobile ? "mobile" : "desktop"}.png`,
  });
  await expect(page.locator("h1")).toHaveCount(1);
  await expect(page.locator(".author-key")).not.toHaveAttribute("open");
  await page.getByText("Author colors", { exact: true }).click();
  await expect(page.getByText(/not the role at publication/)).toBeVisible();
  await page.getByText("Author colors", { exact: true }).click();
  await page.getByRole("button", { name: "Collection", exact: true }).click();
  await expect(
    page.getByText(
      "Author-affiliation corpus—not an approved institutional bibliography.",
    ),
  ).toBeVisible();
  await expect(page.locator(".collection-metrics > div")).toHaveCount(4);
  await expect(page.locator(".collection-panel[open]")).toHaveCount(0);
  await page
    .locator("summary")
    .filter({ hasText: /^Refresh and sources/ })
    .click();
  await expect(
    page.getByText("Full-text downloads remain paused.", { exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Research atlas", exact: true })
    .click();
  await page
    .getByRole("tab", { name: "Coauthor network", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Publication years", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "People & labs", exact: true })
    .click();
  await expect(page.locator(".person-card").first()).toBeVisible();
  await expect(
    page.locator(".person-avatar,.person-tags [data-slot=badge]"),
  ).toHaveCount(0);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth > innerWidth + 1,
    ),
  ).toBe(false);
  await page
    .getByRole("button", { name: "Use dark theme", exact: true })
    .click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await page
    .getByRole("button", { name: "Use light theme", exact: true })
    .click();
  await expect(page.locator("html")).not.toHaveClass(/dark/);
});
test("Read-only pages retain evidence without disabled curator forms", async ({
  page,
}) => {
  const privateRequests: string[] = [];
  page.on("request", (r) => {
    if (/\/api\/(people|duplicate-candidates)([/?]|$)/.test(r.url()))
      privateRequests.push(r.url());
  });
  await page.route("**/api/status", async (r) => {
    const response = await r.fetch(),
      data = await response.json();
    data.access = {
      ...data.access,
      role: "reader",
      canCurate: false,
      publicRead: true,
    };
    await r.fulfill({ json: data });
  });
  await page.goto("/nichd-pub/");
  await page.locator(".paper-title").first().click();
  await page.getByRole("tab", { name: "Evidence", exact: true }).click();
  const reader = page.locator(".reader-dialog");
  await expect(
    reader.getByRole("heading", { name: "Source observations" }),
  ).toBeVisible();
  await expect(reader.locator(".identity-review-form")).toHaveCount(0);
  await expect(
    reader.getByRole("button", { name: "Include paper", exact: true }),
  ).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page
    .getByRole("button", { name: "Recent publications", exact: true })
    .click();
  await expect(
    page.getByRole("button", {
      name: "Save affiliation-supported draft",
      exact: true,
    }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", {
      name: "Download PDF",
      exact: true,
    }),
  ).toBeVisible();
  for (const name of ["People & labs", "Review", "Collection"]) {
    await expect(page.getByRole("button", { name, exact: true })).toHaveCount(
      0,
    );
  }
  expect(privateRequests).toEqual([]);
});
test("Losing curator access closes a private view and removes its navigation", async ({
  page,
}) => {
  await page.clock.install();
  let curator = true;
  await page.route("**/api/status", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    data.access = {
      ...data.access,
      role: curator ? "curator" : "reader",
      canCurate: curator,
      publicRead: true,
    };
    await route.fulfill({ json: data });
  });
  await page.goto("/nichd-pub/");
  await page
    .getByRole("button", { name: "People & labs", exact: true })
    .click();
  await page.clock.fastForward(250);
  await expect(page.locator(".person-card").first()).toBeVisible();
  curator = false;
  await page.clock.fastForward(31000);
  await expect(
    page.getByRole("heading", { name: "People & labs", exact: true }),
  ).toHaveCount(0);
  for (const name of ["People & labs", "Review", "Collection"])
    await expect(page.getByRole("button", { name, exact: true })).toHaveCount(
      0,
    );
  await expect(page.locator(".paper-row").first()).toBeVisible();
});

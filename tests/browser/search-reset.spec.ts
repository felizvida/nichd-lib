import { test, expect } from "@playwright/test";

for (const mode of ["research", "literal"]) {
  test(`clearing a ${mode} search restores the library and retains explicit filters`, async ({
    page,
  }) => {
    await page.goto("/nichd-pub/");
    const input = page.getByLabel("Search papers");
    await expect(page.locator(".paper-row")).toHaveCount(5);
    await expect(
      page.getByLabel("Search method").locator('option[value="research"]'),
    ).toHaveText("Natural language");
    await page
      .getByLabel("Publication year", { exact: true })
      .selectOption("2026");
    await page.getByLabel("Search method").selectOption(mode);
    await input.fill("Test Scientist");
    await input.press("Enter");
    await expect(
      page.getByRole("region", { name: "Search interpretation" }),
    ).toBeVisible();
    await expect(
      page
        .getByRole("button", { name: "Clear search", exact: true })
        .locator("svg"),
    ).toBeVisible();
    const refreshed = page.waitForResponse(
      (r) =>
        r.url().includes("/api/works?") &&
        new URL(r.url()).searchParams.get("q") === "",
    );
    await input.fill("");
    await refreshed;
    await expect(
      page.getByRole("region", { name: "Search interpretation" }),
    ).toHaveCount(0);
    await expect(page.locator(".paper-row")).toHaveCount(5);
    await expect(
      page.getByLabel("Publication year", { exact: true }),
    ).toHaveValue("2026");
    await expect(
      page.getByRole("button", { name: "Clear search", exact: true }),
    ).toHaveCount(0);
    await input.fill("Test Scientist");
    await input.press("Enter");
    await expect(
      page.getByRole("region", { name: "Search interpretation" }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "Clear search", exact: true })
      .click();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("");
    await expect(
      page.getByRole("region", { name: "Search interpretation" }),
    ).toHaveCount(0);
    await expect(page.locator(".paper-row")).toHaveCount(5);
  });
}

test("Library navigation exits failed searches and resets the collection scope", async ({
  page,
}, info) => {
  await page.goto("/nichd-pub/");
  await page
    .getByLabel("Publication year", { exact: true })
    .selectOption("2026");
  await page.getByLabel("Search papers").fill("human studies only on diabetes");
  await page.getByLabel("Search papers").press("Enter");
  await expect(
    page.getByRole("heading", { name: "Search could not complete" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Library", exact: true }).click();
  await expect(page.getByLabel("Search papers")).toHaveValue("");
  await expect(
    page.getByLabel("Publication year", { exact: true }),
  ).toHaveValue("");
  await expect(
    page.getByRole("region", { name: "Search interpretation" }),
  ).toHaveCount(0);
  await expect(page.locator(".paper-row")).toHaveCount(5);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.getByLabel("Search method")).toContainText(
    "Natural language",
  );
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth + 1,
    ),
  ).toBe(true);
  await page.screenshot({
    path: `test-results/search-reset-${info.project.name}.png`,
  });
});

test("a late search response cannot restore results after clearing", async ({
  page,
}) => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = false;
  await page.route("**/api/search", async (route) => {
    const response = await route.fetch();
    const payload = await response.json();
    payload.items = payload.items.slice(0, 1);
    payload.total = 1;
    started = true;
    await held;
    await route.fulfill({ json: payload });
  });
  await page.goto("/nichd-pub/");
  await page.getByLabel("Search papers").fill("Test Scientist");
  await page.getByLabel("Search papers").press("Enter");
  await expect.poll(() => started).toBe(true);
  await page.getByRole("button", { name: "Clear search", exact: true }).click();
  await expect(page.locator(".paper-row")).toHaveCount(5);
  const completed = page.waitForResponse((r) =>
    r.url().endsWith("/api/search"),
  );
  release();
  await completed;
  await expect(page.getByLabel("Search papers")).toHaveValue("");
  await expect(
    page.getByRole("region", { name: "Search interpretation" }),
  ).toHaveCount(0);
  await expect(page.locator(".paper-row")).toHaveCount(5);
});

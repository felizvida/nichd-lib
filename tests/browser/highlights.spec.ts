import { test, expect } from "@playwright/test";

test("reader highlights show five dated top-three lists and survive reload", async ({ page }) => {
  await page.goto("/nichd-pub/");
  await page.getByRole("button", { name: "2026 Highlights", exact: true }).click();
  await expect(page.getByRole("heading", { name: "2026 Highlights", exact: true })).toBeVisible();
  await expect(page).toHaveURL(/view=highlights/);
  for (const title of ["Most citations", "Most media mentions", "Most read", "Most want to read", "Most discussed"]) {
    const group = page.getByRole("region", { name: title, exact: true });
    await expect(group.locator("li")).toHaveCount(3);
    await expect(group.locator("a").first()).toHaveAttribute("href", /^https:\/\/doi\.org\/10\./);
  }
  await expect(page.getByRole("region", { name: "Most media mentions", exact: true }).locator(".highlight-count").first()).toContainText("12");
  await page.reload();
  await expect(page.getByRole("heading", { name: "2026 Highlights", exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: `test-results/highlights-${test.info().project.name}.png`, fullPage: true });
});

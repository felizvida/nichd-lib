// Screenshots for design review. Opt in with SCREENSHOTS=1; writes
// docs/ui-v0447-<view>-<project>-<theme>.png against the fixture server.
import { test, expect } from "@playwright/test";

test.skip(!process.env.SCREENSHOTS, "set SCREENSHOTS=1 to record");

for (const theme of ["light", "dark"] as const) {
  test(`screenshots (${theme})`, async ({ page }, info) => {
    test.setTimeout(120_000);
    await page.addInitScript((dark) => {
      localStorage.setItem("nichd-dark", String(dark));
    }, theme === "dark");
    const shot = (name: string) =>
      page.screenshot({
        path: `docs/ui-v0447-${name}-${info.project.name}-${theme}.png`,
        fullPage: false,
      });
    await page.goto("/nichd-pub/");
    await expect(page.locator(".paper-row").first()).toBeVisible();
    await page.waitForTimeout(400);
    await shot("library");
    await page.locator(".paper-title").first().click();
    await expect(page.locator(".reader-dialog")).toBeVisible();
    await page.waitForTimeout(300);
    await shot("reader");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Ask the collection" }).click();
    await expect(page.locator(".research-workspace")).toBeVisible();
    await page.waitForTimeout(300);
    await shot("assistant");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Research atlas" }).click();
    await page.waitForTimeout(1500);
    await shot("atlas-map");
    await page.getByRole("tab", { name: "Coauthor network" }).click();
    await expect(page.locator(".react-flow__node").first()).toBeVisible({
      timeout: 20_000,
    });
    await page.waitForTimeout(600);
    await shot("atlas-coauthors");
    for (const [name, label] of [
      ["people", "People & labs"],
      ["review", "Review"],
      ["collection", "Collection"],
      ["publications", "Recent publications"],
    ] as const) {
      const button = page.getByRole("button", { name: label, exact: true });
      if (!(await button.count())) continue;
      await button.click();
      await page.waitForTimeout(600);
      await shot(name);
    }
  });
}

import { test, expect } from "@playwright/test";

test("filters, searches, views and open papers live in the address and survive reload and back", async ({
  page,
}) => {
  await page.goto("/nichd-pub/");
  await expect(page.locator(".paper-row").first()).toBeVisible();
  expect(new URL(page.url()).search).toBe("");

  // A filter change is reflected and survives a reload.
  await page.getByLabel("Publication year").selectOption("2026");
  await expect
    .poll(() => new URL(page.url()).searchParams.get("year"))
    .toBe("2026");
  await page.reload();
  await expect(page.getByLabel("Publication year")).toHaveValue("2026");
  await expect(page.locator(".paper-row").first()).toBeVisible();

  // Opening a paper adds it to the address; reload reopens it; back closes it.
  await page.locator(".paper-title").first().click();
  await expect(page.locator(".reader-dialog")).toBeVisible();
  const paperId = new URL(page.url()).searchParams.get("paper");
  expect(paperId).toBeTruthy();
  await page.reload();
  await expect(page.locator(".reader-dialog")).toBeVisible();
  await expect(page.locator(".reader-title")).toContainText("Synthetic");
  await page.goBack();
  await expect(page.locator(".reader-dialog")).toBeHidden();
  expect(new URL(page.url()).searchParams.get("paper")).toBeNull();
  expect(new URL(page.url()).searchParams.get("year")).toBe("2026");

  // A submitted search is shareable and undone by back.
  await page.getByLabel("Search method").selectOption("literal");
  await page.getByLabel("Search papers").fill("placental");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await expect(page.getByLabel("Search interpretation")).toBeVisible();
  await expect
    .poll(() => new URL(page.url()).searchParams.get("q"))
    .toBe("placental");
  expect(new URL(page.url()).searchParams.get("mode")).toBe("literal");
  await page.reload();
  await expect(page.getByLabel("Search papers")).toHaveValue("placental");
  await expect(page.getByLabel("Search interpretation")).toBeVisible();
  await expect(page.getByLabel("Search method")).toHaveValue("literal");
  await page.goBack();
  await expect.poll(() => new URL(page.url()).searchParams.get("q")).toBeNull();
  await expect(page.getByLabel("Search interpretation")).toBeHidden();
  await expect(page.locator(".paper-row").first()).toBeVisible();

  // Views and the atlas tab.
  await page.getByRole("button", { name: "Research atlas" }).click();
  await expect
    .poll(() => new URL(page.url()).searchParams.get("view"))
    .toBe("atlas");
  await page.getByRole("tab", { name: "Coauthor network" }).click();
  await expect
    .poll(() => new URL(page.url()).searchParams.get("atlas"))
    .toBe("coauthors");
  await page.goBack();
  await expect(
    page.getByRole("tab", { name: "Collaborator map" }),
  ).toHaveAttribute("aria-selected", "true");
  await page.goBack();
  await expect(page.getByRole("heading", { name: /^Library/ })).toBeVisible();


});

test("a shared link opens the right view, tab and paper directly", async ({
  page,
}) => {
  await page.goto("/nichd-pub/?view=atlas&atlas=coauthors");
  await expect(
    page.getByRole("tab", { name: "Coauthor network" }),
  ).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".react-flow__node").first()).toBeVisible({
    timeout: 20_000,
  });
  await page.goto("/nichd-pub/");
  await page.locator(".paper-title").first().click();
  await expect(page.locator(".reader-dialog")).toBeVisible();
  await expect
    .poll(() => new URL(page.url()).searchParams.get("paper"))
    .toBeTruthy();
  const url = page.url();
  await page.goto("about:blank");
  await page.goto(url);
  await expect(page.locator(".reader-dialog")).toBeVisible();
  // Unknown or malformed values fall back to defaults instead of breaking.
  await page.goto("/nichd-pub/?view=nothing&page=abc&year=20x6&paper=missing");
  await expect(page.getByRole("heading", { name: /^Library/ })).toBeVisible();
  await expect(page.locator(".paper-row").first()).toBeVisible();
  await expect(page.getByRole("alert")).toContainText(/not found|outside/i);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth + 1,
    ),
  ).toBe(true);
});

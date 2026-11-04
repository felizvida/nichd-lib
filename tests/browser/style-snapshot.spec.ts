// Computed-style snapshot for CSS refactors. Opt in with STYLE_SNAPSHOT=1;
// writes test-results/style-snapshot/<project>-<theme>.json so two runs can be
// diffed. Not a pass/fail test of the design.
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";

const SELECTORS = [
  ".sidebar",
  ".brand",
  ".nav-item",
  ".view-title",
  ".page-intro h1",
  ".section-heading > button",
  ".search-bar",
  ".search-bar input",
  ".filters select",
  ".paper-row",
  ".paper-meta",
  ".paper-meta [data-slot=badge]",
  ".paper-title",
  ".paper-authors",
  ".paper-excerpt",
  ".pagination",
  ".author-key summary",
  ".react-flow__node",
  ".person-card",
  ".collection-metrics dd",
  ".collection-panel > summary",
  ".reader-dialog",
  ".reader-title",
  ".research-workspace",
  "[data-slot=tabs-trigger]",
  "[data-slot=button]",
  "[data-slot=badge]",
  "[data-slot=input]",
  ".error-banner",
  ".recharts-bar-rectangle path",
  ".recharts-cartesian-grid line",
];
const PROPERTIES = [
  "font-size",
  "font-family",
  "font-weight",
  "line-height",
  "letter-spacing",
  "color",
  "background-color",
  "border-top-width",
  "border-bottom-width",
  "border-top-color",
  "border-radius",
  "padding",
  "margin",
  "gap",
  "display",
  "width",
  "max-width",
  "height",
  "box-shadow",
];

async function capture(page: Page) {
  return page.evaluate(
    ({ selectors, properties }) => {
      const out: Record<string, unknown> = {};
      for (const selector of selectors) {
        const el = document.querySelector(selector);
        if (!el) continue;
        const style = getComputedStyle(el),
          rect = el.getBoundingClientRect();
        out[selector] = {
          ...Object.fromEntries(
            properties.map((p) => [p, style.getPropertyValue(p)]),
          ),
          rect: [rect.x, rect.y, rect.width, rect.height].map(Math.round),
        };
      }
      // Smallest font among visible text nodes' parents.
      let smallest = Infinity;
      const walker = document.createTreeWalker(document.body, 4);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (!node.textContent?.trim()) continue;
        const el = node.parentElement;
        if (!el || el.closest(".sr-only, svg, script, style")) continue;
        const size = parseFloat(getComputedStyle(el).fontSize);
        if (el.getClientRects().length) smallest = Math.min(smallest, size);
      }
      out.smallestFontPx = smallest;
      return out;
    },
    { selectors: SELECTORS, properties: PROPERTIES },
  );
}

test.skip(!process.env.STYLE_SNAPSHOT, "set STYLE_SNAPSHOT=1 to record");

for (const theme of ["light", "dark"] as const) {
  test(`style snapshot (${theme})`, async ({ page }, info) => {
    test.setTimeout(120_000);
    await page.addInitScript((dark) => {
      localStorage.setItem("nichd-dark", String(dark));
    }, theme === "dark");
    const record: Record<string, unknown> = {};
    await page.goto("/nichd-pub/");
    await expect(page.locator(".paper-row").first()).toBeVisible();
    record.library = await capture(page);
    await page.locator(".author-key summary").click();
    record.libraryKeyOpen = await capture(page);
    await page.locator(".paper-title").first().click();
    await expect(page.locator(".reader-dialog")).toBeVisible();
    await page.getByRole("tab", { name: "Evidence" }).click();
    record.reader = await capture(page);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Ask the collection" }).click();
    await expect(page.locator(".research-workspace")).toBeVisible();
    record.assistant = await capture(page);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Research atlas" }).click();
    await page.getByRole("tab", { name: "Coauthor network" }).click();
    await expect(page.locator(".react-flow__node").first()).toBeVisible({
      timeout: 20_000,
    });
    record.coauthors = await capture(page);
    for (const view of ["People & labs", "Review", "Collection"]) {
      const button = page.getByRole("button", { name: view, exact: true });
      if (!(await button.count())) continue;
      await button.click();
      await page.waitForTimeout(500);
      record[view] = await capture(page);
    }
    await page.getByRole("button", { name: "Recent publications" }).click();
    await page.waitForTimeout(500);
    record.publications = await capture(page);
    mkdirSync("test-results/style-snapshot", { recursive: true });
    writeFileSync(
      `test-results/style-snapshot/${info.project.name}-${theme}.json`,
      JSON.stringify(record, null, 1),
    );
  });
}

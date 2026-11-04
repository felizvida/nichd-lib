// Prints the smallest visible font size recorded by the style snapshot.
import { readFileSync } from "node:fs";
for (const name of ["desktop-light", "mobile-light", "desktop-dark"]) {
  const snap = JSON.parse(
    readFileSync(`test-results/style-snapshot/${name}.json`, "utf8"),
  );
  const parts = [];
  for (const [view, data] of Object.entries(snap))
    parts.push(`${view}=${data.smallestFontPx}`);
  console.log(name, parts.join(" "));
}

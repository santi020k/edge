import assert from "node:assert/strict";
import { test } from "node:test";
import { createSatteriMarkdownProcessor } from "@astrojs/markdown-satteri";
import { scrollableTables } from "../src/lib/scrollable-tables.mjs";

test("table landmarks stay unique across repeated headings and start over in each guide", async () => {
  const processor = await createSatteriMarkdownProcessor({ hastPlugins: [() => scrollableTables()] });
  const table = "| Item |\n| --- |\n| Result |";
  const markdown = [table, "## Rate limits", table, table, "## Costs", table, "### Rate  **limits**", table];
  const { code } = await processor.render(markdown.join("\n\n"));
  assert.deepEqual(
    Array.from(code.matchAll(/aria-label="([^"]+)"/gu), (match) => match[1]),
    ["Table 1", "Rate limits (table)", "Rate limits (table 2)", "Costs (table)", "Rate limits (table 3)"],
  );
  assert.equal(code.match(/role="region" tabindex="0"/gu)?.length, 5);
  const next = await processor.render(`## Rate limits\n\n${table}`);
  assert.ok(next.code.includes('aria-label="Rate limits (table)"'));
});

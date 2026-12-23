import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { createSatteriMarkdownProcessor } from "@astrojs/markdown-satteri";
import { omitReadmeBanner } from "./readme-banner.mjs";

test("package pages leave out the README banner and keep other HTML", async () => {
  const processor = await createSatteriMarkdownProcessor({ hastPlugins: [omitReadmeBanner] });
  const readme = await readFile(new URL("../../../packages/edge-testing/README.md", import.meta.url), "utf8");
  assert.match(readme, /docs\/assets\/readme\//u);
  const { code } = await processor.render(`${readme}\n\n<p align="center">Kept</p>\n`);
  assert.doesNotMatch(code, /<picture>|raw\.githubusercontent\.com/u);
  assert.match(code, /@santi020k\/edge-testing/u);
  assert.match(code, /<p align="center">Kept<\/p>/u);
});

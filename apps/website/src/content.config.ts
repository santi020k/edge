import { defineCollection } from "astro:content";
import { glob } from "astro/loaders";

// Package pages render the guides that ship in the npm packages, so the site and npm always show the same text:
// packages/edge/docs/<area>.md for each @santi020k/edge subpath, and the @santi020k/edge-testing README.
const packageDocs = defineCollection({
  loader: glob({
    base: "../../packages",
    generateId: ({ entry }) =>
      entry === "edge-testing/README.md" ? "testing" : (entry.split("/").pop()?.replace(/\.md$/u, "") ?? entry),
    pattern: ["edge/docs/*.md", "edge-testing/README.md"],
  }),
});

export const collections = { packageDocs };

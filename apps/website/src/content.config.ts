import { defineCollection } from "astro:content";
import { glob } from "astro/loaders";

// Package pages render each package README, so the site and npm always show the same documentation.
const packageDocs = defineCollection({
  loader: glob({
    base: "../../packages",
    generateId: ({ entry }) => entry.split("/")[0] ?? entry,
    pattern: "*/README.md",
  }),
});

export const collections = { packageDocs };

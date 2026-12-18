import { satteri } from "@astrojs/markdown-satteri";
import sitemap from "@astrojs/sitemap";
import { defineConfig } from "astro/config";
import { scrollableTables } from "./src/lib/scrollable-tables.mjs";

export default defineConfig({
  integrations: [sitemap()],
  markdown: {
    // Package pages render each package README. The plugin is a factory, so each document starts a fresh count.
    processor: satteri({ hastPlugins: [() => scrollableTables()] }),
    // Code blocks follow the site's light and dark theme.
    shikiConfig: { defaultColor: false, themes: { dark: "github-dark-default", light: "github-light-default" } },
  },
  output: "static",
  site: "https://edge.santi020k.com",
  trailingSlash: "always",
  vite: {
    build: {
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [{ name: "lumen-phone-flags", test: /phone-flags\.generated\.js$/u }],
          },
        },
      },
    },
  },
});

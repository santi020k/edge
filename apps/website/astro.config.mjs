import { satteri } from "@astrojs/markdown-satteri";
import sitemap from "@astrojs/sitemap";
import { santiSite, scrollableTables } from "@santi020k/site/astro";
import { defineConfig } from "astro/config";
import { omitReadmeBanner } from "./scripts/readme-banner.mjs";

export default defineConfig({
  integrations: [sitemap(), santiSite()],
  markdown: {
    // Package pages render each package README. The plugin is a factory, so each document starts a fresh count.
    processor: satteri({ hastPlugins: [omitReadmeBanner, () => scrollableTables()] }),
    // Code blocks follow the site's light and dark theme.
    shikiConfig: { defaultColor: false, themes: { dark: "github-dark-default", light: "github-light-default" } },
  },
  output: "static",
  site: "https://edge.santi020k.com",
  trailingSlash: "always",
});

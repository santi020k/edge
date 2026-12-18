import sitemap from "@astrojs/sitemap";
import { defineConfig } from "astro/config";

export default defineConfig({
  integrations: [sitemap()],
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

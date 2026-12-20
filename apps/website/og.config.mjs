import { readFileSync } from "node:fs";
import { definePresetConfig } from "@santi020k/og/presets";
import { edgePackages } from "./src/lib/packages.ts";
import {
  boundariesPage,
  edgeSite,
  homePage,
  packagePage,
  packagesPage,
  quickstartPage,
  siteName,
} from "./src/lib/seo.ts";

// Every package shares one version, so the badge follows the released one.
const packageManifest = "../../packages/edge/package.json";
const { version } = JSON.parse(readFileSync(new URL(packageManifest, import.meta.url), "utf8"));

export default definePresetConfig({
  cache: {
    sourceRoot: "../..",
    sources: ["og.config.mjs", packageManifest, "public/favicon.svg", "src/lib/packages.ts", "src/lib/seo.ts"],
  },
  cards: [
    edgeSite.card(homePage, {
      data: ({ title }) => ({
        badge: `v${version} · MIT`,
        description: "Shared Cloudflare Workers and Hono policy primitives. Every application owns its own state.",
        eyebrow: "Cloudflare Workers · Hono · D1 · R2",
        title,
        variant: "product",
      }),
    }),
    edgeSite.card(quickstartPage, {
      data: ({ description, title }) => ({ badge: "Quickstart", description, title, variant: "docs" }),
    }),
    edgeSite.card(packagesPage, {
      data: ({ description, title }) => ({ badge: "8 modules", description, title, variant: "docs" }),
    }),
    edgeSite.card(boundariesPage, {
      data: ({ description, title }) => ({ badge: "Security model", description, title, variant: "docs" }),
    }),
    ...edgePackages.map((pkg) =>
      edgeSite.card(packagePage(pkg), {
        data: ({ description, title }) => ({ badge: pkg.tag, description, title, variant: "docs" }),
      }),
    ),
  ],
  clean: true,
  outputDirectory: "public/og",
  preset: {
    brand: {
      domain: "edge.santi020k.com",
      logo: "public/favicon.svg",
      name: siteName,
    },
    decoration: (_data, _context, { accent, theme }) => `
      <g transform="translate(790 160)">
        <rect width="330" height="340" rx="40" fill="${accent}" opacity="0.11"/>
        <g fill="none" stroke="${accent}" stroke-width="2.5" stroke-dasharray="6 7" opacity="0.58">
          <path d="M126 126 92 98"/>
          <path d="m204 126 34-28"/>
          <path d="m126 214-34 28"/>
          <path d="m204 214 34 28"/>
        </g>
        <g font-family="Inter" font-size="10" font-weight="700" letter-spacing="1.0">
          <g transform="translate(14 22)">
            <rect width="134" height="82" rx="16" fill="${theme.panel}" stroke="${accent}" stroke-opacity="0.32"/>
            <text x="14" y="34" fill="${theme.foreground}">EDGE CORE</text>
            <text x="14" y="58" fill="${theme.muted}" font-size="8">PREFLIGHT · CORS</text>
          </g>
          <g transform="translate(182 22)">
            <rect width="134" height="82" rx="16" fill="${theme.panel}" stroke="${accent}" stroke-opacity="0.32"/>
            <text x="14" y="34" fill="${theme.foreground}">EDGE GUARD</text>
            <text x="14" y="58" fill="${theme.muted}" font-size="8">HMAC · TURNSTILE</text>
          </g>
          <g transform="translate(14 236)">
            <rect width="134" height="82" rx="16" fill="${theme.panel}" stroke="${accent}" stroke-opacity="0.32"/>
            <text x="14" y="34" fill="${theme.foreground}">R2 · APPLE</text>
            <text x="14" y="58" fill="${theme.muted}" font-size="8">MEDIA · JWS · APNS</text>
          </g>
          <g transform="translate(182 236)">
            <rect width="134" height="82" rx="16" fill="${theme.panel}" stroke="${accent}" stroke-opacity="0.32"/>
            <text x="14" y="34" fill="${theme.foreground}">BILLING D1</text>
            <text x="14" y="58" fill="${theme.muted}" font-size="8">WEBHOOKS · LEDGER</text>
          </g>
        </g>
        <rect x="115" y="120" width="100" height="100" rx="24" fill="#11223a" stroke="${accent}" stroke-width="3"/>
        <path fill="#f4f3ee" transform="translate(131 136) scale(1.2)" d="M9 21V15A6 6 0 0 1 15 9H44L38 17H18V21ZM47 35V41A6 6 0 0 1 41 47H12L18 39H38V35Z"/>
        <path fill="#ffae66" transform="translate(131 136) scale(1.2)" d="M28 19L37 28L28 37L19 28Z"/>
      </g>`,
    theme: {
      accent: "#1c4e8a",
      background: "#f6f4ef",
      foreground: "#141d2b",
      muted: "#42536b",
      panel: "#fcfbf8",
    },
    variant: "product",
  },
  routeManifest: {
    cacheBust: true,
    publicPath: "/og",
  },
});

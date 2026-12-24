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

const modules = edgePackages.filter(({ slug }) => slug !== "testing").map(({ slug }) => slug);
const fixtures = ["D1", "R2", "KV", "DO", "fetch", "JWKS", "push", "clock"];

/**
 * Copy on the left and eight tiles on the right, large enough to read in a link preview. A module card highlights
 * its own tile.
 */
function tiles({ accent, copy, data, text, theme }) {
  const labels = data.module === "testing" ? fixtures : modules.map((name) => `/${name}`);
  const cells = labels.map((label, index) => {
    const active = label === `/${data.module}`;
    const x = 805 + (index % 2) * 155;
    const y = 185 + Math.floor(index / 2) * 80;
    return `<rect x="${x}" y="${y}" width="145" height="70" rx="16" fill="${active ? "#11223a" : theme.panel}" stroke="${accent}" stroke-opacity="${active ? 1 : 0.32}"/>
      <path d="M${x + 24} ${y + 27}l8 8l-8 8l-8-8Z" fill="${active ? "#ffae66" : accent}" fill-opacity="${active ? 1 : 0.45}"/>
      ${text(label, { color: active ? "#f4f3ee" : theme.foreground, size: 24, weight: 700, x: x + 43, y: y + 43 })}`;
  });
  return `${copy({ bottom: 550, top: 130, width: 640, x: 72 })}
    <rect x="790" y="170" width="330" height="340" rx="28" fill="${accent}" opacity="0.11"/>
    ${cells.join("")}`;
}

export default definePresetConfig({
  cache: {
    sourceRoot: "../..",
    sources: ["og.config.mjs", packageManifest, "public/favicon.svg", "src/lib/packages.ts", "src/lib/seo.ts"],
  },
  cards: [
    edgeSite.card(homePage, {
      data: ({ title }) => ({
        badge: `v${version} · MIT`,
        description: "Rate limits, upload checks and webhook handling for Hono. Every app keeps its own data.",
        title,
        layout: "tiles",
      }),
    }),
    edgeSite.card(quickstartPage, {
      data: () => ({
        badge: "Guide",
        description: "A Hono Worker with a checked env, rate limits, verified webhooks and real tests.",
        title: "Cloudflare Workers quickstart",
        layout: "tiles",
      }),
    }),
    edgeSite.card(packagesPage, {
      data: ({ title }) => ({
        badge: "Reference",
        description: "Eight Worker modules and a test kit that share one version.",
        title,
        layout: "tiles",
      }),
    }),
    edgeSite.card(boundariesPage, {
      data: ({ title }) => ({
        badge: "Security model",
        description: "What Edge handles, and what every application keeps to itself.",
        title,
        layout: "tiles",
      }),
    }),
    ...edgePackages.map((pkg) =>
      edgeSite.card(packagePage(pkg), {
        data: () => ({
          badge: pkg.tag,
          description: pkg.card,
          module: pkg.slug,
          title: pkg.name.replace("@santi020k/", ""),
          layout: "tiles",
        }),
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
    layouts: { tiles: { pattern: "grid", render: tiles } },
    theme: {
      accent: "#1c4e8a",
      background: "#f6f4ef",
      foreground: "#141d2b",
      muted: "#42536b",
      panel: "#fcfbf8",
    },
  },
  routeManifest: {
    cacheBust: true,
    publicPath: "/og",
  },
});

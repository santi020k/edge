import type { PageMetadata } from "@santi020k/og/metadata";
import type { APIRoute } from "astro";
import { edgePackages } from "../lib/packages";
import { boundariesPage, edgeSite, homePage, packagePage, packagesPage, quickstartPage, siteName } from "../lib/seo";

function link(page: PageMetadata) {
  return `- [${page.title}](${edgeSite.resolve(page).canonical}): ${page.description}`;
}

export const GET: APIRoute = () => {
  const index = [
    `# ${siteName}`,
    "",
    "> Edge provides shared modules for Hono on Cloudflare Workers and local test fixtures for Node.js.",
    "",
    "## Documentation",
    "",
    ...[homePage, quickstartPage, packagesPage, boundariesPage].map(link),
    "",
    "## Package guides",
    "",
    ...edgePackages.map((pkg) => link(packagePage(pkg))),
    "",
  ];
  return new Response(index.join("\n"), { headers: { "Content-Type": "text/plain; charset=utf-8" } });
};

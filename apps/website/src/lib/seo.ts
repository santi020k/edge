import { composeJsonLd, defineSchema, webPageSchema, webSiteSchema } from "@santi020k/og/schema";
import { defineSite } from "@santi020k/og/site";
import { type EdgePackageSummary, edgePackages, packageVersion } from "./packages.ts";

export const siteName = "Edge by santi020k";
const siteUrl = "https://edge.santi020k.com";
export const repositoryUrl = "https://github.com/santi020k/edge";

const homeDescription =
  "Shared Cloudflare Workers, Hono, D1, R2, Apple, and billing policy primitives where every application owns its own state.";
const quickstartDescription =
  "Build a Hono Cloudflare Worker with environment preflight, a schema-aware health route, HMAC rate limits, verified webhooks, and migration-backed tests.";
const packagesDescription =
  "Seven focused ESM packages covering Cloudflare Workers core middleware, abuse guards, email, R2 media, Apple JWS/APNs, billing, and SQLite-backed D1 testing.";
const boundariesDescription =
  "Security boundaries, HMAC identifier hashing, constant-time webhook checks, and additive D1 migrations for isolated Worker deployments.";

export const edgeSite = defineSite({
  defaults: {
    authors: ["Santiago Molina"],
    keywords: ["Cloudflare Workers", "Hono", "D1", "R2", "rate limit", "billing webhooks", "APNs"],
    locale: "en_US",
    robots: {
      follow: true,
      index: true,
      maxImagePreview: "large",
      maxSnippet: -1,
      maxVideoPreview: -1,
    },
    twitter: { card: "summary_large_image" },
    type: "website",
  },
  locale: "en_US",
  publicImagePath: "/og",
  siteName,
  siteUrl,
  titleTemplate: `%s · ${siteName}`,
});

export const homePage = edgeSite.page({
  description: homeDescription,
  image: {
    alt: `${siteName} — shared edge policy with application-owned state`,
    height: 630,
    output: "home.webp",
    width: 1200,
  },
  pathname: "/",
  schemaTypes: ["WebSite", "SoftwareSourceCode"],
  title: "Shared edge policy for Cloudflare Workers",
});

export const quickstartPage = edgeSite.page({
  description: quickstartDescription,
  image: {
    alt: `${siteName} — Cloudflare Workers and Hono quickstart`,
    height: 630,
    output: "quickstart.webp",
    width: 1200,
  },
  pathname: "/quickstart/",
  schemaTypes: ["WebPage"],
  title: "Quickstart",
});

export const packagesPage = edgeSite.page({
  description: packagesDescription,
  image: {
    alt: `${siteName} — seven modular edge packages`,
    height: 630,
    output: "packages.webp",
    width: 1200,
  },
  pathname: "/packages/",
  schemaTypes: ["WebPage"],
  title: "Packages",
});

export const boundariesPage = edgeSite.page({
  description: boundariesDescription,
  image: {
    alt: `${siteName} — security boundaries and isolated state`,
    height: 630,
    output: "boundaries.webp",
    width: 1200,
  },
  pathname: "/boundaries/",
  schemaTypes: ["WebPage"],
  title: "Security boundaries",
});

const packagePages = new Map(
  edgePackages.map((pkg) => [
    pkg.slug,
    edgeSite.page({
      description: pkg.description,
      image: {
        alt: `${pkg.name} — ${pkg.tag.toLowerCase()} package for Cloudflare Workers`,
        height: 630,
        output: `package-${pkg.slug}.webp`,
        width: 1200,
      },
      pathname: `/packages/${pkg.slug}/`,
      schemaTypes: ["WebPage", "SoftwareSourceCode"],
      title: pkg.name,
    }),
  ]),
);

export function packagePage(pkg: EdgePackageSummary) {
  const page = packagePages.get(pkg.slug);
  if (!page) {
    throw new Error(`No page metadata for ${pkg.name}`);
  }
  return page;
}

export const notFoundPage = edgeSite.page({
  description: "The requested Edge documentation page could not be found.",
  pathname: "/404.html",
  robots: { follow: false, index: false },
  title: "Page not found",
});

const author = defineSchema({
  "@id": "https://santi020k.com/#person",
  "@type": "Person",
  name: "Santiago Molina",
  url: "https://santi020k.com",
});

export const homeStructuredData = composeJsonLd(
  webSiteSchema({
    description: homeDescription,
    id: `${siteUrl}/#website`,
    inLanguage: "en",
    name: siteName,
    publisher: author,
    url: siteUrl,
  }),
  defineSchema({
    "@id": `${siteUrl}/#software`,
    "@type": "SoftwareSourceCode",
    author,
    codeRepository: repositoryUrl,
    description: homeDescription,
    image: `${siteUrl}/og/home.webp`,
    license: `${repositoryUrl}/blob/main/LICENSE`,
    name: "@santi020k/edge-core",
    programmingLanguage: "TypeScript",
    runtimePlatform: "Cloudflare Workers",
    sameAs: [repositoryUrl, "https://www.npmjs.com/package/@santi020k/edge-core"],
    url: siteUrl,
  }),
);

export const quickstartStructuredData = composeJsonLd(
  webPageSchema({
    description: quickstartDescription,
    id: `${siteUrl}/quickstart/#webpage`,
    inLanguage: "en",
    name: "Quickstart",
    url: `${siteUrl}/quickstart/`,
  }),
  author,
);

export const packagesStructuredData = composeJsonLd(
  webPageSchema({
    description: packagesDescription,
    id: `${siteUrl}/packages/#webpage`,
    inLanguage: "en",
    name: "Packages",
    url: `${siteUrl}/packages/`,
  }),
  author,
);

export const boundariesStructuredData = composeJsonLd(
  webPageSchema({
    description: boundariesDescription,
    id: `${siteUrl}/boundaries/#webpage`,
    inLanguage: "en",
    name: "Security boundaries",
    url: `${siteUrl}/boundaries/`,
  }),
  author,
);

export function packageStructuredData(pkg: EdgePackageSummary) {
  const url = `${siteUrl}/packages/${pkg.slug}/`;
  return composeJsonLd(
    webPageSchema({
      description: pkg.description,
      id: `${url}#webpage`,
      inLanguage: "en",
      name: pkg.name,
      url,
    }),
    defineSchema({
      "@id": `${url}#software`,
      "@type": "SoftwareSourceCode",
      author,
      codeRepository: `${repositoryUrl}/tree/main/packages/${pkg.slug}`,
      description: pkg.description,
      license: `${repositoryUrl}/blob/main/LICENSE`,
      name: pkg.name,
      programmingLanguage: "TypeScript",
      runtimePlatform: pkg.runtime === "Node 22+ test runtime" ? "Node.js" : "Cloudflare Workers",
      sameAs: [`https://www.npmjs.com/package/${pkg.name}`],
      url,
      version: packageVersion,
    }),
  );
}

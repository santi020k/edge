import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import routeManifest from "../public/og/manifest.json" with { type: "json" };
import { edgePackages, packageVersion } from "../src/lib/packages";

const toggleTheme = async (page: Page) => {
  const menu = page.getByRole("button", { name: "Menu", exact: true });
  const collapsed = await menu.isVisible();
  if (collapsed) {
    await menu.click();
    await expect(page.getByRole("button", { name: "Close menu", exact: true })).toBeVisible();
  }
  await page.getByRole("button", { name: "Toggle color theme" }).click();
  if (collapsed) {
    await page.getByRole("button", { name: "Close menu", exact: true }).click();
    await expect(page.getByRole("button", { name: "Close menu", exact: true })).toBeHidden();
  }
};

test("renders home page, metadata, package suite, and keyboard install tabs", async ({ page }) => {
  await page.goto("/");

  await expect(page).toHaveTitle("Shared edge policy for Cloudflare Workers · Edge by santi020k");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Shared edge policy. App-owned state.");
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", "https://edge.santi020k.com/");
  await expect(page.locator('link[rel="icon"]')).toHaveAttribute("href", "/favicon.svg");

  const homeImage = routeManifest.routes["/"].images.find(({ primary }) => primary);
  expect(homeImage).toBeDefined();
  await expect(page.locator('meta[property="og:image"]')).toHaveAttribute(
    "content",
    new URL(homeImage?.url ?? "", "https://edge.santi020k.com").href,
  );
  await expect(page.locator('meta[name="twitter:card"]')).toHaveAttribute("content", "summary_large_image");

  const jsonLd = await page.locator('script[type="application/ld+json"]').textContent();
  expect(jsonLd).toContain("SoftwareSourceCode");

  const tablist = page.getByRole("tablist", { name: "Package installation commands" });
  const npm = tablist.getByRole("tab", { name: "npm" });
  const local = tablist.getByRole("tab", { name: "Local build" });
  const installPanel = page.locator('[role="tabpanel"]:visible').filter({ hasText: "npm install @santi020k/edge" });
  await expect(installPanel).toContainText("npm install @santi020k/edge hono@4");
  await npm.focus();
  await page.keyboard.press("ArrowRight");
  await expect(local).toBeFocused();
  await expect(page.getByText(`cp ../edge/dist/${packageVersion}/*.tgz`, { exact: false })).toBeVisible();
});

test("maps every module to its npm package and keeps the local install option", async ({ page }) => {
  for (const { slug } of edgePackages) {
    const response = await page.request.get(`/packages/${slug}/`);
    expect(response.ok()).toBeTruthy();
    const html = await response.text();
    const name = slug === "testing" ? "edge-testing" : "edge";
    expect(html).toContain('href="/quickstart/#install"');
    expect(html).toContain(`href="https://www.npmjs.com/package/@santi020k/${name}"`);
  }
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto("/quickstart/#install");
  await expect(page.locator("h2#install")).toBeVisible();
  const npm = page.locator('[role="tabpanel"]:visible').filter({ hasText: "npm install @santi020k/edge" });
  await expect(npm).toContainText("npm install -D @santi020k/edge-testing");
  expect(await npm.locator("pre").evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  await page.getByRole("tab", { name: "Local build" }).click();
  const local = page.locator('[role="tabpanel"]:visible').filter({ hasText: "pnpm run pack:local" });
  await expect(local.locator("pre")).toBeVisible();
  expect(await local.locator("pre").evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  for (const name of ["edge", "edge-testing"]) {
    await expect(local).toContainText(`santi020k-${name}.tgz`);
  }
});

function collectErrors(page: Page) {
  const consoleErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(`${page.url()}: ${message.text()}`);
  });
  page.on("pageerror", (error) => consoleErrors.push(`${page.url()}: ${error.message}`));
  return consoleErrors;
}

for (const colorScheme of ["light", "dark"] as const) {
  test(`the header, artwork and manifest match the favicon in ${colorScheme} mode`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await page.goto("/");
    await expect(page.locator("html")).toHaveAttribute("data-theme", colorScheme);
    await expect(page.locator('link[rel="icon"]')).toHaveAttribute("href", "/favicon.svg");
    await expect(page.locator('link[rel="manifest"]')).toHaveAttribute("href", "/site.webmanifest");

    const favicon = await page.request.get("/favicon.svg");
    const mark = await page.evaluate(
      (svg) => {
        const icon = new DOMParser().parseFromString(svg, "image/svg+xml");
        return {
          paths: Array.from(icon.querySelectorAll("path"), (path) => [
            path.getAttribute("d"),
            path.getAttribute("fill"),
          ]),
          tile: icon.querySelector("#tile")?.getAttribute("fill"),
        };
      },
      await favicon.text(),
    );
    expect(mark.paths).toHaveLength(2);
    expect(mark.tile).toMatch(/^#[0-9a-f]{6}$/iu);
    const manifest = await page.request.get("/site.webmanifest");
    expect(await manifest.json()).toMatchObject({ theme_color: mark.tile });
    for (const svg of [page.locator(".masthead-brand svg"), page.locator(".hero-art")]) {
      await expect(svg).toBeVisible();
      expect(await svg.locator("rect").first().getAttribute("fill")).toBe(mark.tile);
      const paths = await svg
        .locator("path[fill]")
        .evaluateAll((nodes) => nodes.map((path) => [path.getAttribute("d"), path.getAttribute("fill")]));
      expect(paths).toEqual(mark.paths);
    }
  });
}

const packageRoutes = edgePackages.map(({ slug }) => `/packages/${slug}/`);
for (const route of ["/", "/quickstart/", "/packages/", "/boundaries/", ...packageRoutes]) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`${route} passes accessibility and layout checks in ${colorScheme} mode`, async ({ page }) => {
      const consoleErrors = collectErrors(page);
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      const response = await page.goto(route);
      expect(response?.status()).toBe(200);
      await expect(page.locator("html")).toHaveAttribute("data-theme", colorScheme);
      const hasOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      );
      expect(hasOverflow, `Horizontal overflow detected on ${route}`).toBe(false);

      const results = await new AxeBuilder({ page }).analyze();
      expect(results.violations, `Accessibility violations on ${route}`).toEqual([]);
      expect(consoleErrors, `Script errors on ${route}`).toEqual([]);
    });
  }
}

test("switches themes and remembers the selection on the next page", async ({ page }) => {
  const consoleErrors = collectErrors(page);
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await page.goto("/");
  const html = page.locator("html");
  await expect(html).toHaveAttribute("data-theme", "light");
  await toggleTheme(page);
  await expect(html).toHaveAttribute("data-theme", "dark");
  await page.goto("/quickstart/");
  await expect(html).toHaveAttribute("data-theme", "dark");
  await toggleTheme(page);
  await expect(html).toHaveAttribute("data-theme", "light");
  expect(consoleErrors, "Script errors while switching themes").toEqual([]);
});

for (const { directory, slug, sourcePath } of [
  { directory: "edge", slug: "guard", sourcePath: "edge/src/guard" },
  { directory: "edge-testing", slug: "testing", sourcePath: "edge-testing" },
]) {
  test(`links the ${slug} guide and its metadata to the package source`, async ({ page }) => {
    await page.goto(`/packages/${slug}/`);
    const source = `https://github.com/santi020k/edge/tree/main/packages/${sourcePath}`;
    const changelog = `https://github.com/santi020k/edge/blob/main/packages/${directory}/CHANGELOG.md`;
    const links = page.locator(".package-links");
    await expect(links.getByRole("link", { name: "Source" })).toHaveAttribute("href", source);
    await expect(links.getByRole("link", { name: "Changelog" })).toHaveAttribute("href", changelog);
    const metadata = JSON.parse((await page.locator('script[type="application/ld+json"]').textContent()) ?? "null");
    expect(metadata["@graph"]).toContainEqual(
      expect.objectContaining({
        "@type": "SoftwareSourceCode",
        codeRepository: source,
        subjectOf: expect.objectContaining({ url: changelog }),
      }),
    );
  });
}

test("keeps long exports and guide navigation inside a narrow phone", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  for (const route of ["/quickstart/", "/packages/", "/packages/r2/"]) {
    await page.goto(route);
    await page.evaluate(() => document.fonts.ready);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, route).toBeLessThanOrEqual(1);
  }
  const pager = page.getByRole("navigation", { name: "More packages" });
  await expect(pager.getByRole("link")).toHaveCount(2);
  await pager.scrollIntoViewIfNeeded();
  for (const link of await pager.getByRole("link").all()) await expect(link).toBeInViewport({ ratio: 1 });
});

test("keeps the back to top button on screen and out of the page flow", async ({ page }) => {
  await page.goto("/packages/");
  const button = page.locator(".site-back-to-top");
  await expect(button).toBeHidden();
  const gap = await page
    .locator(".site-footer")
    .evaluate((footer) => document.documentElement.scrollHeight - (footer.getBoundingClientRect().bottom + scrollY));
  expect(gap, "Empty strip below the footer").toBeLessThanOrEqual(1);

  await page.evaluate(() => scrollTo(0, 1200));
  await expect(button).toBeInViewport({ ratio: 1 });
  await expect(button).toHaveAccessibleName("Back to top");
  const icon = await button.locator("svg").boundingBox();
  expect(icon?.width, "The arrow stays visible when phones hide the label").toBeGreaterThan(8);

  await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
  // Scrolling is animated, so wait for the end before measuring positions.
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollHeight - innerHeight - scrollY))
    .toBeLessThan(1);
  const credits = await page.locator(".footer-bottom").boundingBox();
  const box = await button.boundingBox();
  expect((credits?.y ?? 0) + (credits?.height ?? 0), "Footer lines under the button").toBeLessThanOrEqual(box?.y ?? 0);
  await button.click();
  await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
});

test("opens each package guide from the package index", async ({ page }) => {
  await page.goto("/packages/");

  for (const pkg of edgePackages) {
    await expect(page.getByRole("link", { exact: true, name: pkg.name })).toHaveAttribute(
      "href",
      `/packages/${pkg.slug}/`,
    );
  }

  await page.getByRole("link", { exact: true, name: "@santi020k/edge/guard" }).click();
  await expect(page).toHaveURL(/\/packages\/guard\/$/u);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("@santi020k/edge/guard");
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
    "href",
    "https://edge.santi020k.com/packages/guard/",
  );
  await expect(page.getByRole("navigation", { name: "Breadcrumb" })).toContainText("Packages");
  await expect(page.getByRole("heading", { level: 2, name: "Install" })).toBeVisible();

  // The outline is a desktop sidebar; small screens read the guide top to bottom.
  const outline = page.getByRole("navigation", { name: "On this page" });
  if (await outline.isVisible()) {
    await outline.getByRole("link", { name: "Choosing a rate-limit store" }).click();
    await expect(page).toHaveURL(/#choosing-a-rate-limit-store$/u);
  }

  await page.getByRole("link", { name: /Next\s*@santi020k\/edge\/email/u }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("@santi020k/edge/email");
});

test("serves branded 404 page with noindex", async ({ page }) => {
  const response = await page.goto("/does-not-exist/");
  expect(response?.status()).toBe(404);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Page not found");
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/u);
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`the skip link is readable when it has focus in ${colorScheme} mode`, async ({ page }) => {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await page.goto("/");
    const link = page.locator('[data-slot="skip-link"]');
    await link.focus();
    await expect(link).toBeInViewport();
    // axe reports text in the color of its background as incomplete, not as a violation, so require a pass.
    const { passes } = await new AxeBuilder({ page })
      .include('[data-slot="skip-link"]')
      .withRules(["color-contrast"])
      .analyze();
    expect(passes.map(({ id }) => id)).toContain("color-contrast");
  });
}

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
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Shared edge policy. Application-owned state.");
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
  const pnpmTab = tablist.getByRole("tab", { name: "pnpm" });
  const npmTab = tablist.getByRole("tab", { name: "npm", exact: true });
  await pnpmTab.focus();
  await page.keyboard.press("ArrowRight");
  await expect(npmTab).toBeFocused();
  await expect(page.getByText(`npm install @santi020k/edge-core@${packageVersion}`, { exact: false })).toBeVisible();
});

test("navigates docs routes, switches themes, and passes axe-core without overflow", async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(`${page.url()}: ${message.text()}`);
  });
  page.on("pageerror", (error) => consoleErrors.push(`${page.url()}: ${error.message}`));
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });

  const packageRoutes = edgePackages.map(({ slug }) => `/packages/${slug}/`);
  for (const route of ["/", "/quickstart/", "/packages/", "/boundaries/", ...packageRoutes]) {
    await page.goto(route);
    const hasOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    );
    expect(hasOverflow, `Horizontal overflow detected on ${route}`).toBe(false);

    const results = await new AxeBuilder({ page }).analyze();
    expect(results.violations, `Accessibility violations on ${route}`).toEqual([]);
  }

  await page.goto("/");
  const initialTheme = await page.evaluate(() => document.documentElement.dataset.theme);
  await toggleTheme(page);
  const toggledTheme = await page.evaluate(() => document.documentElement.dataset.theme);
  expect(toggledTheme).not.toBe(initialTheme);

  const darkResults = await new AxeBuilder({ page }).analyze();
  expect(darkResults.violations).toEqual([]);
  expect(consoleErrors, "Script errors while browsing the docs").toEqual([]);
});

test("opens each package guide from the package index", async ({ page }) => {
  await page.goto("/packages/");

  for (const pkg of edgePackages) {
    await expect(page.getByRole("link", { exact: true, name: pkg.name })).toHaveAttribute(
      "href",
      `/packages/${pkg.slug}/`,
    );
  }

  await page.getByRole("link", { exact: true, name: "@santi020k/edge-guard" }).click();
  await expect(page).toHaveURL(/\/packages\/edge-guard\/$/u);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("@santi020k/edge-guard");
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
    "href",
    "https://edge.santi020k.com/packages/edge-guard/",
  );
  await expect(page.getByRole("navigation", { name: "Breadcrumb" })).toContainText("Packages");
  await expect(page.getByRole("heading", { level: 2, name: "Install" })).toBeVisible();

  // The outline is a desktop sidebar; small screens read the guide top to bottom.
  const outline = page.getByRole("navigation", { name: "On this page" });
  if (await outline.isVisible()) {
    await outline.getByRole("link", { name: "Choosing a rate-limit store" }).click();
    await expect(page).toHaveURL(/#choosing-a-rate-limit-store$/u);
  }

  await page.getByRole("link", { name: /Next\s*@santi020k\/edge-email/u }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("@santi020k/edge-email");
});

test("serves branded 404 page with noindex", async ({ page }) => {
  const response = await page.goto("/does-not-exist/");
  expect(response?.status()).toBe(404);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Page not found");
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/u);
});

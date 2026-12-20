import { expect, test } from "@playwright/test";
import { edgePackages } from "../src/lib/packages";

test("llms.txt links to every guide and documentation page using canonical URLs", async ({ request }) => {
  const response = await request.get("/llms.txt");
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toMatch(/^text\/plain\b/u);
  const body = await response.text();
  expect(body).toContain("# Edge by santi020k\n");
  expect(body).toContain("## Package guides\n");
  const paths = [
    "/",
    "/quickstart/",
    "/packages/",
    "/boundaries/",
    ...edgePackages.map(({ slug }) => `/packages/${slug}/`),
  ];
  const links = Array.from(body.matchAll(/^- \[[^\]]+\]\(([^)]+)\)/gmu), (match) => match[1]);
  expect(links.sort()).toEqual(paths.map((path) => `https://edge.santi020k.com${path}`).sort());
});

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFile, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = process.cwd();
const dependencies = join(root, "packages/edge/node_modules");
const directory = await mkdtemp(join(tmpdir(), "edge-install-"));

// Give npm only tarballs. Installing pnpm's linked peer directories can stall on a fresh runner.
async function packPeer(name) {
  const source = await realpath(join(dependencies, name));
  const file = execFileSync("npm", ["pack", "--silent", "--offline", "--ignore-scripts", source], {
    encoding: "utf8",
  }).trim();
  return join(directory, file);
}

function install(...packages) {
  execFileSync("npm", ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", ...packages], {
    stdio: "inherit",
  });
}

async function compile(file) {
  await copyFile(join(root, "packages/edge/scripts/consumer", file), file);
  execFileSync(process.execPath, [join(dependencies, "typescript-7/bin/tsc"), "-p", "."], { stdio: "inherit" });
}

async function checkWorker() {
  const website = createRequire(join(root, "apps/website/package.json"));
  process.env.WRANGLER_SEND_METRICS = "false";
  const { unstable_dev } = website("wrangler");
  const worker = await unstable_dev("worker.js", {
    compatibilityDate: "2026-12-01",
    compatibilityFlags: [],
    local: true,
    persist: false,
    experimental: { disableDevRegistry: true, disableExperimentalWarning: true, watch: false },
  });
  try {
    const response = await worker.fetch("/check/42");
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "42");
  } finally {
    await worker.stop();
  }
}

async function checkPreflight() {
  const marker = "synthetic-value-for-preflight";
  await writeFile("fixture.env", `CHECK_VALUE=${marker}\n`);
  await writeFile(
    "reject.mjs",
    `export default {
      safeParse(input) {
        if (input.CHECK_VALUE) throw new Error(input.CHECK_VALUE);
        return { success: true, data: input };
      }
    };`,
  );
  const result = spawnSync(
    join(directory, "node_modules/.bin/edge-preflight"),
    ["--schema", "reject.mjs", "--env-file", "fixture.env", "--ignore-process-env"],
    { encoding: "utf8" },
  );
  if (result.error) throw result.error;
  assert.equal(result.status, 2);
  assert.ok(result.stderr.includes("Schema validation failed"));
  assert.ok(!`${result.stdout}${result.stderr}`.includes(marker), "Preflight exposed the test value");
}

try {
  const tarballs = JSON.parse(
    execFileSync("pnpm", ["--filter", "./packages/*", "pack", "--pack-destination", directory, "--json"], {
      encoding: "utf8",
    }),
  );
  const runtime = tarballs.find(({ name }) => name === "@santi020k/edge");
  const testing = tarballs.find(({ name }) => name === "@santi020k/edge-testing");
  assert.ok(runtime && testing, "Expected both Edge tarballs");
  assert.equal(runtime.version, testing.version, "Edge and its testing package must ship together");
  process.chdir(directory);
  await writeFile("package.json", JSON.stringify({ private: true, type: "module" }));
  await writeFile(
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: { module: "NodeNext", skipLibCheck: false, strict: true, target: "ES2023", types: [] },
    }),
  );

  install(runtime.filename, await packPeer("hono"));
  const consumer = createRequire(join(directory, "package.json"));
  assert.throws(() => consumer.resolve("zod"), { code: "MODULE_NOT_FOUND" });
  await compile("worker.ts");
  await checkWorker();
  await checkPreflight();

  install(await packPeer("zod"));
  install("--include=dev", "--save-dev", testing.filename);
  await compile("fixtures.ts");
  execFileSync(process.execPath, ["fixtures.js"], { stdio: "inherit" });
  console.log(`Verified Edge ${runtime.version} in a standalone Worker and Node project.`);
} finally {
  process.chdir(root);
  await rm(directory, { recursive: true, force: true });
}

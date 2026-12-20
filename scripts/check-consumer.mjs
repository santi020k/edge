import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = process.cwd();
const runtime = JSON.parse(await readFile("packages/edge/package.json", "utf8"));
const testing = JSON.parse(await readFile("packages/edge-testing/package.json", "utf8"));
assert.equal(runtime.version, testing.version, "Edge and its testing package must ship together");
const dependencies = join(root, "packages/edge/node_modules");
const directory = await mkdtemp(join(tmpdir(), "edge-install-"));

// Match the lockfile without letting pnpm's workspace symlinks leak into the consumer.
async function peer(name) {
  const manifest = JSON.parse(await readFile(join(dependencies, name, "package.json"), "utf8"));
  return `${name}@${manifest.version}`;
}

function install(...packages) {
  execFileSync("npm", ["install", "--prefer-offline", "--ignore-scripts", "--no-audit", "--no-fund", ...packages], {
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
  await Promise.all(
    ["santi020k-edge.tgz", "santi020k-edge-testing.tgz"].map((file) =>
      copyFile(join("dist", runtime.version, file), join(directory, file)),
    ),
  );
  process.chdir(directory);
  await writeFile("package.json", JSON.stringify({ private: true, type: "module" }));
  await writeFile(
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: { module: "NodeNext", skipLibCheck: false, strict: true, target: "ES2023", types: [] },
    }),
  );

  install("./santi020k-edge.tgz", await peer("hono"));
  const consumer = createRequire(join(directory, "package.json"));
  assert.throws(() => consumer.resolve("zod"), { code: "MODULE_NOT_FOUND" });
  await compile("worker.ts");
  await checkWorker();
  await checkPreflight();

  install(await peer("zod"));
  install("--include=dev", "--save-dev", "./santi020k-edge-testing.tgz");
  await Promise.all(
    [runtime, testing].map(async ({ name, version }) => {
      const manifest = JSON.parse(await readFile(join("node_modules", name, "package.json"), "utf8"));
      assert.equal(manifest.version, version, name);
    }),
  );
  await compile("fixtures.ts");
  execFileSync(process.execPath, ["fixtures.js"], { stdio: "inherit" });
  console.log(`Verified Edge ${runtime.version} in a standalone Worker and Node project.`);
} finally {
  process.chdir(root);
  await rm(directory, { recursive: true, force: true });
}

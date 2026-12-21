import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkContract } from "./check-contract.mjs";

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
  execFileSync("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", ...packages], {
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

// An application can use the fixtures without installing the Worker library or Hono.
async function checkTestingOnly() {
  const cwd = join(directory, "testing-only");
  await mkdir(cwd);
  await writeFile(join(cwd, "package.json"), JSON.stringify({ private: true, type: "module" }));
  execFileSync(
    "npm",
    [
      "install",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--save-dev",
      "--include=dev",
      "../santi020k-edge-testing.tgz",
    ],
    { cwd, stdio: "inherit" },
  );
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
    import assert from "node:assert/strict";
    import { createMockD1Database } from "@santi020k/edge-testing";
    for (const name of ["@santi020k/edge/core", "hono", "zod"]) {
      assert.throws(() => import.meta.resolve(name), { code: "ERR_MODULE_NOT_FOUND" });
    }
    const db = createMockD1Database();
    try {
      assert.equal(await db.prepare("SELECT 1 AS value").first("value"), 1);
    } finally {
      db.close();
    }
  `,
    ],
    { cwd, stdio: "inherit" },
  );
  console.log("Verified Edge Testing in an empty Node project.");
}

async function checkPreflight() {
  const marker = "synthetic-value-for-preflight";
  await writeFile("fixture.env", `CHECK_VALUE=${marker}\n`);
  await writeFile(
    "schema.mjs",
    `export default {
    safeParse(input) {
      if (input.MODE === "throw") throw new Error(input.CHECK_VALUE);
      if (input.MODE === "invalid") return {
        success: false, error: {issues: [{path: ["CHECK_VALUE"], message: input.CHECK_VALUE}]}
      };
      return { success: true, data: input };
    }
  };`,
  );
  const cases = [
    ["valid", 0],
    ["invalid", 1],
    ["throw", 2],
  ];
  await Promise.all(cases.map(([mode]) => writeFile(`${mode}.env`, `MODE=${mode}`)));
  for (const [mode, status] of cases) {
    const result = spawnSync(
      join(directory, "node_modules/.bin/edge-preflight"),
      [
        "--schema",
        "schema.mjs",
        "--env-file",
        "fixture.env",
        "--env-file",
        `${mode}.env`,
        "--ignore-process-env",
        "--json",
      ],
      { encoding: "utf8" },
    );
    if (result.error) throw result.error;
    assert.equal(result.status, status);
    assert.ok(!(result.stdout + result.stderr).includes(marker), "Preflight exposed the test value");
    if (status === 2) {
      assert.match(result.stderr, /Schema validation failed/u);
      assert.equal(result.stdout, "");
    } else {
      const report = JSON.parse(result.stdout);
      assert.equal(report.ok, status === 0);
      assert.equal(report.service, "worker");
      assert.equal(report.issues.length, status);
    }
  }
}

try {
  const registry = process.argv.includes("--registry");
  await Promise.all(
    [runtime, testing].map(async ({ name, version }) => {
      const file = `${name.slice(1).replace("/", "-")}.tgz`;
      if (!registry) {
        await copyFile(join("dist", version, file), join(directory, file));
        return;
      }
      const spec = `${name}@${version}`;
      const [packed] = JSON.parse(
        execFileSync("npm", ["pack", "--ignore-scripts", "--prefer-online", "--json", spec], {
          cwd: directory,
          encoding: "utf8",
        }),
      );
      assert.equal(packed.name, name);
      assert.equal(packed.version, version);
      await copyFile(join(directory, packed.filename), join(directory, file));
    }),
  );
  process.chdir(directory);
  await writeFile("package.json", JSON.stringify({ private: true, type: "module" }));
  await checkTestingOnly();
  await writeFile(
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: { module: "NodeNext", skipLibCheck: false, strict: true, target: "ES2023", types: [] },
    }),
  );

  const consumer = createRequire(join(directory, "package.json"));
  async function verifyHono(hono) {
    install("./santi020k-edge.tgz", hono);
    const manifest = JSON.parse(await readFile("node_modules/hono/package.json", "utf8"));
    assert.equal(`hono@${manifest.version}`, hono);
    assert.throws(() => consumer.resolve("zod"), { code: "MODULE_NOT_FOUND" });
    await assert.rejects(readFile("node_modules/@santi020k/edge-testing/package.json"), { code: "ENOENT" });
    await compile("worker.ts");
    await checkWorker();
    console.log(`Verified Worker with ${hono} without Zod.`);
  }
  // Exercise both supported Hono majors. The workspace tracks the newer one.
  await verifyHono("hono@4.13.16");
  await verifyHono(await peer("hono"));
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

  // Keep this after the isolated installs. A previous release must never satisfy a missing peer.
  install(
    "--prefer-online",
    "previous-edge@npm:@santi020k/edge@0.9.0",
    "previous-testing@npm:@santi020k/edge-testing@0.9.0",
  );
  // Compare distinct declarations even while a feature branch still has the published version number.
  await cp("node_modules/previous-edge/dist", "previous", { recursive: true });
  await cp("node_modules/previous-testing/dist", "previous-testing", { recursive: true });
  await checkContract(directory, "@santi020k/edge", "previous-edge", "previous");
  await checkContract(directory, "@santi020k/edge-testing", "previous-testing", "previous-testing");
  await copyFile(join(root, "scripts/upgrade.mjs"), "upgrade.mjs");
  execFileSync(process.execPath, ["upgrade.mjs"], { stdio: "inherit" });
  const checks = ["core", "guard", "email", "r2", "apple", "billing", "push", "ai"].map(
    (name) =>
      `type ${name} = Compatible<typeof import("./previous/${name}/index.js"), typeof import("@santi020k/edge/${name}")>;`,
  );
  await writeFile(
    "compatibility.ts",
    [
      // A class's private state has a different identity in each tarball. Compare its public
      // constructor, instance members and static members, keeping ordinary functions intact.
      "type Public<T> = T extends new (...args: infer A) => infer R",
      '  ? (new (...args: A) => Pick<R, keyof R>) & Omit<T, "prototype">',
      "  : T;",
      "type Compatible<Old, Next extends { [K in keyof Old]: Public<Old[K]> }> = Next;",
      ...checks,
      'type Testing = Compatible<typeof import("./previous-testing/index.js"), typeof import("@santi020k/edge-testing")>;',
    ].join("\n"),
  );
  execFileSync(process.execPath, [join(dependencies, "typescript-7/bin/tsc"), "-p", ".", "--noEmit"], {
    stdio: "inherit",
  });
  console.log("Checked packed Edge and Edge Testing exports against 0.9.0.");
  console.log(`Verified Edge ${runtime.version} in a standalone Worker and Node project.`);
} finally {
  process.chdir(root);
  await rm(directory, { recursive: true, force: true });
}

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { isBuiltin, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const entryPoints = {
  ai: "translateText",
  apple: "sendApnsNotification",
  billing: "createEntitlementLedger",
  core: "createHealthRoute",
  email: "createResendTransport",
  guard: "createRateLimitMiddleware",
  push: "sendWebPushNotification",
  r2: "validateUpload",
};

test("type-checks and loads every Worker entry with only Edge and Hono installed", async () => {
  const root = dirname(fileURLToPath(import.meta.resolve("@santi020k/edge/package.json")));
  const directory = await mkdtemp(join(tmpdir(), "edge-consumer-"));
  try {
    // A workspace symlink to Edge would expose development dependencies such as Zod to the compiler.
    const modules = join(directory, "node_modules");
    const edge = join(modules, "@santi020k/edge");
    await mkdir(edge, { recursive: true });
    await cp(join(root, "package.json"), join(edge, "package.json"));
    await cp(join(root, "dist"), join(edge, "dist"), { recursive: true });
    await symlink(join(root, "node_modules/hono"), join(modules, "hono"), "junction");
    const worker = Object.entries(entryPoints)
      .map(([path, name]) => `export { ${name} } from "@santi020k/edge/${path}";`)
      .join("\n");
    await writeFile(join(directory, "worker.mts"), worker);
    await writeFile(
      join(directory, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { module: "NodeNext", skipLibCheck: false, strict: true, target: "ES2023", types: [] },
      }),
    );
    const compiler = fileURLToPath(new URL("./bin/tsc", import.meta.resolve("typescript-7/package.json")));
    const check = spawnSync(process.execPath, [compiler, "-p", directory], { encoding: "utf8" });
    assert.equal(check.status, 0, check.stdout || check.stderr);

    // Follow transitive runtime imports, including shared helpers that could accidentally pull in the CLI.
    const hooks = registerHooks({
      resolve(specifier, context, nextResolve) {
        assert.equal(isBuiltin(specifier), false, `${context.parentURL} imports ${specifier}`);
        return nextResolve(specifier, context);
      },
    });
    try {
      const api = await import(pathToFileURL(join(directory, "worker.mjs")).href);
      for (const name of Object.values(entryPoints)) {
        assert.equal(typeof api[name], "function", name);
      }
    } finally {
      hooks.deregister();
    }
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

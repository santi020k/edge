#!/usr/bin/env node
// Node-only entry for the `edge-preflight` binary. The runtime entry never imports this file, so Workers bundles
// stay free of Node built-ins.
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { type EnvSchema, type EnvValidationResult, formatPreflightReport, validateEnv } from "../env.js";
import { parseEnvFile } from "../preflight.js";

const USAGE = `Usage: edge-preflight --schema <module> [options]

Validates a Worker's environment against the schema a module exports, and prints
variable names and reasons only, never values.

Options:
  --schema <path>         Module that exports the schema (.js, .mjs, or .ts on Node 22.18+)
  --export <name>         Export to read. Defaults to "envSchema", then the default export
  --env-file <path>       dotenv-style file such as .dev.vars. Repeat for several; later files win
  --ignore-process-env    Read only the env files. By default process.env overrides them
  --service <name>        Name shown in the report. Defaults to "worker"
  --json                  Print {"ok", "service", "issues"} as JSON
  -h, --help              Print this help

Exit status: 0 when valid, 1 when invalid, 2 on a usage or loading error.`;

function print(stream: NodeJS.WriteStream, text: string): void {
  stream.write(`${text}\n`);
}

function isEnvSchema(value: unknown): value is EnvSchema {
  return typeof (value as { safeParse?: unknown } | null)?.safeParse === "function";
}

async function loadSchema(modulePath: string, exportName: string | undefined): Promise<EnvSchema> {
  // A module may throw an error containing an environment value during initialization.
  const loaded: Record<string, unknown> = await import(pathToFileURL(resolve(modulePath)).href).catch(
    (error: unknown) => {
      throw new Error(`Could not load the schema module ${modulePath}`, { cause: error });
    },
  );
  const candidate = exportName === undefined ? (loaded.envSchema ?? loaded.default) : loaded[exportName];
  if (!isEnvSchema(candidate)) {
    const wanted = exportName ?? "envSchema or the default export";
    throw new Error(`${modulePath} does not export a schema with safeParse as ${wanted}`);
  }
  return candidate;
}

async function main(argv: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      "env-file": { multiple: true, type: "string" },
      export: { type: "string" },
      help: { short: "h", type: "boolean" },
      "ignore-process-env": { type: "boolean" },
      json: { type: "boolean" },
      schema: { type: "string" },
      service: { type: "string" },
    },
    strict: true,
  });
  if (values.help) {
    print(process.stdout, USAGE);
    return 0;
  }
  if (!values.schema) {
    print(process.stderr, USAGE);
    return 2;
  }

  const schema = await loadSchema(values.schema, values.export);
  const environment: Record<string, string | undefined> = {};
  const files = await Promise.all((values["env-file"] ?? []).map((file) => readFile(file, "utf8")));
  for (const text of files) {
    Object.assign(environment, parseEnvFile(text));
  }
  if (!values["ignore-process-env"]) {
    Object.assign(environment, process.env);
  }

  const service = values.service ?? "worker";
  let result: EnvValidationResult<unknown>;
  try {
    result = validateEnv(schema, environment);
  } catch (error) {
    // A user-supplied parser can include its input in the thrown error.
    throw new Error("Schema validation failed. Check the schema's synchronous safeParse implementation.", {
      cause: error,
    });
  }
  if (values.json) {
    print(process.stdout, JSON.stringify({ issues: result.issues, ok: result.ok, service }));
  } else if (result.ok) {
    print(process.stdout, formatPreflightReport(service, result));
  } else {
    print(process.stderr, formatPreflightReport(service, result));
  }
  return result.ok ? 0 : 1;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  // Loading and parsing errors name files and line numbers, never environment values.
  print(process.stderr, `[preflight] ${error instanceof Error ? error.message : "failed"}`);
  process.exitCode = 2;
}

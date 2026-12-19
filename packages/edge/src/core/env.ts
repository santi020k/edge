import type { z } from "zod";

export interface EnvValidationIssue {
  key: string;
  message: string;
}

export type EnvValidationResult<T> =
  | { data: T; issues: []; ok: true }
  | { data?: undefined; issues: EnvValidationIssue[]; ok: false };

const MIN_SCRUB_LENGTH = 4;

function readPath(input: unknown, path: readonly PropertyKey[]): unknown {
  let current = input;
  for (const segment of path) {
    if (current === null || typeof current !== "object") {
      return undefined;
    }
    current = (current as Record<PropertyKey, unknown>)[segment];
  }
  return current;
}

/** Defense in depth: custom Zod messages could interpolate the offending input, so strip it if present. */
function scrubMessage(message: string, value: unknown): string {
  if (typeof value === "string" && value.length >= MIN_SCRUB_LENGTH && message.includes(value)) {
    return message.replaceAll(value, "[REDACTED]");
  }
  return message;
}

/** Validates an environment object with Zod without ever copying secret values into error messages. */
export function validateEnv<Schema extends z.ZodType>(
  schema: Schema,
  input: unknown,
): EnvValidationResult<z.infer<Schema>> {
  const parsed = schema.safeParse(input);
  if (parsed.success) {
    return { data: parsed.data, issues: [], ok: true };
  }
  const issues: EnvValidationIssue[] = parsed.error.issues.map((issue) => ({
    key: issue.path.length > 0 ? issue.path.map(String).join(".") : "(root)",
    message: scrubMessage(issue.message, readPath(input, issue.path)),
  }));
  return { issues, ok: false };
}

/** Formats a safe deployment preflight summary containing variable names and reasons only. */
export function formatPreflightReport(serviceName: string, result: EnvValidationResult<unknown>): string {
  if (result.ok) {
    return `[preflight] ${serviceName}: configuration valid`;
  }
  const lines = [`[preflight] ${serviceName}: ${result.issues.length} invalid or missing environment variable(s)`];
  for (const issue of result.issues) {
    lines.push(`  - ${issue.key}: ${issue.message}`);
  }
  return lines.join("\n");
}

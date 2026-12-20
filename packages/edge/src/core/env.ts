/** The synchronous part of a Zod schema used by preflight. Consumers can use Edge without installing Zod. */
export interface EnvSchema<Output = unknown> {
  safeParse: (
    input: unknown,
  ) =>
    | { data: Output; success: true }
    | { error: { issues: readonly { message: string; path: readonly PropertyKey[] }[] }; success: false };
}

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

/** Validates an environment with a Zod schema or a compatible synchronous parser. */
export function validateEnv<Schema extends EnvSchema>(
  schema: Schema,
  input: unknown,
): EnvValidationResult<Schema extends EnvSchema<infer Output> ? Output : never>;
export function validateEnv(schema: EnvSchema, input: unknown): EnvValidationResult<unknown> {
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

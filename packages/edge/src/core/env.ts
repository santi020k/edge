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

// A schema can interpolate any input into a message, including siblings or transformed
// values. Keep field names and derive the explanation from a closed set of reasons.
function issueReason(issue: { path: readonly PropertyKey[] }, input: unknown): string {
  const key = issue.path[0];
  if (key !== undefined && typeof input === "object" && input !== null && !Object.hasOwn(input, key)) {
    return "Missing value";
  }
  switch ("code" in issue ? issue.code : undefined) {
    case "too_small":
      return "Value below the minimum";
    case "too_big":
      return "Value above the maximum";
    case "invalid_format":
      return "Invalid format";
    case "invalid_type":
      return "Invalid type";
    default:
      return "Invalid value";
  }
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
    message: issueReason(issue, input),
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

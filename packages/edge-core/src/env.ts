import type { z } from "zod";

export interface EnvValidationIssue {
  key: string;
  message: string;
}

export type EnvValidationResult<T> =
  | { data: T; issues: []; ok: true }
  | { data?: undefined; issues: EnvValidationIssue[]; ok: false };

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
    key: issue.path.length > 0 ? issue.path.join(".") : "(root)",
    message: issue.message,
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

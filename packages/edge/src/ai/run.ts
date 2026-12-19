/**
 * The part of a Workers AI binding (`env.AI`) these helpers call. The real `Ai` binding satisfies it, and so does a
 * test double.
 */
export interface AiRunner {
  run(model: string, inputs: Record<string, unknown>): Promise<unknown>;
}

/** Facebook M2M100 1.2B: direct translation between 100 languages. */
export const TRANSLATION_MODEL = "@cf/meta/m2m100-1.2b";
/** Meta Llama 3.2 3B Instruct: short summaries and drafting. */
export const CHAT_MODEL = "@cf/meta/llama-3.2-3b-instruct";
/** Meta Llama 3.2 1B Instruct: the smallest, fastest chat model, enough for yes/no checks. */
export const CHECK_MODEL = "@cf/meta/llama-3.2-1b-instruct";

/** Called with every Workers AI failure that a helper turns into `null`, so it can still be logged. */
export type AiErrorReporter = (error: unknown) => void;

export function report(onError: AiErrorReporter | undefined, error: unknown): void {
  try {
    onError?.(error);
  } catch {
    // A failing reporter must not turn a soft failure into a thrown one.
  }
}

export function readStringField(output: unknown, field: string): string | undefined {
  if (typeof output !== "object" || output === null) {
    return undefined;
  }
  const value = (output as Record<string, unknown>)[field];
  return typeof value === "string" ? value : undefined;
}

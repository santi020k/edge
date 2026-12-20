import * as ai from "@santi020k/edge/ai";
import * as apple from "@santi020k/edge/apple";
import * as billing from "@santi020k/edge/billing";
import { EdgeError, type EnvSchema, readBodyBytes, readJsonBody, safeFetch, validateEnv } from "@santi020k/edge/core";
import * as email from "@santi020k/edge/email";
import * as guard from "@santi020k/edge/guard";
import * as push from "@santi020k/edge/push";
import * as r2 from "@santi020k/edge/r2";
import { Hono } from "hono";

// Keep every public module in the Worker bundle, even when unused exports can be removed.
for (const api of [ai, apple, billing, email, guard, push, r2]) {
  if (!Object.keys(api).length) throw new Error("Empty Worker module");
}

const parser: EnvSchema<number> = {
  safeParse: (input) => ({ data: Number(input), success: true }),
};
const app = new Hono();
app.get("/check/:value", async (context) => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1]));
    },
  });
  const upload = new Request("https://example.test/upload", { body: stream, method: "POST" });
  try {
    await readBodyBytes(upload, { timeoutMs: 20 });
    return context.text("Body deadline missed", 500);
  } catch (error) {
    if (!(error instanceof EdgeError && error.code === "body_timeout" && error.status === 408)) throw error;
  }
  if (upload.body?.locked) return context.text("Reader retained", 500);
  const parsed = await readJsonBody(
    new Request("https://example.test/json", {
      body: "42",
      headers: { "content-type": "application/json" },
      method: "POST",
    }),
    { timeoutMs: 5000 },
  );
  if (parsed !== 42) return context.text("Read failed", 500);
  let calls = 0;
  const probe = await safeFetch("https://example.test/", {
    fetcher: () => {
      calls += 1;
      return Promise.resolve(new Response(null, { status: calls === 1 ? 503 : 204 }));
    },
    retries: 1,
    sleep: () => Promise.resolve(),
    totalTimeoutMs: 5_000,
  });
  if (probe.status !== 204 || calls !== 2) return context.text("Retry failed", 500);
  const result = validateEnv(parser, context.req.param("value"));
  return result.ok ? context.text(result.data.toFixed()) : context.text("Invalid input", 400);
});

export default app;

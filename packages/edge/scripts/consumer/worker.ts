import * as ai from "@santi020k/edge/ai";
import * as apple from "@santi020k/edge/apple";
import * as billing from "@santi020k/edge/billing";
import { type EnvSchema, validateEnv } from "@santi020k/edge/core";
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
app.get("/check/:value", (context) => {
  const result = validateEnv(parser, context.req.param("value"));
  return result.ok ? context.text(result.data.toFixed()) : context.text("Invalid input", 400);
});

export default app;

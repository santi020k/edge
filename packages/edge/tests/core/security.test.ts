import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import {
  base64UrlDecode,
  base64UrlEncode,
  createErrorHandler,
  createLogger,
  EdgeError,
  formatPreflightReport,
  type LogRecord,
  strictCors,
  timingSafeEqual,
  validateEnv,
} from "../../src/core/index.js";

describe("timingSafeEqual edge cases", () => {
  it("returns true only for byte-identical inputs", () => {
    assert.equal(timingSafeEqual("", ""), true);
    assert.equal(timingSafeEqual("abc", "abc"), true);
    assert.equal(timingSafeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3])), true);
    assert.equal(timingSafeEqual("abc", new TextEncoder().encode("abc")), true);
  });

  it("detects a mismatch in the first and the last byte of equal-length inputs", () => {
    assert.equal(timingSafeEqual("jello there", "hello there"), false);
    assert.equal(timingSafeEqual("hello theme", "hello there"), false);
    assert.equal(timingSafeEqual(new Uint8Array([0, 0, 1]), new Uint8Array([0, 0, 0])), false);
  });

  it("never treats a prefix or zero-padded value as equal", () => {
    assert.equal(timingSafeEqual("", "a"), false);
    assert.equal(timingSafeEqual("abc", "abcd"), false);
    assert.equal(timingSafeEqual("abc", "abc\0"), false);
    assert.equal(timingSafeEqual(new Uint8Array(0), new Uint8Array(256)), false);
    assert.equal(timingSafeEqual(new Uint8Array(1), new Uint8Array(257)), false);
  });

  it("compares multi-byte strings by UTF-8 bytes", () => {
    assert.equal(timingSafeEqual("caf\u00e9", "caf\u00e9"), true);
    assert.equal(timingSafeEqual("caf\u00e9", "cafe"), false);
  });
});

describe("base64UrlDecode strictness", () => {
  it("rejects standard-base64 characters, whitespace, and impossible lengths", () => {
    assert.throws(() => base64UrlDecode("ab+c"));
    assert.throws(() => base64UrlDecode("ab/c"));
    assert.throws(() => base64UrlDecode("ab c"));
    assert.throws(() => base64UrlDecode("abcde"));
    assert.deepEqual(base64UrlDecode(base64UrlEncode(new Uint8Array([1, 2, 3]))), new Uint8Array([1, 2, 3]));
    assert.deepEqual(base64UrlDecode("AQ=="), new Uint8Array([1]));
  });
});

describe("environment preflight secrecy", () => {
  it("never echoes values, even when a custom message interpolates the input", () => {
    const secretValue = "sk_live_should_never_print";
    const schema = z.object({
      NESTED: z.object({ TOKEN: z.string().min(64) }),
      STRIPE_SECRET: z.string().refine((value) => value.startsWith("whsec_"), {
        error: (issue) => `expected whsec_ prefix but got ${String(issue.input)}`,
      }),
    });

    const result = validateEnv(schema, { NESTED: { TOKEN: "nested-secret-value" }, STRIPE_SECRET: secretValue });
    assert.equal(result.ok, false);
    const report = formatPreflightReport("billing-api", result);
    const serializedIssues = JSON.stringify(result.issues);

    for (const leaked of [secretValue, "nested-secret-value"]) {
      assert.equal(report.includes(leaked), false);
      assert.equal(serializedIssues.includes(leaked), false);
    }
    assert.match(report, /STRIPE_SECRET/u);
    assert.match(report, /NESTED\.TOKEN/u);
  });

  it("keeps root, cross-field and short values out of preflight diagnostics", () => {
    const input = { PIN: "123", SIBLING: "synthetic-private-value" };
    const schema = z.object({ PIN: z.string(), SIBLING: z.string() }).superRefine((data, context) => {
      context.addIssue({ code: "custom", message: JSON.stringify(data), path: [] });
      context.addIssue({ code: "custom", message: data.PIN + data.SIBLING, path: ["PIN"] });
    });
    const result = validateEnv(schema, input);
    assert.equal(result.ok, false);
    assert.deepEqual(
      result.issues.map(({ key }) => key),
      ["(root)", "PIN"],
    );
    for (const text of [JSON.stringify(result.issues), formatPreflightReport("demo", result)]) {
      for (const value of Object.values(input)) assert.ok(!text.includes(value));
    }
  });

  it("reports missing variables by name", () => {
    const result = validateEnv(z.object({ RESEND_API_KEY: z.string() }), {});
    assert.equal(result.ok, false);
    assert.deepEqual(
      result.issues.map((issue) => issue.key),
      ["RESEND_API_KEY"],
    );
  });
});

describe("logger redaction", () => {
  it("redacts sensitive keys inside arrays and nested objects, case-insensitively", () => {
    const records: LogRecord[] = [];
    const logger = createLogger({ redactKeys: ["Email"], service: "edge", sink: (record) => records.push(record) });
    logger.warn("batch", {
      at: new Date(0),
      users: [{ email: "a@example.com", id: 1, password: "hunter2" }, "plain"],
      webhook: { headers: { "Stripe-Signature": "t=1,v1=abc", "content-type": "json" } },
      ACCESS_KEY: "access-key-value",
      clientSecret: "cs",
      refresh_token: "rt",
      sessionId: "sid",
    });

    const serialized = JSON.stringify(records[0]);
    for (const secret of ["hunter2", "a@example.com", "t=1,v1=abc", "access-key-value", '"cs"', '"rt"', '"sid"']) {
      assert.equal(serialized.includes(secret), false, `leaked ${secret}`);
    }
    const fields = records[0]?.fields as { at: Date; users: [{ id: number }, string] };
    assert.equal(fields.users[0].id, 1);
    assert.equal(fields.users[1], "plain");
    assert.ok(fields.at instanceof Date);
  });

  it("truncates deeply nested and self-referencing structures instead of recursing forever", () => {
    const records: LogRecord[] = [];
    const logger = createLogger({ service: "edge", sink: (record) => records.push(record) });
    const cyclic: Record<string, unknown> = { name: "root" };
    cyclic.self = cyclic;
    logger.info("cyclic", { cyclic });
    assert.match(JSON.stringify(records[0]), /"truncated":true/u);
  });
});

describe("strict CORS", () => {
  const buildApp = () => {
    const app = new Hono();
    app.use("*", strictCors({ allowedOrigins: ["https://App.Example.com/"], credentials: true }));
    app.get("/data", (context) => {
      context.header("Vary", "Accept-Encoding");
      return context.json({ ok: true });
    });
    return app;
  };

  it("adds Vary: Origin for allowed, disallowed, and missing origins without clobbering existing Vary", async () => {
    const app = buildApp();
    const allowed = await app.request("https://api.example.com/data", {
      headers: { Origin: "https://app.example.com" },
    });
    assert.equal(allowed.headers.get("Access-Control-Allow-Origin"), "https://app.example.com");
    assert.equal(allowed.headers.get("Access-Control-Allow-Credentials"), "true");
    assert.match(allowed.headers.get("Vary") ?? "", /Accept-Encoding/u);
    assert.match(allowed.headers.get("Vary") ?? "", /Origin/u);

    const denied = await app.request("https://api.example.com/data", {
      headers: { Origin: "https://evil.example.com" },
    });
    assert.equal(denied.headers.get("Access-Control-Allow-Origin"), null);
    assert.equal(denied.headers.get("Access-Control-Allow-Credentials"), null);
    assert.match(denied.headers.get("Vary") ?? "", /Origin/u);

    const noOrigin = await app.request("https://api.example.com/data");
    assert.match(noOrigin.headers.get("Vary") ?? "", /Origin/u);

    const deniedPreflight = await app.request("https://api.example.com/data", {
      headers: { Origin: "https://evil.example.com" },
      method: "OPTIONS",
    });
    assert.equal(deniedPreflight.status, 403);
    assert.equal(deniedPreflight.headers.get("Access-Control-Allow-Origin"), null);
  });

  it("never emits a wildcard origin and reflects only the caller origin without credentials", async () => {
    const app = new Hono();
    app.use("*", strictCors({ allowedOrigins: ["*"] }));
    app.get("/public", (context) => context.text("ok"));
    const response = await app.request("https://api.example.com/public", {
      headers: { Origin: "https://anyone.example.com" },
    });
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), "https://anyone.example.com");
    assert.equal(response.headers.get("Access-Control-Allow-Credentials"), null);
  });
});

describe("error envelopes", () => {
  it("hides non-exposed messages, never leaks stacks, and survives a throwing reporter", async () => {
    const app = new Hono();
    app.onError(
      createErrorHandler({
        onError: () => {
          throw new Error("reporter down");
        },
      }),
    );
    app.get("/hidden", () => {
      throw new EdgeError("db password=abc rejected", { code: "upstream", expose: false, status: 400 });
    });
    app.get("/crash", () => {
      throw new TypeError("Cannot read properties of undefined (secret_key)");
    });

    const hidden = await app.request("https://api.example.com/hidden");
    assert.equal(hidden.status, 400);
    const hiddenText = await hidden.text();
    assert.equal(hiddenText.includes("password"), false);
    assert.equal(hidden.headers.get("Cache-Control"), "no-store");

    const crash = await app.request("https://api.example.com/crash");
    assert.equal(crash.status, 500);
    const crashText = await crash.text();
    assert.equal(crashText.includes("secret_key"), false);
    assert.equal(crashText.includes("at "), false);
    assert.equal(crashText.includes("TypeError"), false);
  });

  it("maps Hono HTTPException client errors to their status instead of 500", async () => {
    const app = new Hono();
    app.onError(createErrorHandler());
    app.post("/upload", () => {
      throw new HTTPException(413, { message: "Payload Too Large" });
    });
    app.get("/login", () => {
      throw new HTTPException(401, {
        res: new Response("Unauthorized", { headers: { "WWW-Authenticate": 'Basic realm="edge"' }, status: 401 }),
      });
    });

    const tooLarge = await app.request("https://api.example.com/upload", { method: "POST" });
    assert.equal(tooLarge.status, 413);
    const body = (await tooLarge.json()) as { error: { code: string } };
    assert.equal(body.error.code, "http_413");

    const login = await app.request("https://api.example.com/login");
    assert.equal(login.status, 401);
    assert.equal(login.headers.get("WWW-Authenticate"), 'Basic realm="edge"');
    assert.match(login.headers.get("Content-Type") ?? "", /application\/json/u);
  });
});

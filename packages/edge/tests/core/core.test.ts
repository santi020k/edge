import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Hono } from "hono";
import { z } from "zod";
import {
  base64UrlDecodeString,
  base64UrlEncode,
  createErrorHandler,
  createHealthRoute,
  createLogger,
  createNotFoundHandler,
  EdgeError,
  type EnvSchema,
  formatPreflightReport,
  fromHex,
  hashIdentifier,
  hmacSha256Base64Url,
  hmacSha256Hex,
  type LogRecord,
  randomToken,
  requestIdMiddleware,
  securityHeaders,
  sha256Hex,
  strictCors,
  timingSafeEqual,
  toHex,
  validateEnv,
} from "../../src/core/index.js";

describe("@santi020k/edge/core crypto", () => {
  it("encodes and decodes base64url and hex cleanly", () => {
    const encoded = base64UrlEncode("edge+policy/state=");
    assert.equal(encoded.includes("="), false);
    assert.equal(base64UrlDecodeString(encoded), "edge+policy/state=");

    const bytes = new Uint8Array([0x00, 0x7f, 0xff]);
    assert.equal(toHex(bytes), "007fff");
    assert.deepEqual(fromHex("007fff"), bytes);
    assert.throws(() => fromHex("abc"));
  });

  it("produces deterministic HMAC and SHA-256 digests and compares in constant time", async () => {
    const hex = await hmacSha256Hex("secret-key", "hello");
    const b64 = await hmacSha256Base64Url("secret-key", "hello");
    const sha = await sha256Hex("hello");
    const scopedA = await hashIdentifier("secret-key", "rate-limit", "203.0.113.10");
    const scopedB = await hashIdentifier("secret-key", "votes", "203.0.113.10");

    assert.equal(hex.length, 64);
    assert.ok(b64.length > 30);
    assert.equal(sha, "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
    assert.notEqual(scopedA, scopedB);
    assert.equal(timingSafeEqual(hex, hex), true);
    assert.equal(timingSafeEqual(hex, `${hex.slice(0, -1)}0`), false);
    assert.equal(timingSafeEqual("short", "longer"), false);
  });

  it("generates high-entropy random tokens", () => {
    const first = randomToken(32);
    const second = randomToken(32);
    assert.notEqual(first, second);
    assert.ok(first.length >= 42);
    assert.throws(() => randomToken(8));
  });
});

describe("@santi020k/edge/core env preflight", () => {
  it("infers the parsed output of Zod transforms and compatible schema adapters", () => {
    const schema = z.object({ LIMIT: z.string().transform(Number) });
    const parsed = validateEnv(schema, { LIMIT: "12" });
    assert.equal(parsed.ok, true);
    const limit: number = parsed.data.LIMIT;
    assert.equal(limit, 12);

    const adapter: EnvSchema<string> = {
      safeParse: (input) => ({ data: String(input).trim(), success: true }),
    };
    const value = validateEnv<typeof adapter>(adapter, "  worker ");
    assert.equal(value.ok, true);
    assert.equal(value.data.toUpperCase(), "WORKER");
  });

  it("validates environment variables and never leaks secret values in reports", () => {
    const schema = z.object({
      API_ORIGIN: z.string().url(),
      SIGNING_SECRET: z.string().min(32),
    });

    const invalid = validateEnv(schema, { API_ORIGIN: "not-a-url", SIGNING_SECRET: "tiny-secret-value" });
    assert.equal(invalid.ok, false);
    const report = formatPreflightReport("demo-api", invalid);
    assert.match(report, /API_ORIGIN/u);
    assert.match(report, /SIGNING_SECRET/u);
    assert.equal(report.includes("tiny-secret-value"), false);

    const valid = validateEnv(schema, {
      API_ORIGIN: "https://api.example.com",
      SIGNING_SECRET: "a".repeat(32),
    });
    assert.equal(valid.ok, true);
    assert.match(formatPreflightReport("demo-api", valid), /configuration valid/u);
  });
});

describe("@santi020k/edge/core Hono middleware, errors, health, and logger", () => {
  it("formats error envelopes, redacts 500s, sets security headers, and enforces strict CORS", async () => {
    const captured: string[] = [];
    const app = new Hono();
    app.use("*", requestIdMiddleware());
    app.use("*", securityHeaders({ contentSecurityPolicy: "default-src 'none'" }));
    app.use("*", strictCors({ allowedOrigins: ["https://app.example.com"], credentials: true }));
    app.onError(createErrorHandler({ onError: (_err, _ctx, id) => captured.push(id) }));
    app.notFound(createNotFoundHandler());

    app.get(
      "/health",
      createHealthRoute({
        checks: { db: () => ({ ok: true }) },
        revision: "abc123",
        service: "demo",
        version: "0.1.0",
      }),
    );
    app.get(
      "/degraded",
      createHealthRoute({
        checks: { db: () => ({ detail: "timeout", ok: false }) },
        service: "demo",
        version: "0.1.0",
      }),
    );
    app.get("/bad", () => {
      throw new EdgeError("Invalid payload", { code: "invalid_payload", details: { field: "email" }, status: 422 });
    });
    app.get("/boom", () => {
      throw new Error("Sensitive database password leaked");
    });

    const healthResponse = await app.request("https://api.example.com/health", {
      headers: { Origin: "https://app.example.com", "X-Request-Id": "req-123456" },
    });
    assert.equal(healthResponse.status, 200);
    assert.equal(healthResponse.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(healthResponse.headers.get("Strict-Transport-Security"), "max-age=31536000; includeSubDomains");
    assert.equal(healthResponse.headers.get("Access-Control-Allow-Origin"), "https://app.example.com");
    assert.equal(healthResponse.headers.get("Access-Control-Allow-Credentials"), "true");
    const healthBody = (await healthResponse.json()) as { ok: boolean; revision: string };
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.revision, "abc123");

    const degradedResponse = await app.request("https://api.example.com/degraded");
    assert.equal(degradedResponse.status, 503);

    const preflightBlocked = await app.request("https://api.example.com/health", {
      headers: { Origin: "https://evil.example.com" },
      method: "OPTIONS",
    });
    assert.equal(preflightBlocked.status, 403);

    const preflightAllowed = await app.request("https://api.example.com/health", {
      headers: { Origin: "https://app.example.com" },
      method: "OPTIONS",
    });
    assert.equal(preflightAllowed.status, 204);

    const badResponse = await app.request("https://api.example.com/bad");
    assert.equal(badResponse.status, 422);
    const badJson = (await badResponse.json()) as { error: { code: string; details?: { field: string } } };
    assert.equal(badJson.error.code, "invalid_payload");
    assert.equal(badJson.error.details?.field, "email");

    const boomResponse = await app.request("https://api.example.com/boom");
    assert.equal(boomResponse.status, 500);
    const boomText = await boomResponse.text();
    assert.equal(boomText.includes("password"), false);
    assert.equal(captured.length, 1);

    const missingResponse = await app.request("https://api.example.com/unknown");
    assert.equal(missingResponse.status, 404);
  });

  it("refuses wildcard CORS with credentials", () => {
    assert.throws(() => strictCors({ allowedOrigins: ["*"], credentials: true }));
  });

  it("redacts sensitive fields in structured logs", () => {
    const records: LogRecord[] = [];
    const logger = createLogger({
      redactKeys: ["customSecret"],
      service: "edge-demo",
      sink: (record) => records.push(record),
    });

    logger.info("request.done", {
      authorization: "Bearer top-secret",
      customSecret: "hidden",
      nested: { apiKey: "live-key-123", status: 200 },
      route: "/health",
    });

    assert.equal(records.length, 1);
    const fields = records[0]?.fields;
    assert.equal(fields?.authorization, "[REDACTED]");
    assert.equal(fields?.customSecret, "[REDACTED]");
    assert.deepEqual(fields?.nested, { apiKey: "[REDACTED]", status: 200 });
    assert.equal(fields?.route, "/health");
  });
});

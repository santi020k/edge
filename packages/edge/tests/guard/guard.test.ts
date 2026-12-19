import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createFetchMock, createMockD1Database, createTestClock } from "@santi020k/edge-testing";
import { Hono } from "hono";
import { base64UrlEncode, createErrorHandler } from "../../src/core/index.js";
import {
  createCloudflareAccessMiddleware,
  createD1RateLimitStore,
  createRateLimitMiddleware,
  createTurnstileMiddleware,
  RATE_LIMIT_MIGRATION_SQL,
  verifyTurnstileToken,
} from "../../src/guard/index.js";

describe("@santi020k/edge/guard rate limiting", () => {
  it("enforces D1 rate limits with HMAC-hashed keys and never stores raw IPs", async () => {
    const db = createMockD1Database();
    const clock = createTestClock(1_700_000_000_000);
    try {
      await db.exec(RATE_LIMIT_MIGRATION_SQL);
      const app = new Hono();
      app.onError(createErrorHandler());
      app.use(
        "/submit",
        createRateLimitMiddleware({
          hmacSecret: "app-owned-rate-limit-secret",
          limit: 2,
          now: () => clock.now(),
          scope: "feedback",
          store: createD1RateLimitStore(db),
          windowSeconds: 60,
        }),
      );
      app.post("/submit", (c) => c.json({ ok: true }));

      const headers = { "CF-Connecting-IP": "203.0.113.42" };
      const first = await app.request("https://api.example.com/submit", { headers, method: "POST" });
      const second = await app.request("https://api.example.com/submit", { headers, method: "POST" });
      const third = await app.request("https://api.example.com/submit", { headers, method: "POST" });

      assert.equal(first.status, 200);
      assert.equal(second.status, 200);
      assert.equal(third.status, 429);
      assert.ok(third.headers.get("Retry-After"));

      const rows = await db
        .prepare("SELECT key_hash, hit_count FROM edge_rate_limits")
        .all<{ hit_count: number; key_hash: string }>();
      assert.equal(rows.results.length, 1);
      assert.equal(rows.results[0]?.key_hash.includes("203.0.113.42"), false);
      assert.equal(rows.results[0]?.hit_count, 3);

      clock.advance(61_000);
      const nextWindow = await app.request("https://api.example.com/submit", { headers, method: "POST" });
      assert.equal(nextWindow.status, 200);
    } finally {
      db.close();
    }
  });
});

describe("@santi020k/edge/guard Turnstile", () => {
  it("verifies tokens and enforces expected hostname and action", async () => {
    const mock = createFetchMock(() =>
      Response.json({ action: "contact", hostname: "app.example.com", success: true }),
    );

    const ok = await verifyTurnstileToken({
      expectedAction: "contact",
      expectedHostname: "app.example.com",
      fetcher: mock.fetch,
      secretKey: "turnstile-secret",
      token: "valid-token",
    });
    assert.equal(ok.ok, true);

    const wrongHost = await verifyTurnstileToken({
      expectedHostname: "other.example.com",
      fetcher: mock.fetch,
      secretKey: "turnstile-secret",
      token: "valid-token",
    });
    assert.equal(wrongHost.ok, false);
    assert.deepEqual(wrongHost.errorCodes, ["hostname-mismatch"]);

    const app = new Hono();
    app.onError(createErrorHandler());
    app.post(
      "/verify",
      createTurnstileMiddleware({
        expectedHostname: "app.example.com",
        fetcher: mock.fetch,
        secretKey: "turnstile-secret",
      }),
      (c) => c.json({ verified: true }),
    );

    const missing = await app.request("https://app.example.com/verify", { method: "POST" });
    assert.equal(missing.status, 400);
    const passed = await app.request("https://app.example.com/verify", {
      headers: { "CF-Turnstile-Response": "valid-token" },
      method: "POST",
    });
    assert.equal(passed.status, 200);
  });
});

describe("@santi020k/edge/guard Cloudflare Access JWKS", () => {
  it("verifies RS256 Access assertions via Web Crypto", async () => {
    const keyPair = await crypto.subtle.generateKey(
      { hash: "SHA-256", modulusLength: 2048, name: "RSASSA-PKCS1-v1_5", publicExponent: new Uint8Array([1, 0, 1]) },
      true,
      ["sign", "verify"],
    );
    const publicJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
    const clock = createTestClock(1_700_000_000_000);
    const nowSec = Math.floor(clock.now() / 1000);

    const header = base64UrlEncode(JSON.stringify({ alg: "RS256", kid: "kid-1", typ: "JWT" }));
    const payload = base64UrlEncode(
      JSON.stringify({
        aud: ["aud-demo"],
        email: "owner@example.com",
        exp: nowSec + 300,
        iat: nowSec,
        iss: "https://team.cloudflareaccess.com",
        sub: "user-1",
      }),
    );
    const sigBuffer = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      keyPair.privateKey,
      new TextEncoder().encode(`${header}.${payload}`),
    );
    const jwt = `${header}.${payload}.${base64UrlEncode(new Uint8Array(sigBuffer))}`;

    const mock = createFetchMock(() => Response.json({ keys: [{ ...publicJwk, kid: "kid-1" }] }));
    const app = new Hono<{ Variables: { cloudflareAccessClaims: { email?: string; sub: string } } }>();
    app.onError(createErrorHandler());
    app.get(
      "/admin",
      createCloudflareAccessMiddleware({
        audience: "aud-demo",
        fetcher: mock.fetch,
        now: () => clock.now(),
        teamDomain: "team.cloudflareaccess.com",
      }),
      (c) => c.json({ sub: c.get("cloudflareAccessClaims").sub }),
    );

    const allowed = await app.request("https://api.example.com/admin", {
      headers: { "Cf-Access-Jwt-Assertion": jwt },
    });
    assert.equal(allowed.status, 200);
    assert.deepEqual(await allowed.json(), { sub: "user-1" });

    const missing = await app.request("https://api.example.com/admin");
    assert.equal(missing.status, 401);
  });
});

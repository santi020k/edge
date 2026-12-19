import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createFetchMock, createMockD1Database, createTestClock } from "@santi020k/edge-testing";
import { Hono } from "hono";
import { base64UrlEncode, createErrorHandler, EdgeError } from "../../src/core/index.js";
import {
  createAccessJwksCache,
  createCloudflareAccessMiddleware,
  createD1RateLimitStore,
  createMemoryRateLimitStore,
  createRateLimitMiddleware,
  createTurnstileMiddleware,
  pruneExpiredRateLimits,
  RATE_LIMIT_MIGRATION_SQL,
  type RateLimitStore,
  verifyCloudflareAccessJwt,
  verifyTurnstileToken,
} from "../../src/guard/index.js";

const WINDOW_START_MS = 1_700_000_040_000; // exactly on a 60-second bucket boundary

function buildRateLimitedApp(store: RateLimitStore, now: () => number, limit = 2) {
  const app = new Hono();
  app.onError(createErrorHandler());
  app.use(
    "*",
    createRateLimitMiddleware({ hmacSecret: "rl-secret", limit, now, scope: "login", store, windowSeconds: 60 }),
  );
  app.post("/login", (context) => context.json({ ok: true }));
  return app;
}

function hit(app: Hono, headers: Record<string, string> = { "CF-Connecting-IP": "198.51.100.7" }) {
  return app.request("https://api.example.com/login", { headers, method: "POST" });
}

describe("rate limit window math", () => {
  it("allows up to the limit, denies after it, and resets exactly at the next window boundary", async () => {
    const clock = createTestClock(WINDOW_START_MS);
    const app = buildRateLimitedApp(createMemoryRateLimitStore(), () => clock.now());

    const first = await hit(app);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("RateLimit-Remaining"), "1");
    assert.equal((await hit(app)).status, 200);

    clock.advance(59_999);
    const denied = await hit(app);
    assert.equal(denied.status, 429);
    assert.equal(denied.headers.get("Retry-After"), "1");
    assert.equal(denied.headers.get("RateLimit-Remaining"), "0");
    const body = (await denied.json()) as { error: { code: string } };
    assert.equal(body.error.code, "rate_limited");

    clock.advance(1);
    const reset = await hit(app);
    assert.equal(reset.status, 200);
    assert.equal(reset.headers.get("RateLimit-Remaining"), "1");
  });

  it("tracks clients independently and ignores client-controlled X-Forwarded-For", async () => {
    const clock = createTestClock(WINDOW_START_MS);
    const app = buildRateLimitedApp(createMemoryRateLimitStore(), () => clock.now(), 1);

    assert.equal((await hit(app, { "CF-Connecting-IP": "198.51.100.1" })).status, 200);
    assert.equal((await hit(app, { "CF-Connecting-IP": "198.51.100.2" })).status, 200);
    assert.equal((await hit(app, { "CF-Connecting-IP": "198.51.100.1" })).status, 429);

    // Rotating X-Forwarded-For must not mint fresh buckets for an attacker without CF-Connecting-IP.
    assert.equal((await hit(app, { "X-Forwarded-For": "10.0.0.1" })).status, 200);
    assert.equal((await hit(app, { "X-Forwarded-For": "10.0.0.2" })).status, 429);
  });

  it("counts atomically through the D1 upsert under concurrent requests", async () => {
    const db = createMockD1Database();
    try {
      await db.exec(RATE_LIMIT_MIGRATION_SQL);
      await db.exec(RATE_LIMIT_MIGRATION_SQL); // migration is idempotent
      const store = createD1RateLimitStore(db);
      const nowSeconds = WINDOW_START_MS / 1000;
      const results = await Promise.all(
        Array.from({ length: 10 }, () => store.increment("hashed-key", 60, nowSeconds)),
      );
      assert.deepEqual(
        results.map((result) => result.count).sort((left, right) => left - right),
        [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      );
      assert.ok(results.every((result) => result.resetAtEpochSeconds === nowSeconds + 60));

      const nextWindow = await store.increment("hashed-key", 60, nowSeconds + 60);
      assert.equal(nextWindow.count, 1);
    } finally {
      db.close();
    }
  });

  it("prunes only expired buckets, oldest first, in bounded batches", async () => {
    const db = createMockD1Database();
    try {
      await db.exec(RATE_LIMIT_MIGRATION_SQL);
      const store = createD1RateLimitStore(db);
      const startSeconds = WINDOW_START_MS / 1000;
      // Five expired one-minute buckets and one live bucket.
      for (let index = 0; index < 5; index += 1) {
        await store.increment(`key-${index}`, 60, startSeconds + index * 60);
      }
      const nowMs = (startSeconds + 5 * 60) * 1000;
      await store.increment("live", 60, nowMs / 1000);

      const count = async () =>
        Number(
          (await db.prepare("SELECT COUNT(*) AS total FROM edge_rate_limits").bind().first<{ total: number }>())?.total,
        );
      assert.equal(await count(), 6);

      assert.equal(await pruneExpiredRateLimits(db, { batchSize: 2, now: () => nowMs }), 2);
      const remainingKeys = await db
        .prepare("SELECT key_hash FROM edge_rate_limits ORDER BY key_hash")
        .bind()
        .all<{ key_hash: string }>();
      assert.deepEqual(
        remainingKeys.results.map((row) => row.key_hash),
        ["key-2", "key-3", "key-4", "live"],
      );
      assert.equal(await pruneExpiredRateLimits(db, { now: () => nowMs }), 3);
      assert.equal(await pruneExpiredRateLimits(db, { now: () => nowMs }), 0);
      assert.equal(await count(), 1);
    } finally {
      db.close();
    }
  });

  it("rejects unsafe configuration", async () => {
    const store = createMemoryRateLimitStore();
    const base = { hmacSecret: "s", limit: 1, scope: "x", store, windowSeconds: 60 };
    assert.throws(() => createRateLimitMiddleware({ ...base, limit: Number.NaN }), RangeError);
    assert.throws(() => createRateLimitMiddleware({ ...base, limit: 0 }), RangeError);
    assert.throws(() => createRateLimitMiddleware({ ...base, windowSeconds: 1.5 }), RangeError);
    assert.throws(() => createRateLimitMiddleware({ ...base, hmacSecret: "" }));
    const db = createMockD1Database();
    try {
      assert.throws(() => createD1RateLimitStore(db, "limits; DROP TABLE users"));
      await assert.rejects(
        pruneExpiredRateLimits(db, { tableName: "x; DROP TABLE users" }),
        /Invalid rate-limit table/u,
      );
      await assert.rejects(pruneExpiredRateLimits(db, { batchSize: 0 }), RangeError);
    } finally {
      db.close();
    }
  });
});

describe("Turnstile fails closed", () => {
  const baseInput = { secretKey: "turnstile-secret", token: "token-value" };

  it("returns ok: false on network errors, HTTP errors, bad JSON, and non-boolean success", async () => {
    const networkDown = await verifyTurnstileToken({
      ...baseInput,
      fetcher: () => Promise.reject(new TypeError("fetch failed")),
    });
    assert.equal(networkDown.ok, false);

    const serverError = await verifyTurnstileToken({
      ...baseInput,
      fetcher: createFetchMock(() => new Response("oops", { status: 500 })).fetch,
    });
    assert.deepEqual(serverError, { errorCodes: ["http_500"], ok: false });

    const notJson = await verifyTurnstileToken({
      ...baseInput,
      fetcher: createFetchMock(() => new Response("<html>")).fetch,
    });
    assert.equal(notJson.ok, false);

    const truthyString = await verifyTurnstileToken({
      ...baseInput,
      fetcher: createFetchMock(() => Response.json({ success: "true" })).fetch,
    });
    assert.equal(truthyString.ok, false);
  });

  it("enforces action and hostname pinning and rejects oversized tokens without calling the verification endpoint", async () => {
    const mock = createFetchMock(() => Response.json({ action: "signup", hostname: "app.example.com", success: true }));
    const wrongAction = await verifyTurnstileToken({ ...baseInput, expectedAction: "login", fetcher: mock.fetch });
    assert.deepEqual(wrongAction.errorCodes, ["action-mismatch"]);

    const missingHostname = await verifyTurnstileToken({
      ...baseInput,
      expectedHostname: "app.example.com",
      fetcher: createFetchMock(() => Response.json({ success: true })).fetch,
    });
    assert.equal(missingHostname.ok, false);

    mock.reset();
    const oversized = await verifyTurnstileToken({ ...baseInput, fetcher: mock.fetch, token: "x".repeat(2049) });
    assert.equal(oversized.ok, false);
    assert.equal(mock.calls.length, 0);
  });

  it("answers 403 from the middleware when Turnstile verification is unreachable and never sends a fake remote IP", async () => {
    const app = new Hono();
    app.onError(createErrorHandler());
    app.post(
      "/contact",
      createTurnstileMiddleware({
        fetcher: () => Promise.reject(new TypeError("network down")),
        secretKey: "turnstile-secret",
      }),
      (context) => context.json({ ok: true }),
    );
    const response = await app.request("https://app.example.com/contact", {
      headers: { "CF-Turnstile-Response": "token" },
      method: "POST",
    });
    assert.equal(response.status, 403);

    const mock = createFetchMock(() => Response.json({ success: true }));
    const okApp = new Hono();
    okApp.post("/contact", createTurnstileMiddleware({ fetcher: mock.fetch, secretKey: "s" }), (context) =>
      context.text("ok"),
    );
    await okApp.request("https://app.example.com/contact", {
      headers: { "CF-Turnstile-Response": "token" },
      method: "POST",
    });
    assert.equal(new URLSearchParams(mock.calls[0]?.body ?? "").has("remoteip"), false);
  });
});

describe("Cloudflare Access JWT verification", () => {
  const teamDomain = "team.cloudflareaccess.com";
  const issuer = `https://${teamDomain}`;
  const clock = createTestClock(1_700_000_000_000);
  const nowSec = Math.floor(clock.now() / 1000);

  const setup = async () => {
    const keyPair = await crypto.subtle.generateKey(
      { hash: "SHA-256", modulusLength: 2048, name: "RSASSA-PKCS1-v1_5", publicExponent: new Uint8Array([1, 0, 1]) },
      true,
      ["sign", "verify"],
    );
    const publicJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
    const jwks = createFetchMock(() => Response.json({ keys: [{ ...publicJwk, kid: "kid-1" }] }));

    const sign = async (claims: Record<string, unknown>, header: Record<string, unknown> = {}) => {
      const headerPart = base64UrlEncode(JSON.stringify({ alg: "RS256", kid: "kid-1", typ: "JWT", ...header }));
      const payloadPart = base64UrlEncode(
        JSON.stringify({ aud: ["aud-demo"], exp: nowSec + 300, iat: nowSec, iss: issuer, sub: "user-1", ...claims }),
      );
      const signature = await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        keyPair.privateKey,
        new TextEncoder().encode(`${headerPart}.${payloadPart}`),
      );
      return `${headerPart}.${payloadPart}.${base64UrlEncode(new Uint8Array(signature))}`;
    };

    const verify = (token: string, fetcher: typeof globalThis.fetch = jwks.fetch) =>
      verifyCloudflareAccessJwt({ audience: "aud-demo", fetcher, now: () => clock.now(), teamDomain, token });

    return { jwks, keyPair, publicJwk, sign, verify };
  };

  const edgeError =
    (code: string, status = 401) =>
    (error: unknown) => {
      assert.ok(error instanceof EdgeError, `expected EdgeError, got ${String(error)}`);
      assert.equal(error.code, code);
      assert.equal(error.status, status);
      return true;
    };

  it("accepts a valid token and returns its claims", async () => {
    const { sign, verify } = await setup();
    const claims = await verify(await sign({ email: "owner@example.com", nbf: nowSec - 5 }));
    assert.equal(claims.sub, "user-1");
    assert.equal(claims.email, "owner@example.com");
  });

  it("rejects wrong audience, wrong issuer, expired, and not-yet-valid tokens", async () => {
    const { sign, verify } = await setup();
    await assert.rejects(verify(await sign({ aud: ["other-app"] })), edgeError("access_invalid_audience"));
    await assert.rejects(verify(await sign({ aud: "aud-demo-suffix" })), edgeError("access_invalid_audience"));
    await assert.rejects(
      verify(await sign({ iss: "https://evil.cloudflareaccess.com" })),
      edgeError("access_invalid_issuer"),
    );
    await assert.rejects(verify(await sign({ exp: nowSec })), edgeError("access_token_expired"));
    await assert.rejects(verify(await sign({ exp: undefined })), edgeError("access_token_expired"));
    await assert.rejects(verify(await sign({ nbf: nowSec + 60 })), edgeError("access_token_not_yet_valid"));
  });

  it("rejects tampered payloads, foreign keys, and unexpected algorithms", async () => {
    const { sign, verify } = await setup();
    const token = await sign({});
    const [headerPart, , signaturePart] = token.split(".");
    const forgedPayload = base64UrlEncode(
      JSON.stringify({ aud: ["aud-demo"], exp: nowSec + 300, iss: issuer, sub: "admin" }),
    );
    await assert.rejects(
      verify(`${headerPart}.${forgedPayload}.${signaturePart}`),
      edgeError("access_invalid_signature"),
    );

    const other = await setup();
    await assert.rejects(other.verify(token), edgeError("access_invalid_signature"));

    await assert.rejects(verify(await sign({}, { kid: "kid-unknown" })), edgeError("access_unknown_kid"));
    await assert.rejects(verify(await sign({}, { alg: "HS256" })), edgeError("access_token_alg"));
    const noneHeader = base64UrlEncode(JSON.stringify({ alg: "none", kid: "kid-1" }));
    await assert.rejects(verify(`${noneHeader}.${forgedPayload}.`), edgeError("access_token_alg"));
  });

  it("answers malformed input with 401 and JWKS outages with 503 instead of crashing", async () => {
    const { sign, verify } = await setup();
    await assert.rejects(verify("not-a-jwt"), edgeError("access_token_malformed"));
    await assert.rejects(verify("%%%.e30.sig"), edgeError("access_token_malformed"));
    await assert.rejects(verify(`${base64UrlEncode("null")}.e30.c2ln`), edgeError("access_token_malformed"));

    const token = await sign({});
    await assert.rejects(
      verify(token, () => Promise.reject(new TypeError("network"))),
      edgeError("access_certs_unavailable", 503),
    );
    await assert.rejects(
      verify(token, createFetchMock(() => new Response("down", { status: 502 })).fetch),
      edgeError("access_certs_unavailable", 503),
    );
  });

  describe("JWKS cache", () => {
    const verifyCached = (
      token: string,
      fetcher: typeof globalThis.fetch,
      jwksCache: ReturnType<typeof createAccessJwksCache>,
    ) =>
      verifyCloudflareAccessJwt({
        audience: "aud-demo",
        fetcher,
        jwksCache,
        now: () => clock.now(),
        teamDomain,
        token,
      });

    it("reuses fetched keys until the TTL expires", async () => {
      const { jwks, sign } = await setup();
      const cacheClock = createTestClock(clock.now());
      const cache = createAccessJwksCache({ now: () => cacheClock.now(), ttlSeconds: 300 });
      const token = await sign({});
      for (let index = 0; index < 5; index += 1) {
        assert.equal((await verifyCached(token, jwks.fetch, cache)).sub, "user-1");
      }
      assert.equal(jwks.calls.length, 1);
      assert.equal(jwks.calls[0]?.url, `${issuer}/cdn-cgi/access/certs`);

      cacheClock.advance(299_999);
      await verifyCached(token, jwks.fetch, cache);
      assert.equal(jwks.calls.length, 1);
      cacheClock.advance(1);
      await verifyCached(token, jwks.fetch, cache);
      assert.equal(jwks.calls.length, 2);
    });

    it("picks up rotated keys but rate-limits repeat fetches for unknown kids", async () => {
      const first = await setup();
      const rotated = await setup();
      let published = [{ ...first.publicJwk, kid: "kid-1" }];
      const jwks = createFetchMock(() => Response.json({ keys: published }));
      const cacheClock = createTestClock(clock.now());
      const cache = createAccessJwksCache({ now: () => cacheClock.now(), refreshCooldownSeconds: 30 });

      await verifyCached(await first.sign({}), jwks.fetch, cache);
      assert.equal(jwks.calls.length, 1);

      // A forged kid inside the cooldown never reaches the certs endpoint.
      const forged = await first.sign({}, { kid: "kid-forged" });
      for (let index = 0; index < 3; index += 1) {
        await assert.rejects(verifyCached(forged, jwks.fetch, cache), edgeError("access_unknown_kid"));
      }
      assert.equal(jwks.calls.length, 1);

      // After the cooldown, a token signed with a newly published key triggers exactly one refetch.
      published = [{ ...rotated.publicJwk, kid: "kid-2" }];
      cacheClock.advance(30_000);
      const rotatedToken = await rotated.sign({}, { kid: "kid-2" });
      assert.equal((await verifyCached(rotatedToken, jwks.fetch, cache)).sub, "user-1");
      assert.equal(jwks.calls.length, 2);
      await verifyCached(rotatedToken, jwks.fetch, cache);
      assert.equal(jwks.calls.length, 2);
      // The retired key is gone after the refresh.
      await assert.rejects(verifyCached(await first.sign({}), jwks.fetch, cache), edgeError("access_unknown_kid"));
    });

    it("coalesces concurrent misses and never caches failed fetches", async () => {
      const { publicJwk, sign } = await setup();
      let fail = true;
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const jwks = createFetchMock(async () => {
        await gate;
        return fail ? new Response("down", { status: 503 }) : Response.json({ keys: [{ ...publicJwk, kid: "kid-1" }] });
      });
      const cache = createAccessJwksCache({ now: () => clock.now() });
      const token = await sign({});

      const attempts = Array.from({ length: 4 }, () => verifyCached(token, jwks.fetch, cache));
      release?.();
      for (const attempt of attempts) {
        await assert.rejects(attempt, edgeError("access_certs_unavailable", 503));
      }
      assert.equal(jwks.calls.length, 1);

      fail = false;
      assert.equal((await verifyCached(token, jwks.fetch, cache)).sub, "user-1");
      assert.equal(jwks.calls.length, 2);
    });

    it("rejects invalid cache settings", () => {
      assert.throws(() => createAccessJwksCache({ ttlSeconds: Number.NaN }), RangeError);
      assert.throws(() => createAccessJwksCache({ refreshCooldownSeconds: -1 }), RangeError);
    });

    it("caches keys across requests in the middleware by default", async () => {
      const { jwks, sign } = await setup();
      const app = new Hono<{ Variables: { cloudflareAccessClaims: { sub: string } } }>();
      app.onError(createErrorHandler());
      app.use(
        "*",
        createCloudflareAccessMiddleware({
          audience: "aud-demo",
          fetcher: jwks.fetch,
          now: () => clock.now(),
          teamDomain,
        }),
      );
      app.get("/", (context) => context.text(context.get("cloudflareAccessClaims").sub));
      const token = await sign({});
      for (let index = 0; index < 3; index += 1) {
        const response = await app.request("/", { headers: { "Cf-Access-Jwt-Assertion": token } });
        assert.equal(response.status, 200);
        assert.equal(await response.text(), "user-1");
      }
      assert.equal(jwks.calls.length, 1);
    });
  });
});

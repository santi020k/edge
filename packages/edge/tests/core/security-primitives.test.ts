import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createFetchMock, createTestClock } from "@santi020k/edge-testing";
import {
  base64UrlEncode,
  createJwksCache,
  createSecretVault,
  EdgeError,
  hashPassword,
  hmacSha256Hex,
  PASSWORD_HASH_ITERATIONS,
  parseRetryAfterMs,
  safeFetch,
  verifyJwksJwt,
  verifyPassword,
} from "../../src/core/index.js";

const SECRET_A = "vault-primary-secret-with-at-least-32-chars";
const SECRET_B = "vault-previous-secret-with-at-least-32-chars";
const SECRET_C = "vault-oldest-secret-with-at-least-32-chars!!";

async function rejectsWith(promise: Promise<unknown>, code: string, status: number): Promise<EdgeError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof EdgeError, `expected EdgeError ${code}, got ${String(error)}`);
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    return error;
  }
  assert.fail(`expected EdgeError ${code}`);
}

async function generateRs256KeyPair(kid: string) {
  const pair = await crypto.subtle.generateKey(
    { hash: "SHA-256", modulusLength: 2048, name: "RSASSA-PKCS1-v1_5", publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ["sign", "verify"],
  );
  const publicJwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), alg: "RS256", kid, use: "sig" };
  const sign = async (claims: Record<string, unknown>, headerOverrides: Record<string, unknown> = {}) => {
    const header = base64UrlEncode(JSON.stringify({ alg: "RS256", kid, typ: "JWT", ...headerOverrides }));
    const payload = base64UrlEncode(JSON.stringify(claims));
    const input = `${header}.${payload}`;
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(input));
    return `${input}.${base64UrlEncode(new Uint8Array(sig))}`;
  };
  return { publicJwk, sign };
}

async function generateEs256KeyPair(kid: string) {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const publicJwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), alg: "ES256", kid, use: "sig" };
  const sign = async (claims: Record<string, unknown>) => {
    const header = base64UrlEncode(JSON.stringify({ alg: "ES256", kid, typ: "JWT" }));
    const payload = base64UrlEncode(JSON.stringify(claims));
    const input = `${header}.${payload}`;
    const sig = await crypto.subtle.sign(
      { hash: "SHA-256", name: "ECDSA" },
      pair.privateKey,
      new TextEncoder().encode(input),
    );
    return `${input}.${base64UrlEncode(new Uint8Array(sig))}`;
  };
  return { publicJwk, sign };
}

describe("createSecretVault", () => {
  it("seals and unseals strings with fresh random IVs and supports empty strings and unicode", async () => {
    const vault = createSecretVault({ secret: SECRET_A });
    const first = await vault.seal("oauth-access-token-123");
    const second = await vault.seal("oauth-access-token-123");
    assert.notEqual(first, second);
    assert.ok(first.startsWith("v1."));
    assert.equal(await vault.unseal(first), "oauth-access-token-123");
    assert.equal(await vault.unseal(second), "oauth-access-token-123");

    const emptySealed = await vault.seal("");
    assert.equal(await vault.unseal(emptySealed), "");

    const unicode = "contraseña-🔐-áéíóú";
    assert.equal(await vault.unseal(await vault.seal(unicode)), unicode);
  });

  it("binds ciphertext to associated authenticated data (AAD)", async () => {
    const vault = createSecretVault({ secret: SECRET_A });
    const sealed = await vault.seal("provider-token", { aad: "workspace:ws_1" });
    assert.equal(await vault.unseal(sealed, { aad: "workspace:ws_1" }), "provider-token");

    await rejectsWith(vault.unseal(sealed, { aad: "workspace:ws_2" }), "vault_decrypt_failed", 500);
    await rejectsWith(vault.unseal(sealed), "vault_decrypt_failed", 500);
  });

  it("supports zero-downtime key rotation and lazy resealing", async () => {
    const oldVault = createSecretVault({ secret: SECRET_C });
    const middleVault = createSecretVault({ previousSecrets: [SECRET_C], secret: SECRET_B });
    const currentVault = createSecretVault({ previousSecrets: [SECRET_B, SECRET_C], secret: SECRET_A });

    const sealedOld = await oldVault.seal("secret-from-v0", { aad: "row-1" });
    const sealedMid = await middleVault.seal("secret-from-v1", { aad: "row-2" });
    const sealedCurrent = await currentVault.seal("secret-from-v2", { aad: "row-3" });

    assert.equal(await currentVault.unseal(sealedOld, { aad: "row-1" }), "secret-from-v0");
    assert.equal(await currentVault.unseal(sealedMid, { aad: "row-2" }), "secret-from-v1");

    const unchanged = await currentVault.reseal(sealedCurrent, { aad: "row-3" });
    assert.deepEqual(unchanged, { plaintext: "secret-from-v2", rotated: false });

    const migrated = await currentVault.reseal(sealedOld, { aad: "row-1" });
    assert.equal(migrated.plaintext, "secret-from-v0");
    assert.equal(migrated.rotated, true);
    assert.ok(migrated.resealed);

    // Resealed value now decrypts with ONLY the new primary key.
    const primaryOnly = createSecretVault({ secret: SECRET_A });
    assert.equal(await primaryOnly.unseal(migrated.resealed, { aad: "row-1" }), "secret-from-v0");
    await rejectsWith(primaryOnly.unseal(sealedOld, { aad: "row-1" }), "vault_decrypt_failed", 500);
  });

  it("rejects short secrets, tampered envelopes, and malformed inputs", async () => {
    assert.throws(() => createSecretVault({ secret: "too-short" }), RangeError);
    assert.throws(() => createSecretVault({ secret: " ".repeat(40) }), RangeError);
    assert.throws(() => createSecretVault({ previousSecrets: ["short"], secret: SECRET_A }), RangeError);

    const rawBytes = new Uint8Array(32).fill(7);
    const byteVault = createSecretVault({ secret: rawBytes });
    const sealed = await byteVault.seal("binary-key-works");
    assert.equal(await byteVault.unseal(sealed), "binary-key-works");

    await rejectsWith(byteVault.unseal("v2.abc.def"), "vault_malformed", 500);
    await rejectsWith(byteVault.unseal("v1.short.payload"), "vault_malformed", 500);
    await rejectsWith(byteVault.unseal("not-a-sealed-value"), "vault_malformed", 500);

    const [version, iv, cipher] = sealed.split(".") as [string, string, string];
    // Change the first character: all six of its bits are data. The last one may be only padding bits.
    const tampered = `${version}.${iv}.${cipher.startsWith("A") ? "B" : "A"}${cipher.slice(1)}`;
    await rejectsWith(byteVault.unseal(tampered), "vault_decrypt_failed", 500);
  });
});

describe("hashPassword and verifyPassword", () => {
  it("hashes and verifies passwords in Cloudflare Workers PBKDF2-SHA256 format", async () => {
    const hash = await hashPassword("correct-horse-battery-staple");
    assert.match(hash, /^pbkdf2-sha256\$100000\$[\w-]{22}\$[\w-]{43}$/u);
    assert.equal(PASSWORD_HASH_ITERATIONS, 100_000);
    assert.equal(await verifyPassword("correct-horse-battery-staple", hash), true);
    assert.equal(await verifyPassword("wrong-password", hash), false);

    // Random salt yields distinct hashes for the same password.
    const second = await hashPassword("correct-horse-battery-staple");
    assert.notEqual(hash, second);
    assert.equal(await verifyPassword("correct-horse-battery-staple", second), true);
  });

  it("enforces iteration bounds, canonical base64url, and safe failure on malformed hashes", async () => {
    const lowIter = await hashPassword("secret-pass", { iterations: 10_000 });
    assert.equal(await verifyPassword("secret-pass", lowIter), false);
    assert.equal(await verifyPassword("secret-pass", lowIter, { maxIterations: 100_000, minIterations: 10_000 }), true);

    assert.equal(await verifyPassword("secret-pass", "invalid-format"), false);
    assert.equal(await verifyPassword("secret-pass", "scrypt$100000$aa$bb"), false);
    assert.equal(await verifyPassword("secret-pass", "pbkdf2-sha256$100000$a=$b="), false);
    assert.equal(await verifyPassword("", lowIter, { minIterations: 10_000 }), false);
    assert.equal(await verifyPassword("x".repeat(1025), lowIter, { minIterations: 10_000 }), false);

    await assert.rejects(() => hashPassword(""), RangeError);
    await assert.rejects(() => hashPassword("x".repeat(1025)), RangeError);
    await assert.rejects(() => hashPassword("ok", { iterations: 500 }), RangeError);
  });
});

describe("safeFetch and parseRetryAfterMs", () => {
  it("parses delta-seconds and HTTP-date Retry-After headers", () => {
    const now = Date.UTC(2026, 5, 1, 12, 0, 0);
    assert.equal(parseRetryAfterMs("120", now), 120_000);
    assert.equal(parseRetryAfterMs("0", now), 0);
    assert.equal(parseRetryAfterMs("Mon, 01 Jun 2026 12:00:45 GMT", now), 45_000);
    assert.equal(parseRetryAfterMs("Mon, 01 Jun 2026 11:00:00 GMT", now), 0);
    assert.equal(parseRetryAfterMs("Monday, 01-Jun-26 12:00:45 GMT", now), 45_000);
    assert.equal(parseRetryAfterMs("Mon Jun  1 12:00:45 2026", now), 45_000);
    assert.equal(parseRetryAfterMs("invalid", now), undefined);
    for (const malformed of ["-1", "1.5", "2026-06-02", "+45", "09/13/2030"]) {
      assert.equal(parseRetryAfterMs(malformed, now), undefined);
    }
    assert.equal(parseRetryAfterMs(null, now), undefined);
  });

  it("uploads a stream exactly once through a standards-based Node fetcher", async () => {
    const fetcher = createFetchMock(() => new Response(null, { status: 204 }));
    const body = new Blob(["one ", "two"]).stream();
    const response = await safeFetch("https://example.test/upload", { body, fetcher: fetcher.fetch, method: "PUT" });
    assert.equal(response.status, 204);
    assert.deepEqual(
      fetcher.calls.map((call) => call.body),
      ["one two"],
    );
  });

  it("blocks non-HTTPS, credentials, disallowed hosts, and 3xx redirects by default", async () => {
    const redirects: (RequestRedirect | undefined)[] = [];
    const fetcher: typeof globalThis.fetch = (_input, init) => {
      redirects.push(init?.redirect);
      return Promise.resolve(new Response(null, { headers: { Location: "https://evil.example" }, status: 302 }));
    };

    await rejectsWith(safeFetch("http://api.example.com/v1", { fetcher }), "upstream_disallowed_url", 400);
    await rejectsWith(safeFetch("https://user:pass@api.example.com/v1", { fetcher }), "upstream_disallowed_url", 400);
    await rejectsWith(
      safeFetch("https://evilpush.apple.com/3/device", {
        allowedHosts: ["*.push.apple.com"],
        fetcher,
      }),
      "upstream_disallowed_url",
      400,
    );
    await rejectsWith(
      safeFetch("https://push.apple.com/3/device", {
        allowedHosts: ["*.push.apple.com"],
        fetcher,
      }),
      "upstream_disallowed_url",
      400,
    );
    await rejectsWith(
      safeFetch("https://api.push.apple.com/3/device", {
        allowedHosts: ["*.push.apple.com"],
        fetcher,
      }),
      "upstream_redirect_blocked",
      502,
    );
    assert.deepEqual(redirects, ["manual"]);
  });

  it("skips cancelled requests and preserves the caller's reason during retry delays", async () => {
    const controller = new AbortController();
    const reason = new Error("client disconnected");
    let calls = 0;
    const options = {
      fetcher: () => {
        calls += 1;
        return Promise.resolve(new Response(null, { status: 503 }));
      },
      retries: 2,
      signal: controller.signal,
      sleep: () => {
        controller.abort(reason);
        return Promise.resolve();
      },
    };
    await assert.rejects(safeFetch("https://example.test", options), (error) => error === reason);
    await assert.rejects(safeFetch("https://example.test", options), (error) => error === reason);
    assert.equal(calls, 1);
  });

  it("aborts during a custom network retry delay even if the clock never settles", async () => {
    const controller = new AbortController();
    let attempts = 0;
    const pending = safeFetch("https://example.test", {
      fetcher: () => {
        attempts += 1;
        return Promise.reject(new Error("offline"));
      },
      retries: 1,
      signal: controller.signal,
      sleep: () => {
        controller.abort();
        return new Promise<void>(() => undefined);
      },
    });
    await assert.rejects(pending, { name: "AbortError" });
    assert.equal(attempts, 1);
  });

  it("bounds the whole retry loop, including the delay, and validates the budget", async () => {
    let calls = 0;
    const fetcher = () => {
      calls += 1;
      return Promise.resolve(new Response("busy", { status: 429, headers: { "Retry-After": "3" } }));
    };
    await assert.rejects(safeFetch("https://example.test", { fetcher, totalTimeoutMs: 0 }), RangeError);
    await assert.rejects(safeFetch("https://example.test", { fetcher, timeoutMs: 2_147_483_648 }), RangeError);
    await rejectsWith(
      safeFetch("https://example.test", { fetcher, retries: 2, totalTimeoutMs: 20 }),
      "upstream_timeout",
      504,
    );
    assert.equal(calls, 1);
  });

  it("discards a late response from a transport that ignored its signal", async () => {
    const controller = new AbortController();
    let discarded = false;
    let finish: ((response: Response) => void) | undefined;
    const pending = safeFetch("https://example.test", {
      fetcher: () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
      signal: controller.signal,
    });
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    assert.ok(finish);
    finish(
      new Response(
        new ReadableStream({
          cancel() {
            discarded = true;
          },
        }),
      ),
    );
    await Promise.resolve();
    assert.equal(discarded, true);
  });

  it("retries even when cleanup of the previous response cannot finish", async () => {
    let calls = 0;
    const response = await safeFetch("https://example.test", {
      fetcher: () => {
        calls += 1;
        return Promise.resolve(
          calls === 1
            ? new Response(new ReadableStream({ cancel: () => new Promise<void>(() => undefined) }), { status: 503 })
            : new Response("ok"),
        );
      },
      retries: 1,
      sleep: () => Promise.resolve(),
    });
    assert.equal(await response.text(), "ok");
    assert.equal(calls, 2);
  });

  it("retries configured statuses respecting Retry-After and maps timeouts to 504", async () => {
    let calls = 0;
    const delays: number[] = [];
    const clock = createTestClock(Date.UTC(2026, 5, 1, 12, 0, 0));
    const mock = createFetchMock(() => {
      calls += 1;
      if (calls === 1) {
        return new Response("throttled", { headers: { "Retry-After": "2" }, status: 429 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const response = await safeFetch("https://api.example.com/data", {
      allowedHosts: ["api.example.com"],
      fetcher: mock.fetch,
      maxRetryDelayMs: 5000,
      now: clock.now,
      retries: 2,
      retryDelayMs: 100,
      sleep: (ms) => {
        delays.push(ms);
        return Promise.resolve();
      },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(delays, [2000]);

    const timeoutMock = createFetchMock(() => Promise.reject(new DOMException("timed out", "TimeoutError")));
    await rejectsWith(
      safeFetch("https://api.example.com/slow", { fetcher: timeoutMock.fetch }),
      "upstream_timeout",
      504,
    );

    const netMock = createFetchMock(() => Promise.reject(new TypeError("socket hang up")));
    await rejectsWith(
      safeFetch("https://api.example.com/down", { fetcher: netMock.fetch }),
      "upstream_network_error",
      502,
    );
  });

  it("retries only idempotent methods unless asked, and refuses to retry stream bodies", async () => {
    let calls = 0;
    const flaky = createFetchMock(() => {
      calls += 1;
      return new Response("busy", { status: 503 });
    });
    const noSleep = () => Promise.resolve();
    const post = await safeFetch("https://api.example.com/charge", {
      body: "{}",
      fetcher: flaky.fetch,
      method: "POST",
      retries: 2,
      sleep: noSleep,
    });
    assert.equal(post.status, 503);
    assert.equal(calls, 1);

    calls = 0;
    await safeFetch("https://api.example.com/charge", {
      body: "{}",
      fetcher: flaky.fetch,
      method: "post",
      retries: 2,
      retryNonIdempotent: true,
      sleep: noSleep,
    });
    assert.equal(calls, 3);

    await assert.rejects(
      safeFetch("https://api.example.com/upload", {
        body: new ReadableStream(),
        fetcher: flaky.fetch,
        method: "PUT",
        retries: 1,
      }),
      TypeError,
    );
  });

  it("supports raw Uint8Array payloads in hmacSha256Hex", async () => {
    const bytes = new TextEncoder().encode('{"hello":"café"}');
    assert.equal(await hmacSha256Hex("secret", bytes), await hmacSha256Hex("secret", '{"hello":"café"}'));
  });
});

describe("createJwksCache and verifyJwksJwt", () => {
  it("verifies RS256 and ES256 tokens, caches JWKS by Cache-Control, and handles key rotation with cooldown", async () => {
    const clock = createTestClock(Date.UTC(2026, 5, 1, 12, 0, 0));
    const nowSec = Math.floor(clock.now() / 1000);
    const rsa1 = await generateRs256KeyPair("rsa-1");
    const rsa2 = await generateRs256KeyPair("rsa-2");
    const ec1 = await generateEs256KeyPair("ec-1");

    let activeKeys: JsonWebKey[] = [rsa1.publicJwk, ec1.publicJwk];
    let fetches = 0;
    const mock = createFetchMock(() => {
      fetches += 1;
      return new Response(JSON.stringify({ keys: activeKeys }), {
        headers: { "Cache-Control": "public, max-age=120", "Content-Type": "application/json" },
        status: 200,
      });
    });

    const cache = createJwksCache({
      fetcher: mock.fetch,
      jwksUrl: "https://issuer.example.com/.well-known/jwks.json",
      now: clock.now,
      refreshCooldownSeconds: 30,
      ttlSeconds: 3600,
    });

    const rsaToken = await rsa1.sign({
      aud: "my-app",
      exp: nowSec + 300,
      iat: nowSec,
      iss: "https://issuer.example.com",
      sub: "user_1",
    });
    const verifiedRsa = await verifyJwksJwt({
      audience: "my-app",
      issuer: "https://issuer.example.com",
      jwksCache: cache,
      maxTokenAgeSeconds: 600,
      now: clock.now,
      token: rsaToken,
    });
    assert.equal(verifiedRsa.claims.sub, "user_1");
    assert.equal(fetches, 1);

    // ES256 reuses the same cached JWKS response.
    const ecToken = await ec1.sign({
      aud: ["other", "my-app"],
      exp: nowSec + 300,
      iat: nowSec,
      iss: "https://issuer.example.com",
      sub: "user_ec",
    });
    const verifiedEc = await verifyJwksJwt({
      algorithms: ["ES256"],
      audience: "my-app",
      issuer: "https://issuer.example.com",
      jwksCache: cache,
      now: clock.now,
      token: ecToken,
    });
    assert.equal(verifiedEc.claims.sub, "user_ec");
    assert.equal(fetches, 1);

    // Unknown kid during cooldown does not hammer the JWKS endpoint.
    activeKeys = [rsa1.publicJwk, rsa2.publicJwk, ec1.publicJwk];
    const rotatedToken = await rsa2.sign({
      aud: "my-app",
      exp: nowSec + 300,
      iat: nowSec,
      iss: "https://issuer.example.com",
      sub: "user_2",
    });
    await rejectsWith(
      verifyJwksJwt({
        audience: "my-app",
        issuer: "https://issuer.example.com",
        jwksCache: cache,
        now: clock.now,
        token: rotatedToken,
      }),
      "jwks_unknown_kid",
      401,
    );
    assert.equal(fetches, 1);

    // After cooldown passes, unknown kid triggers one refresh and succeeds.
    clock.advance(31_000);
    const verifiedRotated = await verifyJwksJwt({
      audience: "my-app",
      issuer: "https://issuer.example.com",
      jwksCache: cache,
      now: clock.now,
      token: rotatedToken,
    });
    assert.equal(verifiedRotated.claims.sub, "user_2");
    assert.equal(fetches, 2);

    // Enforces maxTokenAgeSeconds, issuer, audience, and expiry.
    await rejectsWith(
      verifyJwksJwt({
        audience: "wrong-app",
        issuer: "https://issuer.example.com",
        jwksCache: cache,
        now: clock.now,
        token: rotatedToken,
      }),
      "jwks_invalid_audience",
      401,
    );
    clock.advance(600_000);
    await rejectsWith(
      verifyJwksJwt({
        audience: "my-app",
        issuer: "https://issuer.example.com",
        jwksCache: cache,
        now: clock.now,
        token: rotatedToken,
      }),
      "jwks_token_expired",
      401,
    );
  });
});

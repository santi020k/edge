import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createFetchMock, createTestClock, type FetchMockHandler } from "@santi020k/edge-testing";
import {
  type AppStoreServerApiClientOptions,
  createAppStoreServerApiClient,
  decodeCompactJws,
} from "../../src/apple/index.js";
import { sha256Hex } from "../../src/apple/x509.js";
import { base64UrlDecode, base64UrlEncode, EdgeError } from "../../src/core/index.js";
import { createAppleLikeChain } from "./x509-fixtures.js";

const START = Date.UTC(2026, 11, 18, 12, 0, 0);
const DAY_MS = 24 * 60 * 60 * 1000;
const YEAR_MS = 365 * DAY_MS;
const BUNDLE_ID = "com.santi020k.postlens";
const ISSUER_ID = "57246542-96fe-1a63-e053-0824d011072a";
const KEY_ID = "2X9R4HXF34";
const TRANSACTION_ID = "2000000000000002";

const apple = await createAppleLikeChain({ validFrom: START - YEAR_MS });
const untrusted = await createAppleLikeChain({ validFrom: START - YEAR_MS });
const trustedRootFingerprints = [await sha256Hex(apple.rootDer)];
const apiKey = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
  "sign",
  "verify",
])) as CryptoKeyPair;
const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", apiKey.privateKey));
const keyBase64 = btoa(String.fromCharCode(...pkcs8));
const privateKeyPem = `-----BEGIN PRIVATE KEY-----\n${keyBase64}\n-----END PRIVATE KEY-----`;

const transaction = (overrides: Record<string, unknown> = {}) => ({
  bundleId: BUNDLE_ID,
  environment: "Production",
  expiresDate: START - DAY_MS,
  originalTransactionId: "2000000000000001",
  productId: "pro.monthly",
  signedDate: START,
  transactionId: TRANSACTION_ID,
  ...overrides,
});

const renewalInfo = (overrides: Record<string, unknown> = {}) => ({
  autoRenewProductId: "pro.yearly",
  autoRenewStatus: 1,
  environment: "Production",
  originalTransactionId: "2000000000000001",
  productId: "pro.monthly",
  signedDate: START,
  ...overrides,
});

function createClient(handler: FetchMockHandler, overrides: Partial<AppStoreServerApiClientOptions> = {}) {
  const clock = createTestClock(START);
  const mock = createFetchMock(handler);
  const client = createAppStoreServerApiClient({
    bundleId: BUNDLE_ID,
    environment: "Production",
    fetcher: mock.fetch,
    issuerId: ISSUER_ID,
    keyId: KEY_ID,
    now: () => clock.now(),
    privateKeyPem,
    trustedRootFingerprints,
    ...overrides,
  });
  return { client, clock, mock };
}

const bearer = (headers: Record<string, string> | undefined) => headers?.authorization?.replace(/^Bearer /u, "") ?? "";

const rejection = (code: string, status: number) => (error: unknown) => {
  assert.ok(error instanceof EdgeError, `expected EdgeError, got ${String(error)}`);
  assert.equal(error.code, code, error.message);
  assert.equal(error.status, status);
  return true;
};

/** Asserts the rejection and returns the error for further checks. */
async function rejectsWith(promise: Promise<unknown>, code: string, status: number): Promise<EdgeError> {
  const caught: unknown = await promise.then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.ok(rejection(code, status)(caught));
  return caught as EdgeError;
}

const causeCode = (error: EdgeError) => (error.cause instanceof EdgeError ? error.cause.code : undefined);

describe("App Store Server API authentication", () => {
  it("signs an ES256 token with Apple's header and claims and a lifetime under 60 minutes", async () => {
    const { client, mock } = createClient(async () =>
      Response.json({ signedTransactionInfo: await apple.sign(transaction()) }),
    );
    await client.getTransactionInfo(TRANSACTION_ID);

    const jwt = bearer(mock.calls[0]?.headers);
    const decoded = decodeCompactJws<{ exp: number; iat: number }>(jwt);
    assert.deepEqual(decoded.header, { alg: "ES256", kid: KEY_ID, typ: "JWT" });
    const iat = Math.floor(START / 1000);
    assert.deepEqual(decoded.payload, {
      aud: "appstoreconnect-v1",
      bid: BUNDLE_ID,
      exp: iat + 600,
      iat,
      iss: ISSUER_ID,
    });
    assert.ok(decoded.payload.exp - decoded.payload.iat <= 3600);
    const valid = await crypto.subtle.verify(
      { hash: "SHA-256", name: "ECDSA" },
      apiKey.publicKey,
      new Uint8Array(base64UrlDecode(jwt.split(".")[2] ?? "")),
      new TextEncoder().encode(decoded.signingInput),
    );
    assert.equal(valid, true);
  });

  it("reuses the token until a minute before it expires and coalesces concurrent signing", async () => {
    const { client, clock, mock } = createClient(async () =>
      Response.json({ signedTransactionInfo: await apple.sign(transaction()) }),
    );
    await Promise.all([
      client.getTransactionInfo(TRANSACTION_ID),
      client.getTransactionInfo(TRANSACTION_ID),
      client.getTransactionInfo(TRANSACTION_ID),
    ]);
    const first = bearer(mock.calls[0]?.headers);
    // ECDSA signatures are randomized, so three independently signed tokens would differ.
    assert.deepEqual(
      mock.calls.map((call) => bearer(call.headers)),
      [first, first, first],
    );

    clock.advance(539_000);
    await client.getTransactionInfo(TRANSACTION_ID);
    assert.equal(bearer(mock.calls[3]?.headers), first);

    clock.advance(1000);
    await client.getTransactionInfo(TRANSACTION_ID);
    const second = bearer(mock.calls[4]?.headers);
    assert.notEqual(second, first);
    assert.equal(decodeCompactJws<{ iat: number }>(second).payload.iat, Math.floor(START / 1000) + 540);
  });

  it("validates options and never echoes the private key", async () => {
    assert.throws(
      () => createClient(() => new Response(null), { environment: "Xcode" as "Sandbox" }),
      /environment must be/u,
    );
    assert.throws(() => createClient(() => new Response(null), { issuerId: " " }), /issuerId is required/u);

    const badKey = `-----BEGIN PRIVATE KEY-----\n${keyBase64.slice(0, 40)}\n-----END PRIVATE KEY-----`;
    const { client, mock } = createClient(() => new Response(null), { privateKeyPem: badKey });
    await assert.rejects(client.getTransactionInfo(TRANSACTION_ID), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /privateKeyPem must be a PKCS#8 PEM/u);
      assert.ok(!error.message.includes(keyBase64.slice(0, 40)));
      return true;
    });
    assert.equal(mock.calls.length, 0);
  });
});

describe("App Store Server API endpoints", () => {
  it("gets one verified transaction, including refunded ones, from Apple's production host", async () => {
    const { client, mock } = createClient(async () =>
      Response.json({
        signedTransactionInfo: await apple.sign(transaction({ revocationDate: START - 1000, revocationReason: 0 })),
      }),
    );
    const result = await client.getTransactionInfo(TRANSACTION_ID);
    assert.equal(mock.calls[0]?.method, "GET");
    assert.equal(mock.calls[0]?.url, `https://api.storekit.apple.com/inApps/v1/transactions/${TRANSACTION_ID}`);
    assert.equal(mock.calls[0]?.headers.accept, "application/json");
    assert.equal(result.transactionId, TRANSACTION_ID);
    assert.equal(result.revocationDate, START - 1000);
    assert.equal(result.revocationReason, 0);
  });

  it("reports an invalid revocation date as a malformed upstream transaction", async () => {
    const { client } = createClient(async () =>
      Response.json({ signedTransactionInfo: await apple.sign(transaction({ revocationDate: "invalid" })) }),
    );
    const error = await rejectsWith(client.getTransactionInfo(TRANSACTION_ID), "app_store_api_invalid_response", 502);
    assert.equal(causeCode(error), "apple_jws_payload");
  });

  it("targets the sandbox host and requires sandbox payloads there", async () => {
    const { client, mock } = createClient(
      async () => Response.json({ signedTransactionInfo: await apple.sign(transaction({ environment: "Sandbox" })) }),
      { environment: "Sandbox" },
    );
    assert.equal((await client.getTransactionInfo(TRANSACTION_ID)).environment, "Sandbox");
    assert.equal(mock.calls[0]?.url, `https://api.storekit-sandbox.apple.com/inApps/v1/transactions/${TRANSACTION_ID}`);

    const production = createClient(
      async () => Response.json({ signedTransactionInfo: await apple.sign(transaction()) }),
      {
        environment: "Sandbox",
      },
    );
    const error = await rejectsWith(
      production.client.getTransactionInfo(TRANSACTION_ID),
      "app_store_api_invalid_response",
      502,
    );
    assert.equal(causeCode(error), "apple_environment_mismatch");
  });

  it("rejects malformed transaction identifiers before calling Apple", async () => {
    const { client, mock } = createClient(() => new Response(null, { status: 500 }));
    for (const transactionId of ["", "../1", "2000/1", "20 00", "2000?x=1", "abc", "1".repeat(65), 42]) {
      await rejectsWith(client.getTransactionInfo(transactionId as string), "app_store_invalid_request", 400);
      await rejectsWith(client.getAllSubscriptionStatuses(transactionId as string), "app_store_invalid_request", 400);
      await rejectsWith(client.getTransactionHistory(transactionId as string), "app_store_invalid_request", 400);
    }
    assert.equal(mock.calls.length, 0);
  });

  it("verifies every transaction and renewal info in all subscription statuses", async () => {
    const statusBody = async (overrides: { renewal?: string; transaction?: string } = {}) => ({
      appAppleId: 1_234_567_890,
      bundleId: BUNDLE_ID,
      data: [
        {
          lastTransactions: [
            {
              originalTransactionId: "2000000000000001",
              signedRenewalInfo: overrides.renewal ?? (await apple.sign(renewalInfo())),
              signedTransactionInfo: overrides.transaction ?? (await apple.sign(transaction())),
              status: 2,
            },
          ],
          subscriptionGroupIdentifier: "21000001",
        },
        { lastTransactions: [], subscriptionGroupIdentifier: "21000002" },
      ],
      environment: "Production",
    });

    const { client, mock } = createClient(async () => Response.json(await statusBody()));
    const result = await client.getAllSubscriptionStatuses(TRANSACTION_ID, { status: [1, 4] });
    assert.equal(
      mock.calls[0]?.url,
      `https://api.storekit.apple.com/inApps/v1/subscriptions/${TRANSACTION_ID}?status=1&status=4`,
    );
    assert.equal(result.appAppleId, 1_234_567_890);
    assert.equal(result.data.length, 2);
    assert.equal(result.data[0]?.subscriptionGroupIdentifier, "21000001");
    const [last] = result.data[0]?.lastTransactions ?? [];
    assert.equal(last?.status, 2);
    assert.equal(last?.transaction.expiresDate, START - DAY_MS);
    assert.equal(last?.renewalInfo.autoRenewProductId, "pro.yearly");
    assert.deepEqual(result.data[1]?.lastTransactions, []);

    const genuineRenewal = await apple.sign(renewalInfo());
    const [header, , signature] = genuineRenewal.split(".");
    const tampered = `${header}.${base64UrlEncode(JSON.stringify(renewalInfo({ autoRenewStatus: 0 })))}.${signature}`;
    const cases: [Promise<Record<string, unknown>>, string][] = [
      [statusBody({ renewal: tampered }), "apple_jws_signature"],
      [statusBody({ renewal: await untrusted.sign(renewalInfo()) }), "apple_certificate_invalid"],
      [statusBody({ transaction: await untrusted.sign(transaction()) }), "apple_certificate_invalid"],
      [
        statusBody({ transaction: await apple.sign(transaction({ bundleId: "com.attacker.app" })) }),
        "apple_bundle_mismatch",
      ],
    ];
    for (const [body, expectedCause] of cases) {
      const resolved = await body;
      const { client: failing } = createClient(() => Response.json(resolved));
      const error = await rejectsWith(
        failing.getAllSubscriptionStatuses(TRANSACTION_ID),
        "app_store_api_invalid_response",
        502,
      );
      assert.equal(causeCode(error), expectedCause);
    }

    for (const status of [0, 1.5, -1]) {
      await rejectsWith(
        client.getAllSubscriptionStatuses(TRANSACTION_ID, { status: [status] }),
        "app_store_invalid_request",
        400,
      );
    }
  });

  it("pages transaction history through the v2 endpoint with every filter", async () => {
    const { client, mock } = createClient(async () =>
      Response.json({
        appAppleId: 1_234_567_890,
        bundleId: BUNDLE_ID,
        environment: "Production",
        hasMore: true,
        revision: "revision-2",
        signedTransactions: [
          await apple.sign(transaction()),
          await apple.sign(transaction({ transactionId: "2000000000000003" })),
        ],
      }),
    );
    const page = await client.getTransactionHistory(TRANSACTION_ID, {
      endDate: START,
      inAppOwnershipType: "PURCHASED",
      productIds: ["pro.monthly", "pro.yearly"],
      productTypes: ["AUTO_RENEWABLE"],
      revision: "revision-1",
      revoked: false,
      sort: "DESCENDING",
      startDate: START - YEAR_MS,
      subscriptionGroupIdentifiers: ["21000001"],
    });
    const url = new URL(mock.calls[0]?.url ?? "");
    assert.equal(url.origin + url.pathname, `https://api.storekit.apple.com/inApps/v2/history/${TRANSACTION_ID}`);
    assert.equal(url.searchParams.get("revision"), "revision-1");
    assert.equal(url.searchParams.get("startDate"), String(START - YEAR_MS));
    assert.equal(url.searchParams.get("endDate"), String(START));
    assert.deepEqual(url.searchParams.getAll("productId"), ["pro.monthly", "pro.yearly"]);
    assert.deepEqual(url.searchParams.getAll("productType"), ["AUTO_RENEWABLE"]);
    assert.equal(url.searchParams.get("sort"), "DESCENDING");
    assert.deepEqual(url.searchParams.getAll("subscriptionGroupIdentifier"), ["21000001"]);
    assert.equal(url.searchParams.get("inAppOwnershipType"), "PURCHASED");
    assert.equal(url.searchParams.get("revoked"), "false");
    assert.equal(page.hasMore, true);
    assert.equal(page.revision, "revision-2");
    assert.equal(page.appAppleId, 1_234_567_890);
    assert.deepEqual(
      page.transactions.map((item) => item.transactionId),
      [TRANSACTION_ID, "2000000000000003"],
    );

    await client.getTransactionHistory(TRANSACTION_ID);
    assert.equal(mock.calls[1]?.url, `https://api.storekit.apple.com/inApps/v2/history/${TRANSACTION_ID}`);

    for (const query of [{ startDate: -1 }, { endDate: 1.5 }, { productIds: [""] }, { revision: "" }]) {
      await rejectsWith(client.getTransactionHistory(TRANSACTION_ID, query), "app_store_invalid_request", 400);
    }
    assert.equal(mock.calls.length, 2);
  });

  it("requests a test notification", async () => {
    const { client, mock } = createClient(() =>
      Response.json({ testNotificationToken: "ce3af791-365e-4c60-841b-1674b43c1609_1" }),
    );
    assert.deepEqual(await client.requestTestNotification(), {
      testNotificationToken: "ce3af791-365e-4c60-841b-1674b43c1609_1",
    });
    assert.equal(mock.calls[0]?.method, "POST");
    assert.equal(mock.calls[0]?.url, "https://api.storekit.apple.com/inApps/v1/notifications/test");
  });
});

describe("App Store Server API errors", () => {
  it("maps Apple error bodies and statuses to EdgeError without leaking the token or key", async () => {
    const cases: [Response, number, Record<string, unknown>, Record<string, string> | undefined][] = [
      [
        Response.json({ errorCode: 4040010, errorMessage: "Transaction id not found." }, { status: 404 }),
        404,
        { appleErrorCode: 4040010, appleErrorMessage: "Transaction id not found.", appleStatus: 404 },
        undefined,
      ],
      [
        Response.json({ errorCode: 4000006, errorMessage: "Invalid transaction id." }, { status: 400 }),
        400,
        { appleErrorCode: 4000006, appleErrorMessage: "Invalid transaction id.", appleStatus: 400 },
        undefined,
      ],
      [
        Response.json(
          { errorCode: 4290000, errorMessage: "Rate limit exceeded." },
          { headers: { "Retry-After": String(START + 30_000) }, status: 429 },
        ),
        503,
        {
          appleErrorCode: 4290000,
          appleErrorMessage: "Rate limit exceeded.",
          appleStatus: 429,
          retryAt: START + 30_000,
        },
        { "Retry-After": "30" },
      ],
      [
        new Response("Too many", { headers: { "Retry-After": "120" }, status: 429 }),
        503,
        { appleStatus: 429, retryAt: START + 120_000 },
        { "Retry-After": "120" },
      ],
      [new Response(null, { status: 401 }), 502, { appleStatus: 401 }, undefined],
      [
        Response.json({ errorCode: 5000001, errorMessage: "An unknown error occurred." }, { status: 500 }),
        502,
        {
          appleErrorCode: 5000001,
          appleErrorMessage: "An unknown error occurred.",
          appleStatus: 500,
        },
        undefined,
      ],
    ];
    for (const [response, status, details, headers] of cases) {
      const { client, mock } = createClient(() => response);
      const error = await rejectsWith(client.getTransactionInfo(TRANSACTION_ID), "app_store_api_error", status);
      assert.deepEqual(error.details, details);
      assert.deepEqual(error.headers, headers);
      const exposed = `${error.message} ${JSON.stringify(error.details)} ${JSON.stringify(error.headers)}`;
      assert.ok(!exposed.includes(bearer(mock.calls[0]?.headers)), "error exposes the bearer token");
      assert.ok(!exposed.includes(keyBase64.slice(10, 40)), "error exposes the private key");
    }

    const offline = createClient(() => {
      throw new TypeError("fetch failed");
    });
    const networkError = await rejectsWith(
      offline.client.getTransactionInfo(TRANSACTION_ID),
      "app_store_api_error",
      502,
    );
    assert.equal(networkError.details, undefined);
  });

  it("rejects malformed success bodies as invalid responses", async () => {
    const bodies: [() => Response, (client: ReturnType<typeof createClient>["client"]) => Promise<unknown>][] = [
      [() => new Response("<html>", { status: 200 }), (client) => client.getTransactionInfo(TRANSACTION_ID)],
      [() => Response.json([]), (client) => client.getTransactionInfo(TRANSACTION_ID)],
      [() => Response.json({}), (client) => client.getTransactionInfo(TRANSACTION_ID)],
      [() => Response.json({ signedTransactionInfo: "a.b" }), (client) => client.getTransactionInfo(TRANSACTION_ID)],
      [() => Response.json({ data: {} }), (client) => client.getAllSubscriptionStatuses(TRANSACTION_ID)],
      [
        () => Response.json({ data: [{ lastTransactions: [{ status: 1 }], subscriptionGroupIdentifier: "1" }] }),
        (client) => client.getAllSubscriptionStatuses(TRANSACTION_ID),
      ],
      [
        () => Response.json({ revision: "r", signedTransactions: [] }),
        (client) => client.getTransactionHistory(TRANSACTION_ID),
      ],
      [
        () => Response.json({ hasMore: false, revision: "r", signedTransactions: [42] }),
        (client) => client.getTransactionHistory(TRANSACTION_ID),
      ],
      [() => Response.json({}), (client) => client.requestTestNotification()],
    ];
    for (const [respond, call] of bodies) {
      const { client } = createClient(respond);
      await assert.rejects(call(client), rejection("app_store_api_invalid_response", 502));
    }
  });
});

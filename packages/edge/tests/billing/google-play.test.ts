import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createFetchMock, createTestClock, type RecordedRequest } from "@santi020k/edge-testing";
import {
  createGooglePlayDeveloperApiClient,
  createGoogleServiceAccountTokenSource,
  parseGooglePlayNotification,
} from "../../src/billing/index.js";
import { base64UrlDecode, base64UrlDecodeString, EdgeError } from "../../src/core/index.js";

const packageName = "com.example.app";
const encoder = new TextEncoder();

const edgeError =
  (code: string, status = 400) =>
  (error: unknown) => {
    assert.ok(error instanceof EdgeError, `expected EdgeError, got ${String(error)}`);
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    return true;
  };

const toBase64 = (input: string | Uint8Array) => {
  const bytes = typeof input === "string" ? encoder.encode(input) : input;
  return btoa(String.fromCharCode(...bytes));
};

const envelope = (notification: unknown, message: Record<string, unknown> = {}) => ({
  message: {
    attributes: { is_test_purchase: "false" },
    data: toBase64(JSON.stringify(notification)),
    message_id: "136969346945",
    messageId: "136969346945",
    publish_time: "2026-12-18T12:00:00.000Z",
    publishTime: "2026-12-18T12:00:00.000Z",
    ...message,
  },
  subscription: "projects/example/subscriptions/play-notifications",
});

const developerNotification = (payload: Record<string, unknown>, overrides: Record<string, unknown> = {}) => ({
  eventTimeMillis: "1503349566168",
  packageName,
  version: "1.0",
  ...payload,
  ...overrides,
});

const parse = (body: unknown) => parseGooglePlayNotification(body, { expectedPackageName: packageName });

describe("parseGooglePlayNotification", () => {
  it("decodes a subscription notification with named types and envelope metadata", () => {
    const body = envelope(
      developerNotification({
        subscriptionNotification: { notificationType: 4, purchaseToken: "token-abc", version: "1.0" },
      }),
    );
    const parsed = parse(body);
    assert.deepEqual(parsed, {
      attributes: { is_test_purchase: "false" },
      messageId: "136969346945",
      notification: {
        eventTimeMillis: 1_503_349_566_168,
        kind: "subscription",
        packageName,
        subscriptionNotification: {
          notificationType: 4,
          notificationTypeName: "SUBSCRIPTION_PURCHASED",
          purchaseToken: "token-abc",
          version: "1.0",
        },
        version: "1.0",
      },
      publishTime: "2026-12-18T12:00:00.000Z",
      subscription: "projects/example/subscriptions/play-notifications",
    });
    // The raw request text parses the same way.
    assert.deepEqual(parse(JSON.stringify(body)), parsed);
  });

  it("names every documented subscription and one-time product code", () => {
    const subscriptionNames = new Map([
      [1, "SUBSCRIPTION_RECOVERED"],
      [2, "SUBSCRIPTION_RENEWED"],
      [3, "SUBSCRIPTION_CANCELED"],
      [5, "SUBSCRIPTION_ON_HOLD"],
      [6, "SUBSCRIPTION_IN_GRACE_PERIOD"],
      [7, "SUBSCRIPTION_RESTARTED"],
      [8, "SUBSCRIPTION_PRICE_CHANGE_CONFIRMED"],
      [9, "SUBSCRIPTION_DEFERRED"],
      [10, "SUBSCRIPTION_PAUSED"],
      [11, "SUBSCRIPTION_PAUSE_SCHEDULE_CHANGED"],
      [12, "SUBSCRIPTION_REVOKED"],
      [13, "SUBSCRIPTION_EXPIRED"],
      [17, "SUBSCRIPTION_ITEMS_CHANGED"],
      [18, "SUBSCRIPTION_CANCELLATION_SCHEDULED"],
      [19, "SUBSCRIPTION_PRICE_CHANGE_UPDATED"],
      [20, "SUBSCRIPTION_PENDING_PURCHASE_CANCELED"],
      [21, "SUBSCRIPTION_PLAN_TRANSITION_UPDATED"],
      [22, "SUBSCRIPTION_PRICE_STEP_UP_CONSENT_UPDATED"],
      [99, "UNKNOWN"],
    ]);
    for (const [code, name] of subscriptionNames) {
      const { notification } = parse(
        envelope(developerNotification({ subscriptionNotification: { notificationType: code, purchaseToken: "t" } })),
      );
      assert.equal(notification.kind, "subscription");
      if (notification.kind === "subscription") {
        assert.equal(notification.subscriptionNotification.notificationTypeName, name);
        assert.equal(notification.subscriptionNotification.notificationType, code);
      }
    }

    const oneTimeNames = new Map([
      [1, "ONE_TIME_PRODUCT_PURCHASED"],
      [2, "ONE_TIME_PRODUCT_CANCELED"],
      [3, "ONE_TIME_PRODUCT_REWARDED"],
      [4, "UNKNOWN"],
    ]);
    for (const [code, name] of oneTimeNames) {
      const { notification } = parse(
        envelope(
          developerNotification({
            oneTimeProductNotification: {
              notificationType: code,
              purchaseToken: "t",
              sku: "sword_001",
              version: "1.0",
            },
          }),
        ),
      );
      assert.equal(notification.kind, "oneTimeProduct");
      if (notification.kind === "oneTimeProduct") {
        assert.deepEqual(notification.oneTimeProductNotification, {
          notificationType: code,
          notificationTypeName: name,
          purchaseToken: "t",
          sku: "sword_001",
          version: "1.0",
        });
      }
    }
  });

  it("decodes voided purchase, pending refund review, test and unknown notifications", () => {
    const voided = parse(
      envelope(
        developerNotification({
          voidedPurchaseNotification: {
            orderId: "GS.0000-0000-0000",
            productType: 1,
            purchaseToken: "voided-token",
            refundType: 2,
          },
        }),
      ),
    ).notification;
    assert.equal(voided.kind, "voidedPurchase");
    if (voided.kind === "voidedPurchase") {
      assert.deepEqual(voided.voidedPurchaseNotification, {
        orderId: "GS.0000-0000-0000",
        productType: 1,
        productTypeName: "PRODUCT_TYPE_SUBSCRIPTION",
        purchaseToken: "voided-token",
        refundType: 2,
        refundTypeName: "REFUND_TYPE_QUANTITY_BASED_PARTIAL_REFUND",
      });
    }

    const review = parse(
      envelope(
        developerNotification({
          pendingRefundReviewNotification: {
            obfuscatedAccountId: "acct-1",
            orderId: "GPA.1234-5678-9012-34567",
            pendingRefundToken: "review-token",
            refundReason: 7,
            version: "1.0",
          },
        }),
      ),
    ).notification;
    assert.equal(review.kind, "pendingRefundReview");
    if (review.kind === "pendingRefundReview") {
      assert.equal(review.pendingRefundReviewNotification.pendingRefundToken, "review-token");
      assert.equal(review.pendingRefundReviewNotification.refundReason, 7);
    }

    // A test notification from Play Console carries no attributes; numeric eventTimeMillis is accepted too.
    const test = parse(
      envelope(
        developerNotification({ testNotification: { version: "1.0" } }, { eventTimeMillis: 1_503_350_156_918 }),
        {
          attributes: undefined,
          publishTime: undefined,
        },
      ),
    );
    assert.deepEqual(test.attributes, {});
    assert.equal(test.publishTime, undefined);
    assert.deepEqual(test.notification, {
      eventTimeMillis: 1_503_350_156_918,
      kind: "test",
      packageName,
      testNotification: { version: "1.0" },
      version: "1.0",
    });

    // Payloads added by Google after this release are surfaced as "unknown" so they can be acknowledged.
    const future = parse(envelope(developerNotification({ futureNotification: { version: "1.0" } })));
    assert.equal(future.notification.kind, "unknown");
  });

  it("rejects notifications for another package", () => {
    const body = envelope({ ...developerNotification({ testNotification: {} }), packageName: "com.attacker.app" });
    assert.throws(() => parse(body), edgeError("google_play_package_mismatch"));
    assert.throws(() => parseGooglePlayNotification(body, { expectedPackageName: "" }), TypeError);
  });

  it("rejects malformed envelopes and strict base64 violations", () => {
    const malformed = edgeError("google_play_notification_malformed");
    const valid = developerNotification({ testNotification: { version: "1.0" } });
    // Trailing whitespace keeps the JSON valid while making its length need base64 padding.
    const raw = JSON.stringify(valid);
    const json = raw.length % 3 === 0 ? `${raw} ` : raw;

    assert.throws(() => parse("not json"), malformed);
    assert.throws(() => parse(null), malformed);
    assert.throws(() => parse([]), malformed);
    assert.throws(() => parse({ subscription: "projects/x/subscriptions/y" }), malformed);
    assert.throws(() => parse({ message: { data: toBase64(json), messageId: "1" } }), malformed);
    assert.throws(() => parse(envelope(valid, { messageId: undefined })), malformed);
    assert.throws(() => parse(envelope(valid, { messageId: 42 })), malformed);
    assert.throws(() => parse(envelope(valid, { data: undefined })), malformed);
    assert.throws(() => parse(envelope(valid, { data: "" })), malformed);
    assert.throws(() => parse(envelope(valid, { publishTime: 1 })), malformed);
    assert.throws(() => parse(envelope(valid, { attributes: ["x"] })), malformed);
    assert.throws(() => parse(envelope(valid, { attributes: { is_test_purchase: true } })), malformed);

    const standard = toBase64(json);
    assert.equal(parse(envelope(valid, { data: standard })).notification.kind, "test");
    // Missing padding, base64url characters, whitespace and stray characters are all rejected.
    assert.ok(standard.endsWith("="), "fixture must need padding");
    assert.throws(() => parse(envelope(valid, { data: standard.replace(/=+$/u, "") })), malformed);
    const urlSafe = toBase64(new Uint8Array([0xfb, 0xff, 0xbf]));
    assert.equal(urlSafe, "+/+/");
    assert.throws(() => parse(envelope(valid, { data: "-_-_" })), malformed);
    assert.throws(() => parse(envelope(valid, { data: `${standard.slice(0, 8)}\n${standard.slice(8)}` })), malformed);
    assert.throws(() => parse(envelope(valid, { data: `${standard}AAAA!` })), malformed);
    // Valid base64 that is not UTF-8 JSON, or JSON that is not an object.
    assert.throws(() => parse(envelope(valid, { data: urlSafe })), malformed);
    assert.throws(() => parse(envelope(valid, { data: toBase64("{oops") })), malformed);
    assert.throws(() => parse(envelope(valid, { data: toBase64("[1,2]") })), malformed);
  });

  it("rejects malformed developer notifications", () => {
    const malformed = edgeError("google_play_notification_malformed");
    const subscription = { subscriptionNotification: { notificationType: 2, purchaseToken: "t" } };
    const check = (notification: unknown) => assert.throws(() => parse(envelope(notification)), malformed);

    check(developerNotification(subscription, { eventTimeMillis: "soon" }));
    check(developerNotification(subscription, { eventTimeMillis: "-1" }));
    check(developerNotification(subscription, { eventTimeMillis: 1.5 }));
    check(developerNotification(subscription, { eventTimeMillis: undefined }));
    check(developerNotification(subscription, { packageName: undefined }));
    check(developerNotification(subscription, { version: 1 }));
    check(developerNotification({ ...subscription, testNotification: { version: "1.0" } }));
    check(developerNotification({ subscriptionNotification: "nope" }));
    check(developerNotification({ subscriptionNotification: { notificationType: "2", purchaseToken: "t" } }));
    check(developerNotification({ subscriptionNotification: { notificationType: 2, purchaseToken: "" } }));
    check(developerNotification({ oneTimeProductNotification: { notificationType: 1, purchaseToken: "t" } }));
    check(developerNotification({ voidedPurchaseNotification: { productType: 1 } }));
    check(
      developerNotification({ voidedPurchaseNotification: { productType: 1, purchaseToken: "t", refundType: -1 } }),
    );
    check(developerNotification({ pendingRefundReviewNotification: { orderId: "GPA.1" } }));
  });
});

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const API_BASE = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${packageName}`;
const clientEmail = "play-api@example-project.iam.gserviceaccount.com";

const toPem = (der: ArrayBuffer) => {
  const body = toBase64(new Uint8Array(der)).replace(/(.{64})/gu, "$1\n");
  return `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n`;
};

const createServiceAccount = async () => {
  const keyPair = await crypto.subtle.generateKey(
    { hash: "SHA-256", modulusLength: 2048, name: "RSASSA-PKCS1-v1_5", publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ["sign", "verify"],
  );
  const privateKeyPem = toPem(await crypto.subtle.exportKey("pkcs8", keyPair.privateKey));
  return { privateKeyPem, publicKey: keyPair.publicKey };
};

const tokenResponse = (accessToken: string, expiresIn = 3599) =>
  Response.json({ access_token: accessToken, expires_in: expiresIn, token_type: "Bearer" });

const isTokenRequest = (request: RecordedRequest) => request.url === TOKEN_URL;

describe("createGooglePlayDeveloperApiClient", () => {
  const setup = async (
    apiHandler: (request: RecordedRequest) => Promise<Response> | Response = () => Response.json({ kind: "ok" }),
    tokenHandler: (request: RecordedRequest, issued: number) => Promise<Response> | Response = (_request, issued) =>
      tokenResponse(`ya29.secret-access-token-${issued}`),
  ) => {
    const account = await createServiceAccount();
    const clock = createTestClock(1_700_000_000_000);
    let issued = 0;
    const mock = createFetchMock((request) => {
      if (isTokenRequest(request)) {
        issued += 1;
        return tokenHandler(request, issued);
      }
      return apiHandler(request);
    });
    const client = createGooglePlayDeveloperApiClient({
      fetcher: mock.fetch,
      now: () => clock.now(),
      packageName,
      serviceAccount: { clientEmail, privateKeyId: "key-id-1", privateKeyPem: account.privateKeyPem },
    });
    const tokenCalls = () => mock.calls.filter(isTokenRequest);
    const apiCalls = () => mock.calls.filter((request) => !isTokenRequest(request));
    return { account, apiCalls, client, clock, mock, tokenCalls };
  };

  it("exchanges a signed RS256 assertion for an access token and calls subscriptionsv2.get", async () => {
    const subscription = { lineItems: [{ productId: "premium" }], subscriptionState: "SUBSCRIPTION_STATE_ACTIVE" };
    const { account, apiCalls, client, clock, tokenCalls } = await setup(() => Response.json(subscription));

    assert.deepEqual(await client.getSubscriptionV2("token/with?odd#chars"), subscription);

    const [tokenRequest] = tokenCalls();
    assert.equal(tokenRequest?.method, "POST");
    assert.equal(tokenRequest?.headers["content-type"], "application/x-www-form-urlencoded");
    const form = new URLSearchParams(tokenRequest?.body ?? "");
    assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
    const [headerPart = "", claimsPart = "", signaturePart = ""] = (form.get("assertion") ?? "").split(".");
    assert.deepEqual(JSON.parse(base64UrlDecodeString(headerPart)), { alg: "RS256", kid: "key-id-1", typ: "JWT" });
    const nowSec = Math.floor(clock.now() / 1000);
    assert.deepEqual(JSON.parse(base64UrlDecodeString(claimsPart)), {
      aud: TOKEN_URL,
      exp: nowSec + 3600,
      iat: nowSec,
      iss: clientEmail,
      scope: "https://www.googleapis.com/auth/androidpublisher",
    });
    assert.equal(
      await crypto.subtle.verify(
        "RSASSA-PKCS1-v1_5",
        account.publicKey,
        new Uint8Array(base64UrlDecode(signaturePart)),
        encoder.encode(`${headerPart}.${claimsPart}`),
      ),
      true,
    );

    const [apiRequest] = apiCalls();
    assert.equal(apiRequest?.method, "GET");
    assert.equal(apiRequest?.url, `${API_BASE}/purchases/subscriptionsv2/tokens/token%2Fwith%3Fodd%23chars`);
    assert.equal(apiRequest?.headers.authorization, "Bearer ya29.secret-access-token-1");
  });

  it("caches the access token until shortly before it expires and shares one refresh", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { apiCalls, client, clock, tokenCalls } = await setup(undefined, async (_request, issued) => {
      if (issued === 1) {
        await gate;
      }
      return tokenResponse(`ya29.secret-access-token-${issued}`);
    });

    const concurrent = Array.from({ length: 4 }, () => client.getSubscriptionV2("purchase-token"));
    release?.();
    await Promise.all(concurrent);
    assert.equal(tokenCalls().length, 1);
    assert.equal(apiCalls().length, 4);

    // expires_in 3599 minus the 60 second margin: reused for 3539 seconds.
    clock.advance(3_538_999);
    await client.getSubscriptionV2("purchase-token");
    assert.equal(tokenCalls().length, 1);
    clock.advance(1);
    await client.getSubscriptionV2("purchase-token");
    assert.equal(tokenCalls().length, 2);
    assert.equal(apiCalls().at(-1)?.headers.authorization, "Bearer ya29.secret-access-token-2");
  });

  it("does not cache failed token exchanges and retries a 401 once with a fresh token", async () => {
    let failToken = true;
    let rejectNextApiCall = false;
    const { apiCalls, client, tokenCalls } = await setup(
      () => {
        if (rejectNextApiCall) {
          rejectNextApiCall = false;
          return Response.json({ error: { code: 401, status: "UNAUTHENTICATED" } }, { status: 401 });
        }
        return Response.json({ subscriptionState: "SUBSCRIPTION_STATE_ACTIVE" });
      },
      (_request, issued) =>
        failToken
          ? Response.json({ error: "invalid_grant", error_description: "Invalid JWT Signature." }, { status: 400 })
          : tokenResponse(`ya29.secret-access-token-${issued}`),
    );

    await assert.rejects(client.getSubscriptionV2("purchase-token"), (error: unknown) => {
      edgeError("google_play_auth_failed", 502)(error);
      assert.deepEqual((error as EdgeError).details, { oauthError: "invalid_grant", upstreamStatus: 400 });
      return true;
    });
    failToken = false;
    await client.getSubscriptionV2("purchase-token");
    assert.equal(tokenCalls().length, 2);

    rejectNextApiCall = true;
    await client.getSubscriptionV2("purchase-token");
    assert.equal(tokenCalls().length, 3);
    const lastTwo = apiCalls().slice(-2);
    assert.equal(lastTwo[0]?.headers.authorization, "Bearer ya29.secret-access-token-2");
    assert.equal(lastTwo[1]?.headers.authorization, "Bearer ya29.secret-access-token-3");
  });

  it("acknowledges subscriptions and one-time products, and reads product purchases", async () => {
    const product = { acknowledgementState: 0, orderId: "GPA.1", productId: "coins_100", purchaseState: 0 };
    const { apiCalls, client } = await setup((request) =>
      request.method === "GET" ? Response.json(product) : new Response(null, { status: 204 }),
    );

    await client.acknowledgeSubscription({ purchaseToken: "sub-token", subscriptionId: "premium" });
    await client.acknowledgeProduct({ developerPayload: "order-42", productId: "coins_100", purchaseToken: "p-token" });
    assert.deepEqual(await client.getProductPurchase({ productId: "coins_100", purchaseToken: "p-token" }), product);

    const [subscriptionAck, productAck, productGet] = apiCalls();
    assert.equal(subscriptionAck?.method, "POST");
    assert.equal(subscriptionAck?.url, `${API_BASE}/purchases/subscriptions/premium/tokens/sub-token:acknowledge`);
    assert.equal(subscriptionAck?.headers["content-type"], "application/json");
    assert.equal(subscriptionAck?.body, "{}");
    assert.equal(productAck?.url, `${API_BASE}/purchases/products/coins_100/tokens/p-token:acknowledge`);
    assert.equal(productAck?.body, '{"developerPayload":"order-42"}');
    assert.equal(productGet?.method, "GET");
    assert.equal(productGet?.url, `${API_BASE}/purchases/products/coins_100/tokens/p-token`);
  });

  it("maps Google API errors to stable codes without leaking credentials", async () => {
    const googleError = (status: number, googleStatus: string, reason: string, headers: Record<string, string> = {}) =>
      Response.json(
        {
          error: {
            code: status,
            errors: [{ domain: "global", message: "detail with purchase-token", reason }],
            message: "The purchase token was not found.",
            status: googleStatus,
          },
        },
        { headers, status },
      );
    let next: () => Response = () => googleError(404, "NOT_FOUND", "purchaseTokenNotFound");
    const { account, client, mock } = await setup(() => next());

    const expectError = async (code: string, status: number, details?: Record<string, unknown>) => {
      let caught: unknown;
      await assert.rejects(client.getSubscriptionV2("purchase-token"), (error: unknown) => {
        caught = error;
        return edgeError(code, status)(error);
      });
      if (details) {
        assert.deepEqual((caught as EdgeError).details, details);
      }
      const serialized = JSON.stringify({
        details: (caught as EdgeError).details,
        headers: (caught as EdgeError).headers,
        message: (caught as EdgeError).message,
      });
      for (const secret of ["ya29.secret-access-token", "BEGIN PRIVATE KEY", "purchase-token"]) {
        assert.ok(!serialized.includes(secret), `error leaked ${secret}`);
      }
      return caught as EdgeError;
    };

    await expectError("google_play_purchase_not_found", 404, {
      googleReason: "purchaseTokenNotFound",
      googleStatus: "NOT_FOUND",
      upstreamStatus: 404,
    });
    next = () => googleError(410, "NOT_FOUND", "subscriptionPurchaseNoLongerAvailable");
    await expectError("google_play_purchase_not_found", 404);
    next = () => googleError(400, "INVALID_ARGUMENT", "purchaseTokenDoesNotMatchPackage");
    await expectError("google_play_invalid_request", 400);
    next = () => googleError(403, "PERMISSION_DENIED", "permissionDenied");
    await expectError("google_play_permission_denied", 502);
    next = () => googleError(429, "RESOURCE_EXHAUSTED", "rateLimitExceeded", { "Retry-After": "30" });
    const rateLimited = await expectError("google_play_rate_limited", 503);
    assert.deepEqual(rateLimited.headers, { "Retry-After": "30" });
    next = () => new Response("<html>oops</html>", { status: 500 });
    await expectError("google_play_unavailable", 503, { upstreamStatus: 500 });
    next = () => googleError(409, "ABORTED", "a reason with spaces and the purchase-token inside");
    await expectError("google_play_api_error", 502, { googleStatus: "ABORTED", upstreamStatus: 409 });
    next = () => new Response("not json", { status: 200 });
    await expectError("google_play_invalid_response", 502);
    next = () => Response.json(["not", "an", "object"]);
    await expectError("google_play_invalid_response", 502);

    assert.ok(account.privateKeyPem.includes("BEGIN PRIVATE KEY"));
    assert.ok(mock.calls.length > 0);
  });

  it("reports unreachable endpoints and malformed token responses", async () => {
    const account = await createServiceAccount();
    const build = (fetcher: typeof globalThis.fetch) =>
      createGooglePlayDeveloperApiClient({
        fetcher,
        packageName,
        serviceAccount: { clientEmail, privateKeyPem: account.privateKeyPem },
      });

    await assert.rejects(
      build(() => Promise.reject(new TypeError("network down"))).getSubscriptionV2("t"),
      edgeError("google_play_unavailable", 503),
    );
    await assert.rejects(
      build(createFetchMock(() => new Response("busy", { status: 503 })).fetch).getSubscriptionV2("t"),
      edgeError("google_play_unavailable", 503),
    );
    for (const body of [
      { expires_in: 3599 },
      { access_token: "ya29.x", expires_in: "3599" },
      { access_token: "ya29.x" },
    ]) {
      await assert.rejects(
        build(createFetchMock(() => Response.json(body)).fetch).getSubscriptionV2("t"),
        edgeError("google_play_auth_failed", 502),
      );
    }
    await assert.rejects(
      build(
        createFetchMock(() => Response.json({ access_token: "ya29.x", expires_in: 3599, token_type: "MAC" })).fetch,
      ).getSubscriptionV2("t"),
      edgeError("google_play_auth_failed", 502),
    );

    const apiDown = createFetchMock((request) =>
      isTokenRequest(request) ? tokenResponse("ya29.x") : Promise.reject(new TypeError("reset")),
    );
    await assert.rejects(build(apiDown.fetch).getSubscriptionV2("t"), edgeError("google_play_unavailable", 503));
  });

  it("validates arguments and the service account key", async () => {
    const account = await createServiceAccount();
    const mock = createFetchMock((request) =>
      isTokenRequest(request) ? tokenResponse("ya29.x") : Response.json({ kind: "ok" }),
    );
    const build = (privateKeyPem: string) =>
      createGooglePlayDeveloperApiClient({
        fetcher: mock.fetch,
        packageName,
        serviceAccount: { clientEmail, privateKeyPem },
      });

    // Service account JSON stored in an env var often keeps "\n" escaped.
    const escaped = account.privateKeyPem.replace(/\n/gu, "\\n");
    assert.deepEqual(await build(escaped).getSubscriptionV2("t"), { kind: "ok" });

    const client = build(account.privateKeyPem);
    await assert.rejects(client.getSubscriptionV2(""), edgeError("google_play_invalid_argument"));
    await assert.rejects(
      client.acknowledgeSubscription({ purchaseToken: "t", subscriptionId: "" }),
      edgeError("google_play_invalid_argument"),
    );
    await assert.rejects(
      client.getProductPurchase({ productId: "coins", purchaseToken: "x".repeat(4097) }),
      edgeError("google_play_invalid_argument"),
    );
    await assert.rejects(
      client.acknowledgeProduct({
        developerPayload: 42 as unknown as string,
        productId: "coins",
        purchaseToken: "t",
      }),
      edgeError("google_play_invalid_argument"),
    );

    const invalidKey = edgeError("google_play_service_account_invalid", 500);
    await assert.rejects(build("not a pem").getSubscriptionV2("t"), invalidKey);
    await assert.rejects(
      build(account.privateKeyPem.replace(/PRIVATE KEY/gu, "RSA PRIVATE KEY")).getSubscriptionV2("t"),
      (error: unknown) => {
        invalidKey(error);
        assert.match((error as EdgeError).message, /PKCS#8/u);
        return true;
      },
    );
    await assert.rejects(
      build("-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----").getSubscriptionV2("t"),
      invalidKey,
    );
    const ecKey = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
    await assert.rejects(
      build(toPem(await crypto.subtle.exportKey("pkcs8", ecKey.privateKey))).getSubscriptionV2("t"),
      invalidKey,
    );

    assert.throws(
      () =>
        createGooglePlayDeveloperApiClient({
          packageName: "",
          serviceAccount: { clientEmail, privateKeyPem: account.privateKeyPem },
        }),
      TypeError,
    );
    assert.throws(
      () =>
        createGooglePlayDeveloperApiClient({ packageName, serviceAccount: { clientEmail: "", privateKeyPem: "x" } }),
      TypeError,
    );
  });
});

describe("createGoogleServiceAccountTokenSource", () => {
  const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
  const STORAGE_SCOPE = "https://www.googleapis.com/auth/devstorage.read_only";

  const setup = async (tokenHandler: (issued: number) => Response | Promise<Response>) => {
    const account = await createServiceAccount();
    const clock = createTestClock(1_700_000_000_000);
    let issued = 0;
    const mock = createFetchMock(() => {
      issued += 1;
      return tokenHandler(issued);
    });
    const source = createGoogleServiceAccountTokenSource({
      fetcher: mock.fetch,
      now: () => clock.now(),
      scopes: [FCM_SCOPE, STORAGE_SCOPE],
      serviceAccount: { clientEmail, privateKeyPem: account.privateKeyPem },
    });
    return { account, clock, mock, source };
  };

  it("signs an assertion for the requested scopes and caches the token until shortly before it expires", async () => {
    const { account, clock, mock, source } = await setup((issued) => tokenResponse(`ya29.token-${issued}`, 3600));
    const [first, second] = await Promise.all([source.getAccessToken(), source.getAccessToken()]);
    assert.equal(first, "ya29.token-1");
    assert.equal(second, "ya29.token-1");
    assert.equal(mock.calls.length, 1);

    const assertion = new URLSearchParams(mock.calls[0]?.body ?? "").get("assertion") ?? "";
    const [headerPart = "", claimsPart = "", signaturePart = ""] = assertion.split(".");
    const claims = JSON.parse(base64UrlDecodeString(claimsPart)) as Record<string, unknown>;
    assert.equal(claims.scope, `${FCM_SCOPE} ${STORAGE_SCOPE}`);
    assert.equal(claims.iss, clientEmail);
    const signatureValid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      account.publicKey,
      new Uint8Array(base64UrlDecode(signaturePart)),
      new TextEncoder().encode(`${headerPart}.${claimsPart}`),
    );
    assert.equal(signatureValid, true);

    clock.advance(3_539_000);
    assert.equal(await source.getAccessToken(), "ya29.token-1");
    clock.advance(1000);
    assert.equal(await source.getAccessToken(), "ya29.token-2");
    source.forget("ya29.token-2");
    assert.equal(await source.getAccessToken(), "ya29.token-3");
  });

  it("reports refusals and outages with generic Google codes", async () => {
    const refused = await setup(() => Response.json({ error: "invalid_grant" }, { status: 400 }));
    await assert.rejects(refused.source.getAccessToken(), (error: unknown) => {
      assert.ok(error instanceof EdgeError);
      assert.equal(error.code, "google_auth_failed");
      assert.deepEqual(error.details, { oauthError: "invalid_grant", upstreamStatus: 400 });
      return true;
    });
    const down = await setup(() => new Response("busy", { status: 503 }));
    await assert.rejects(
      down.source.getAccessToken(),
      (error: unknown) => error instanceof EdgeError && error.code === "google_auth_unavailable",
    );
  });

  it("refuses a bad key, missing credentials, and non-https scopes", async () => {
    const account = await createServiceAccount();
    const bad = createGoogleServiceAccountTokenSource({
      fetcher: createFetchMock(() => tokenResponse("never")).fetch,
      scopes: [FCM_SCOPE],
      serviceAccount: { clientEmail, privateKeyPem: "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----" },
    });
    await assert.rejects(
      bad.getAccessToken(),
      (error: unknown) => error instanceof EdgeError && error.code === "google_service_account_invalid",
    );
    assert.throws(
      () =>
        createGoogleServiceAccountTokenSource({
          scopes: [FCM_SCOPE],
          serviceAccount: { clientEmail, privateKeyPem: "" },
        }),
      TypeError,
    );
    assert.throws(
      () =>
        createGoogleServiceAccountTokenSource({
          scopes: ["firebase.messaging"],
          serviceAccount: { clientEmail, privateKeyPem: account.privateKeyPem },
        }),
      TypeError,
    );
    assert.throws(
      () =>
        createGoogleServiceAccountTokenSource({
          scopes: [],
          serviceAccount: { clientEmail, privateKeyPem: account.privateKeyPem },
        }),
      TypeError,
    );
  });
});

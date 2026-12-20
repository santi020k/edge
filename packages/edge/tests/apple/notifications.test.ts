import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createTestClock } from "@santi020k/edge-testing";
import { verifyAppStoreServerNotification, verifyAppStoreSignedRenewalInfo } from "../../src/apple/index.js";
import { sha256Hex } from "../../src/apple/x509.js";
import { base64UrlEncode, EdgeError } from "../../src/core/index.js";
import { createAppleLikeChain } from "./x509-fixtures.js";

const clock = createTestClock(Date.UTC(2026, 11, 18, 12, 0, 0));
const DAY_MS = 24 * 60 * 60 * 1000;
const YEAR_MS = 365 * DAY_MS;
const BUNDLE_ID = "com.santi020k.postlens";
const APP_APPLE_ID = 1_234_567_890;
const ORIGINAL_TRANSACTION_ID = "2000000000000001";

const apple = await createAppleLikeChain({ validFrom: clock.now() - YEAR_MS });
const untrusted = await createAppleLikeChain({ validFrom: clock.now() - YEAR_MS });
const trustedRootFingerprints = [await sha256Hex(apple.rootDer)];

const transaction = (overrides: Record<string, unknown> = {}) => ({
  appAccountToken: "1b4e28ba-2fa1-4d3b-a3f5-ef19b5a7633b",
  bundleId: BUNDLE_ID,
  environment: "Production",
  expiresDate: clock.now() - DAY_MS,
  originalTransactionId: ORIGINAL_TRANSACTION_ID,
  productId: "pro.monthly",
  purchaseDate: clock.now() - 31 * DAY_MS,
  signedDate: clock.now(),
  transactionId: "2000000000000002",
  type: "Auto-Renewable Subscription",
  ...overrides,
});

const renewalInfo = (overrides: Record<string, unknown> = {}) => ({
  autoRenewProductId: "pro.monthly",
  autoRenewStatus: 0,
  environment: "Production",
  expirationIntent: 1,
  originalTransactionId: ORIGINAL_TRANSACTION_ID,
  productId: "pro.monthly",
  signedDate: clock.now(),
  ...overrides,
});

const envelope = (body: Record<string, unknown>, overrides: Record<string, unknown> = {}) => ({
  notificationType: "EXPIRED",
  notificationUUID: "5f6f6e2a-58b6-4c51-9e4f-8d2c1f0b7a10",
  signedDate: clock.now(),
  subtype: "VOLUNTARY",
  version: "2.0",
  ...body,
  ...overrides,
});

async function dataNotification(
  options: {
    data?: Record<string, unknown>;
    renewal?: Record<string, unknown>;
    transaction?: Record<string, unknown>;
  } = {},
  overrides: Record<string, unknown> = {},
) {
  return apple.sign(
    envelope(
      {
        data: {
          appAppleId: APP_APPLE_ID,
          bundleId: BUNDLE_ID,
          bundleVersion: "42",
          environment: "Production",
          signedRenewalInfo: await apple.sign(renewalInfo(options.renewal)),
          signedTransactionInfo: await apple.sign(transaction(options.transaction)),
          status: 2,
          ...options.data,
        },
      },
      overrides,
    ),
  );
}

const verify = (signedPayload: unknown, extra: Record<string, unknown> = {}) =>
  verifyAppStoreServerNotification({
    expectedBundleId: BUNDLE_ID,
    now: () => clock.now(),
    signedPayload: signedPayload as string,
    trustedRootFingerprints,
    ...extra,
  });

const rejection = (code: string) => (error: unknown) => {
  assert.ok(error instanceof EdgeError, `expected EdgeError, got ${String(error)}`);
  assert.equal(error.code, code, error.message);
  return true;
};

function tamper(jws: string, payload: Record<string, unknown>): string {
  const [header, , signature] = jws.split(".");
  return `${header}.${base64UrlEncode(JSON.stringify(payload))}.${signature}`;
}

describe("verifyAppStoreSignedRenewalInfo", () => {
  const verifyRenewal = (jws: string, extra: Record<string, unknown> = {}) =>
    verifyAppStoreSignedRenewalInfo({ jws, now: () => clock.now(), trustedRootFingerprints, ...extra });

  it("returns the typed renewal fields and drops unknown or mistyped ones", async () => {
    const result = await verifyRenewal(
      await apple.sign(
        renewalInfo({
          eligibleWinBackOfferIds: ["returning.offer.1"],
          isInBillingRetryPeriod: false,
          priceIncreaseStatus: "1",
          renewalPrice: 4990,
          someFutureField: { nested: true },
        }),
      ),
      { expectedEnvironment: "Production" },
    );
    assert.deepEqual(result, {
      autoRenewProductId: "pro.monthly",
      autoRenewStatus: 0,
      eligibleWinBackOfferIds: ["returning.offer.1"],
      environment: "Production",
      expirationIntent: 1,
      isInBillingRetryPeriod: false,
      originalTransactionId: ORIGINAL_TRANSACTION_ID,
      productId: "pro.monthly",
      renewalPrice: 4990,
      signedDate: clock.now(),
    });
  });

  it("rejects the wrong environment, incomplete payloads, tampering and untrusted chains", async () => {
    await assert.rejects(
      verifyRenewal(await apple.sign(renewalInfo({ environment: "Sandbox" })), { expectedEnvironment: "Production" }),
      rejection("apple_environment_mismatch"),
    );
    await assert.rejects(
      verifyRenewal(await apple.sign(renewalInfo({ originalTransactionId: undefined }))),
      rejection("apple_jws_payload"),
    );
    await assert.rejects(
      verifyRenewal(await apple.sign(renewalInfo({ environment: "Xcode" }))),
      rejection("apple_jws_payload"),
    );
    const genuine = await apple.sign(renewalInfo());
    await assert.rejects(
      verifyRenewal(tamper(genuine, renewalInfo({ autoRenewStatus: 1 }))),
      rejection("apple_jws_signature"),
    );
    await assert.rejects(verifyRenewal(await untrusted.sign(renewalInfo())), rejection("apple_certificate_invalid"));
  });
});

describe("verifyAppStoreServerNotification", () => {
  it("verifies the notification and its nested transaction and renewal info", async () => {
    const result = await verify(await dataNotification(), {
      expectedAppAppleId: APP_APPLE_ID,
      expectedEnvironment: "Production",
    });
    assert.equal(result.notificationType, "EXPIRED");
    assert.equal(result.subtype, "VOLUNTARY");
    assert.equal(result.notificationUUID, "5f6f6e2a-58b6-4c51-9e4f-8d2c1f0b7a10");
    assert.equal(result.signedDate, clock.now());
    assert.equal(result.environment, "Production");
    assert.equal(result.bundleId, BUNDLE_ID);
    assert.equal(result.appAppleId, APP_APPLE_ID);
    assert.equal(result.status, 2);
    // An expired subscription is the point of an EXPIRED notification, so it is returned, not rejected.
    assert.equal(result.transaction?.transactionId, "2000000000000002");
    assert.equal(result.transaction?.appAccountToken, "1b4e28ba-2fa1-4d3b-a3f5-ef19b5a7633b");
    assert.equal(result.transaction?.type, "Auto-Renewable Subscription");
    assert.equal(result.renewalInfo?.autoRenewStatus, 0);
    assert.equal(result.payload.version, "2.0");
    assert.equal(typeof (result.payload.data as { signedTransactionInfo: unknown }).signedTransactionInfo, "string");
  });

  it("returns refunded transactions with their revocation fields", async () => {
    const result = await verify(
      await dataNotification(
        {
          data: { signedRenewalInfo: undefined, status: undefined },
          transaction: { expiresDate: undefined, revocationDate: clock.now() - 60_000, revocationReason: 1 },
        },
        { notificationType: "REFUND", subtype: undefined },
      ),
    );
    assert.equal(result.notificationType, "REFUND");
    assert.equal(result.subtype, undefined);
    assert.equal(result.transaction?.revocationDate, clock.now() - 60_000);
    assert.equal(result.transaction?.revocationReason, 1);
    assert.equal(result.renewalInfo, undefined);
    assert.equal(result.status, undefined);
  });

  it("rejects a nested transaction with an invalid expiry or revocation date", async () => {
    for (const field of ["expiresDate", "revocationDate"]) {
      for (const value of ["invalid", null, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
        const signed = await dataNotification({ transaction: { [field]: value } });
        await assert.rejects(verify(signed), rejection("apple_jws_payload"));
      }
    }
  });

  it("rejects another app's notification or nested payloads", async () => {
    await assert.rejects(
      verify(await dataNotification({ data: { bundleId: "com.attacker.app" } })),
      rejection("apple_bundle_mismatch"),
    );
    await assert.rejects(
      verify(await dataNotification({ transaction: { bundleId: "com.attacker.app" } })),
      rejection("apple_bundle_mismatch"),
    );
    await assert.rejects(
      verify(await dataNotification(), { expectedAppAppleId: 987_654_321 }),
      rejection("apple_app_apple_id_mismatch"),
    );
    await assert.rejects(
      verify(await dataNotification({ data: { appAppleId: undefined } }), { expectedAppAppleId: APP_APPLE_ID }),
      rejection("apple_app_apple_id_mismatch"),
    );

    // Apple omits appAppleId in Sandbox, so a missing ID is accepted there.
    const sandbox = await verify(
      await dataNotification({
        data: { appAppleId: undefined, environment: "Sandbox" },
        renewal: { environment: "Sandbox" },
        transaction: { environment: "Sandbox" },
      }),
      { expectedAppAppleId: APP_APPLE_ID, expectedEnvironment: "Sandbox" },
    );
    assert.equal(sandbox.environment, "Sandbox");
    assert.equal(sandbox.appAppleId, undefined);
  });

  it("rejects the wrong environment, including nested payloads from another environment", async () => {
    await assert.rejects(
      verify(await dataNotification({ data: { environment: "Sandbox" } }), { expectedEnvironment: "Production" }),
      rejection("apple_environment_mismatch"),
    );
    await assert.rejects(
      verify(await dataNotification({ transaction: { environment: "Sandbox" } })),
      rejection("apple_environment_mismatch"),
    );
    await assert.rejects(
      verify(await dataNotification({ renewal: { environment: "Sandbox" } })),
      rejection("apple_environment_mismatch"),
    );
  });

  it("rejects tampered payloads and nested JWS signed by a non-Apple chain", async () => {
    const genuineTransaction = await apple.sign(transaction());
    await assert.rejects(
      verify(
        await dataNotification({
          data: { signedTransactionInfo: tamper(genuineTransaction, transaction({ productId: "pro.lifetime" })) },
        }),
      ),
      rejection("apple_jws_signature"),
    );
    await assert.rejects(
      verify(await dataNotification({ data: { signedTransactionInfo: await untrusted.sign(transaction()) } })),
      rejection("apple_certificate_invalid"),
    );
    await assert.rejects(
      verify(await dataNotification({ data: { signedRenewalInfo: await untrusted.sign(renewalInfo()) } })),
      rejection("apple_certificate_invalid"),
    );

    const outer = await dataNotification();
    await assert.rejects(
      verify(tamper(outer, envelope({ data: { bundleId: BUNDLE_ID } }))),
      rejection("apple_jws_signature"),
    );
    await assert.rejects(
      verify(await untrusted.sign(envelope({ data: { bundleId: BUNDLE_ID, environment: "Production" } }))),
      rejection("apple_certificate_invalid"),
    );
  });

  it("handles summary, external purchase token, TEST and unclaimInfo bodies without nested payloads", async () => {
    const summary = await verify(
      await apple.sign(
        envelope(
          {
            summary: {
              bundleId: BUNDLE_ID,
              environment: "Production",
              failedCount: 0,
              productId: "pro.monthly",
              requestIdentifier: "8b1d6d9e-1b2c-4f3a-9d8e-7c6b5a4f3e2d",
              succeededCount: 12,
            },
          },
          { notificationType: "RENEWAL_EXTENSION", subtype: "SUMMARY" },
        ),
      ),
      { expectedEnvironment: "Production" },
    );
    assert.equal(summary.subtype, "SUMMARY");
    assert.equal(summary.transaction, undefined);
    assert.equal((summary.payload.summary as { succeededCount: number }).succeededCount, 12);

    const externalPurchase = (externalPurchaseId: string, bundleId = BUNDLE_ID) =>
      apple.sign(
        envelope(
          {
            externalPurchaseToken: {
              appAppleId: APP_APPLE_ID,
              bundleId,
              externalPurchaseId,
              tokenCreationDate: clock.now(),
            },
          },
          { notificationType: "EXTERNAL_PURCHASE_TOKEN", subtype: "UNREPORTED" },
        ),
      );
    assert.equal((await verify(await externalPurchase("SANDBOX_b2f1"))).environment, "Sandbox");
    assert.equal((await verify(await externalPurchase("b2f1"))).environment, "Production");
    await assert.rejects(
      verify(await externalPurchase("SANDBOX_b2f1"), { expectedEnvironment: "Production" }),
      rejection("apple_environment_mismatch"),
    );
    await assert.rejects(
      verify(await externalPurchase("b2f1", "com.attacker.app")),
      rejection("apple_bundle_mismatch"),
    );

    const test = await verify(
      await apple.sign(
        envelope(
          { data: { bundleId: BUNDLE_ID, environment: "Sandbox" } },
          { notificationType: "TEST", subtype: undefined },
        ),
      ),
    );
    assert.equal(test.notificationType, "TEST");
    assert.equal(test.environment, "Sandbox");

    const unclaim = await verify(
      await apple.sign(
        envelope(
          {
            unclaimInfo: {
              appAppleId: APP_APPLE_ID,
              bundleId: BUNDLE_ID,
              environment: "Production",
              originalTransactionId: ORIGINAL_TRANSACTION_ID,
              unclaimSeatIds: ["8a1f3c2e-5b7d-4e9a-b6c4-2d8f0e1a3b5c"],
            },
          },
          { notificationType: "UNCLAIM_SEATS", subtype: undefined },
        ),
      ),
      { expectedAppAppleId: APP_APPLE_ID },
    );
    assert.equal(unclaim.appAppleId, APP_APPLE_ID);
  });

  it("answers malformed notifications with EdgeErrors instead of crashing", async () => {
    for (const signedPayload of [undefined, 42, { signedPayload: "a.b.c" }, "", "a.b", "not.a.jws"]) {
      await assert.rejects(verify(signedPayload), rejection("apple_jws_malformed"));
    }
    const data = { bundleId: BUNDLE_ID, environment: "Production" };
    await assert.rejects(
      verify(await apple.sign(envelope({ data }, { notificationUUID: 7 }))),
      rejection("apple_jws_payload"),
    );
    await assert.rejects(
      verify(await apple.sign(envelope({ data }, { signedDate: "now" }))),
      rejection("apple_jws_payload"),
    );
    await assert.rejects(verify(await apple.sign(envelope({}))), rejection("apple_bundle_mismatch"));
    await assert.rejects(
      verify(await apple.sign(envelope({ data: { environment: "Production" } })), { expectedBundleId: undefined }),
      rejection("apple_bundle_mismatch"),
    );
    await assert.rejects(
      verify(await apple.sign(envelope({ data, summary: { ...data, succeededCount: 1 } }))),
      rejection("apple_jws_payload"),
    );
    await assert.rejects(
      verify(await apple.sign(envelope({ data: { ...data, environment: "Xcode" } }))),
      rejection("apple_jws_payload"),
    );
    await assert.rejects(
      verify(await apple.sign(envelope({ data: { ...data, status: "1" } }))),
      rejection("apple_jws_payload"),
    );
    await assert.rejects(
      verify(await apple.sign(envelope({ data: { ...data, appAppleId: "1234567890" } }))),
      rejection("apple_jws_payload"),
    );
    await assert.rejects(
      verify(
        await apple.sign(
          envelope({
            data: { ...data, signedRenewalInfo: 42, signedTransactionInfo: await apple.sign(transaction()) },
          }),
        ),
      ),
      rejection("apple_jws_malformed"),
    );
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createTestClock } from "@santi020k/edge-testing";
import {
  APPLE_ROOT_CA_G3_SHA256,
  verifyAppleSignedJws,
  verifyAppStoreSignedTransaction,
} from "../../src/apple/index.js";
import { assertCertificateIssuedBy, parseCertificate, sha256Hex } from "../../src/apple/x509.js";
import { base64UrlEncode, EdgeError } from "../../src/core/index.js";
import { APPLE_ROOT_CA_G3_BASE64 } from "./apple-root-ca-g3.js";
import { createAppleLikeChain, type TestChain, toBase64 } from "./x509-fixtures.js";

const clock = createTestClock(Date.UTC(2026, 11, 18, 12, 0, 0));
const YEAR_MS = 365 * 24 * 60 * 60 * 1000;
const BUNDLE_ID = "com.santi020k.postlens";

const fromBase64 = (value: string) => Uint8Array.from(atob(value), (character) => character.charCodeAt(0));

const transaction = (overrides: Record<string, unknown> = {}) => ({
  bundleId: BUNDLE_ID,
  environment: "Production",
  expiresDate: clock.now() + 30 * 24 * 60 * 60 * 1000,
  originalTransactionId: "orig-1",
  productId: "pro.monthly",
  signedDate: clock.now(),
  transactionId: "tx-1",
  ...overrides,
});

const rejection = (code: string, message?: RegExp) => (error: unknown) => {
  assert.ok(error instanceof EdgeError, `expected EdgeError, got ${String(error)}`);
  assert.equal(error.code, code, error.message);
  assert.equal(error.status, 401);
  if (message) assert.match(error.message, message);
  return true;
};

async function verifyWith(chain: TestChain, jws: string, now = clock.now()) {
  return verifyAppStoreSignedTransaction({
    expectedBundleId: BUNDLE_ID,
    jws,
    now: () => now,
    trustedRootFingerprints: [await sha256Hex(chain.rootDer)],
  });
}

describe("Apple Root CA - G3", () => {
  it("parses Apple's real root certificate and pins its SHA-256 fingerprint", async () => {
    const der = fromBase64(APPLE_ROOT_CA_G3_BASE64);
    assert.equal(await sha256Hex(der), APPLE_ROOT_CA_G3_SHA256);
    const root = parseCertificate(der);
    assert.equal(root.publicKey.curve, "P-384");
    assert.equal(root.signatureHash, "SHA-384");
    assert.equal(root.isCertificateAuthority, true);
    assert.equal(root.notBefore, Date.UTC(2014, 3, 30, 18, 19, 6));
    assert.equal(root.notAfter, Date.UTC(2039, 3, 30, 18, 19, 6));
    // Apple's root is self-signed: verifying it proves DER signature conversion against a real Apple certificate.
    await assertCertificateIssuedBy(root, root, "Root");
  });

  it("rejects test chains by default because only Apple's root is trusted", async () => {
    const chain = await createAppleLikeChain({ validFrom: clock.now() - YEAR_MS });
    await assert.rejects(
      verifyAppStoreSignedTransaction({ expectedBundleId: BUNDLE_ID, jws: await chain.sign(transaction()) }),
      rejection("apple_certificate_invalid", /root certificate is not trusted/u),
    );
  });
});

describe("StoreKit x5c chain validation", () => {
  it("accepts a transaction signed by a valid chain anchored to a pinned root", async () => {
    const chain = await createAppleLikeChain({ validFrom: clock.now() - YEAR_MS });
    const result = await verifyWith(chain, await chain.sign(transaction()));
    assert.equal(result.productId, "pro.monthly");
    assert.equal(result.signedDate, clock.now());

    // Colon-separated, upper-case fingerprints (as `openssl x509 -fingerprint` prints them) also work.
    const fingerprint = (await sha256Hex(chain.rootDer)).toUpperCase().match(/../gu)?.join(":") ?? "";
    const verified = await verifyAppleSignedJws<{ productId: string }>({
      jws: await chain.sign(transaction()),
      trustedRootFingerprints: [fingerprint],
    });
    assert.equal(verified.payload.productId, "pro.monthly");
    assert.equal(verified.header.alg, "ES256");
  });

  it("rejects a JWS signed by an attacker key that copies a genuine x5c header", async () => {
    const chain = await createAppleLikeChain({ validFrom: clock.now() - YEAR_MS });
    const attacker = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const headerPart = base64UrlEncode(JSON.stringify({ alg: "ES256", x5c: chain.x5c }));
    const payloadPart = base64UrlEncode(JSON.stringify(transaction({ productId: "pro.lifetime" })));
    const signature = await crypto.subtle.sign(
      { hash: "SHA-256", name: "ECDSA" },
      attacker.privateKey,
      new TextEncoder().encode(`${headerPart}.${payloadPart}`),
    );
    const forged = `${headerPart}.${payloadPart}.${base64UrlEncode(new Uint8Array(signature))}`;
    await assert.rejects(verifyWith(chain, forged), rejection("apple_jws_signature"));

    const genuine = await chain.sign(transaction());
    const [header, , sig] = genuine.split(".");
    await assert.rejects(verifyWith(chain, `${header}.${payloadPart}.${sig}`), rejection("apple_jws_signature"));
  });

  it("rejects spliced chains whose certificates were not issued by each other", async () => {
    const genuine = await createAppleLikeChain({ validFrom: clock.now() - YEAR_MS });
    const other = await createAppleLikeChain({ validFrom: clock.now() - YEAR_MS });
    const [leaf, intermediate, root] = genuine.x5c as [string, string, string];
    const [otherLeaf, otherIntermediate, otherRoot] = other.x5c as [string, string, string];

    // Same subject/issuer names, different keys: only signature checks can catch these.
    await assert.rejects(
      verifyWith(other, await genuine.sign(transaction(), { x5c: [leaf, otherIntermediate, otherRoot] })),
      rejection("apple_certificate_invalid", /Leaf certificate signature is invalid/u),
    );
    await assert.rejects(
      verifyWith(genuine, await other.sign(transaction(), { x5c: [otherLeaf, intermediate, root] })),
      rejection("apple_certificate_invalid", /Leaf certificate signature is invalid/u),
    );
    await assert.rejects(
      verifyWith(other, await genuine.sign(transaction(), { x5c: [leaf, intermediate, otherRoot] })),
      rejection("apple_certificate_invalid", /Intermediate certificate signature is invalid/u),
    );
  });

  it("requires Apple's marker extensions and a CA intermediate", async () => {
    const cases: [Parameters<typeof createAppleLikeChain>[0], RegExp][] = [
      [{ leafMarker: false, validFrom: clock.now() - YEAR_MS }, /Leaf certificate is not an Apple/u],
      [{ intermediateMarker: false, validFrom: clock.now() - YEAR_MS }, /Intermediate certificate is not an Apple/u],
      [{ intermediateIsCa: false, validFrom: clock.now() - YEAR_MS }, /Intermediate certificate is not an Apple/u],
    ];
    for (const [options, message] of cases) {
      const chain = await createAppleLikeChain(options);
      await assert.rejects(
        verifyWith(chain, await chain.sign(transaction())),
        rejection("apple_certificate_invalid", message),
      );
    }
  });

  it("checks certificate validity at the transaction's signedDate, like Apple's library", async () => {
    const leafNotAfter = clock.now() - 24 * 60 * 60 * 1000;
    const chain = await createAppleLikeChain({ leafNotAfter, validFrom: clock.now() - YEAR_MS });

    // Signed while the leaf was valid: still verifiable after the leaf expired.
    const historical = await chain.sign(transaction({ expiresDate: undefined, signedDate: leafNotAfter - 60_000 }));
    assert.equal((await verifyWith(chain, historical)).transactionId, "tx-1");

    // Claims a signing time after the leaf expired (or no signedDate, so "now" is used): rejected.
    await assert.rejects(
      verifyWith(chain, await chain.sign(transaction())),
      rejection("apple_certificate_invalid", /not valid at the transaction's signing time/u),
    );
    await assert.rejects(
      verifyWith(chain, await chain.sign(transaction({ signedDate: undefined }))),
      rejection("apple_certificate_invalid", /not valid at the transaction's signing time/u),
    );

    const notYetValid = await createAppleLikeChain({
      leafNotBefore: clock.now() + 60_000,
      validFrom: clock.now() - YEAR_MS,
    });
    await assert.rejects(
      verifyWith(notYetValid, await notYetValid.sign(transaction())),
      rejection("apple_certificate_invalid", /not valid at the transaction's signing time/u),
    );
  });

  it("answers malformed or incomplete x5c headers with 401 instead of crashing", async () => {
    const chain = await createAppleLikeChain({ validFrom: clock.now() - YEAR_MS });
    const [leaf, intermediate, root] = chain.x5c as [string, string, string];
    const garbage = toBase64(Uint8Array.of(0x30, 0x84, 0xff, 0xff, 0xff, 0xff));
    const trailing = toBase64(Uint8Array.from([...fromBase64(leaf), 0x00]));
    const headers: unknown[] = [
      undefined,
      "not-an-array",
      [leaf, intermediate],
      [leaf, intermediate, root, root],
      [leaf, intermediate, "%%%not-base64%%%"],
      [garbage, intermediate, root],
      [trailing, intermediate, root],
      [leaf, intermediate, 42],
    ];
    for (const x5c of headers) {
      await assert.rejects(
        verifyWith(chain, await chain.sign(transaction(), { x5c })),
        rejection("apple_certificate_invalid"),
      );
    }
  });

  it("requires an ES256 (P-256) leaf key", async () => {
    const chain = await createAppleLikeChain({ leafCurve: "P-384", validFrom: clock.now() - YEAR_MS });
    await assert.rejects(verifyWith(chain, await chain.sign(transaction())), (error: unknown) => {
      assert.ok(error instanceof EdgeError);
      assert.ok(["apple_jws_signature", "apple_certificate_invalid"].includes(error.code), error.code);
      return true;
    });
  });
});

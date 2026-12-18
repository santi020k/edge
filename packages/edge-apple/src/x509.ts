import { EdgeError } from "@santi020k/edge-core";

/**
 * Minimal, dependency-free X.509 (DER) support for verifying Apple's `x5c` JWS chains with Web Crypto only, so it runs
 * unchanged on Cloudflare Workers. It parses exactly the fields chain validation needs and rejects anything else.
 */

/** SHA-256 fingerprint of Apple Root CA - G3 (DER), the anchor Apple uses for StoreKit and App Store Server JWS. */
export const APPLE_ROOT_CA_G3_SHA256 = "63343abfb89a6a03ebb57e9b3f5fa7be7c4f5c756f3017b3a8c488c3653e9179";

/** Marker extension Apple puts on StoreKit / App Store Server API signing (leaf) certificates. */
const APPLE_LEAF_MARKER_OID = "1.2.840.113635.100.6.11.1";
/** Marker extension on Apple Worldwide Developer Relations intermediate certificates. */
const APPLE_INTERMEDIATE_MARKER_OID = "1.2.840.113635.100.6.2.1";
const BASIC_CONSTRAINTS_OID = "2.5.29.19";
const EC_PUBLIC_KEY_OID = "1.2.840.10045.2.1";

const NAMED_CURVES = new Map<string, { name: "P-256" | "P-384" | "P-521"; size: number }>([
  ["1.2.840.10045.3.1.7", { name: "P-256", size: 32 }],
  ["1.3.132.0.34", { name: "P-384", size: 48 }],
  ["1.3.132.0.35", { name: "P-521", size: 66 }],
]);

const ECDSA_SIGNATURE_HASHES = new Map<string, "SHA-256" | "SHA-384" | "SHA-512">([
  ["1.2.840.10045.4.3.2", "SHA-256"],
  ["1.2.840.10045.4.3.3", "SHA-384"],
  ["1.2.840.10045.4.3.4", "SHA-512"],
]);

const TAG = {
  bitString: 0x03,
  boolean: 0x01,
  extensions: 0xa3,
  generalizedTime: 0x18,
  integer: 0x02,
  octetString: 0x04,
  oid: 0x06,
  sequence: 0x30,
  utcTime: 0x17,
  version: 0xa0,
} as const;

function certificateError(message: string, cause?: unknown): EdgeError {
  return new EdgeError(message, { cause, code: "apple_certificate_invalid", status: 401 });
}

interface DerNode {
  contentStart: number;
  end: number;
  start: number;
  tag: number;
}

function readNode(bytes: Uint8Array, offset: number): DerNode {
  if (offset + 2 > bytes.length) {
    throw certificateError("Truncated DER element");
  }
  const tag = bytes[offset] as number;
  if ((tag & 0x1f) === 0x1f) {
    throw certificateError("Unsupported DER tag");
  }
  const lengthByte = bytes[offset + 1] as number;
  let cursor = offset + 2;
  let length = lengthByte;
  if (lengthByte >= 0x80) {
    const count = lengthByte & 0x7f;
    if (count === 0 || count > 4 || cursor + count > bytes.length) {
      throw certificateError("Invalid DER length");
    }
    length = 0;
    for (let index = 0; index < count; index += 1) {
      length = length * 256 + (bytes[cursor + index] as number);
    }
    cursor += count;
    if (length < 0x80) {
      throw certificateError("Non-minimal DER length");
    }
  }
  const end = cursor + length;
  if (end > bytes.length) {
    throw certificateError("Truncated DER element");
  }
  return { contentStart: cursor, end, start: offset, tag };
}

function childrenOf(bytes: Uint8Array, node: DerNode): DerNode[] {
  const children: DerNode[] = [];
  let offset = node.contentStart;
  while (offset < node.end) {
    const child = readNode(bytes, offset);
    if (child.end > node.end) {
      throw certificateError("DER element overruns its parent");
    }
    children.push(child);
    offset = child.end;
  }
  return children;
}

function expectTag(node: DerNode | undefined, tag: number, what: string): DerNode {
  if (!node || node.tag !== tag) {
    throw certificateError(`Malformed certificate ${what}`);
  }
  return node;
}

const content = (bytes: Uint8Array, node: DerNode): Uint8Array => bytes.subarray(node.contentStart, node.end);
const whole = (bytes: Uint8Array, node: DerNode): Uint8Array => bytes.subarray(node.start, node.end);

function decodeOid(value: Uint8Array): string {
  const arcs: number[] = [];
  let current = 0;
  for (let index = 0; index < value.length; index += 1) {
    const byte = value[index] as number;
    current = current * 128 + (byte & 0x7f);
    if (current > Number.MAX_SAFE_INTEGER) {
      throw certificateError("OID arc too large");
    }
    if ((byte & 0x80) === 0) {
      arcs.push(current);
      current = 0;
    } else if (index === value.length - 1) {
      throw certificateError("Truncated OID");
    }
  }
  const [first, ...rest] = arcs;
  if (first === undefined) {
    throw certificateError("Empty OID");
  }
  const head = first < 80 ? [Math.floor(first / 40), first % 40] : [2, first - 80];
  return [...head, ...rest].join(".");
}

function readOid(bytes: Uint8Array, node: DerNode | undefined, what: string): string {
  return decodeOid(content(bytes, expectTag(node, TAG.oid, what)));
}

const UTC_TIME = /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/u;
const GENERALIZED_TIME = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/u;

function readTime(bytes: Uint8Array, node: DerNode | undefined): number {
  if (!node || (node.tag !== TAG.utcTime && node.tag !== TAG.generalizedTime)) {
    throw certificateError("Malformed certificate validity");
  }
  const text = new TextDecoder().decode(content(bytes, node));
  const match = (node.tag === TAG.utcTime ? UTC_TIME : GENERALIZED_TIME).exec(text);
  if (!match) {
    throw certificateError("Malformed certificate validity");
  }
  const [, yearPart, month, day, hour, minute, second] = match.map(Number) as number[];
  // RFC 5280 §4.1.2.5.1: two-digit years 50-99 are 19xx and 00-49 are 20xx.
  const year = node.tag === TAG.utcTime ? ((yearPart as number) >= 50 ? 1900 : 2000) + (yearPart as number) : yearPart;
  return Date.UTC(year as number, (month as number) - 1, day, hour, minute, second);
}

function decodeBase64(value: unknown): Uint8Array {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/u.test(value) || value.length % 4 !== 0) {
    throw certificateError("Malformed x5c certificate encoding");
  }
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

interface ParsedCertificate {
  der: Uint8Array;
  extensionIds: ReadonlySet<string>;
  isCertificateAuthority: boolean;
  issuer: Uint8Array;
  notAfter: number;
  notBefore: number;
  publicKey: { curve: "P-256" | "P-384" | "P-521"; size: number; spki: Uint8Array };
  signature: Uint8Array;
  signatureHash: "SHA-256" | "SHA-384" | "SHA-512";
  subject: Uint8Array;
  tbs: Uint8Array;
}

function parseBasicConstraints(value: Uint8Array): boolean {
  const sequence = expectTag(readNode(value, 0), TAG.sequence, "basic constraints");
  if (sequence.end !== value.length) {
    throw certificateError("Malformed certificate basic constraints");
  }
  const [first] = childrenOf(value, sequence);
  if (first?.tag !== TAG.boolean) {
    return false;
  }
  const flag = content(value, first);
  return flag.length === 1 && flag[0] === 0xff;
}

/** Parses an X.509 v3 certificate with an EC public key and an ECDSA signature (the only shapes Apple uses). */
export function parseCertificate(der: Uint8Array): ParsedCertificate {
  const certificate = expectTag(readNode(der, 0), TAG.sequence, "structure");
  if (certificate.end !== der.length) {
    throw certificateError("Trailing bytes after certificate");
  }
  const [tbsNode, signatureAlgorithm, signatureValue, ...extra] = childrenOf(der, certificate);
  if (extra.length > 0) {
    throw certificateError("Malformed certificate structure");
  }
  const tbs = expectTag(tbsNode, TAG.sequence, "TBS");
  const algorithm = expectTag(signatureAlgorithm, TAG.sequence, "signature algorithm");
  const signatureBits = expectTag(signatureValue, TAG.bitString, "signature");

  const signatureHash = ECDSA_SIGNATURE_HASHES.get(readOid(der, childrenOf(der, algorithm)[0], "signature algorithm"));
  if (!signatureHash) {
    throw certificateError("Unsupported certificate signature algorithm");
  }
  const signatureContent = content(der, signatureBits);
  if (signatureContent[0] !== 0) {
    throw certificateError("Malformed certificate signature");
  }

  const fields = childrenOf(der, tbs);
  let index = 0;
  const version = fields[index]?.tag === TAG.version ? fields[index++] : undefined;
  const versionValue = version ? content(der, expectTag(childrenOf(der, version)[0], TAG.integer, "version")) : null;
  if (versionValue?.length !== 1 || versionValue[0] !== 2) {
    throw certificateError("Only X.509 v3 certificates are supported");
  }
  expectTag(fields[index++], TAG.integer, "serial number");
  const innerAlgorithm = expectTag(fields[index++], TAG.sequence, "TBS signature algorithm");
  // RFC 5280 §4.1.1.2: the outer and inner algorithm identifiers must match.
  if (!bytesEqual(whole(der, innerAlgorithm), whole(der, algorithm))) {
    throw certificateError("Certificate signature algorithm mismatch");
  }
  const issuer = expectTag(fields[index++], TAG.sequence, "issuer");
  const validity = childrenOf(der, expectTag(fields[index++], TAG.sequence, "validity"));
  const subject = expectTag(fields[index++], TAG.sequence, "subject");
  const spki = expectTag(fields[index++], TAG.sequence, "public key");

  const [keyAlgorithm] = childrenOf(der, spki);
  const [keyType, curveParameter] = childrenOf(der, expectTag(keyAlgorithm, TAG.sequence, "public key algorithm"));
  if (readOid(der, keyType, "public key algorithm") !== EC_PUBLIC_KEY_OID) {
    throw certificateError("Only EC certificate keys are supported");
  }
  const curve = NAMED_CURVES.get(readOid(der, curveParameter, "public key curve"));
  if (!curve) {
    throw certificateError("Unsupported certificate key curve");
  }

  const extensionIds = new Set<string>();
  let isCertificateAuthority = false;
  const extensionsWrapper = fields.slice(index).find((field) => field.tag === TAG.extensions);
  if (extensionsWrapper) {
    const extensions = expectTag(childrenOf(der, extensionsWrapper)[0], TAG.sequence, "extensions");
    for (const extension of childrenOf(der, extensions)) {
      const parts = childrenOf(der, expectTag(extension, TAG.sequence, "extension"));
      const oid = readOid(der, parts[0], "extension");
      if (extensionIds.has(oid)) {
        throw certificateError("Duplicate certificate extension");
      }
      extensionIds.add(oid);
      const value = expectTag(parts.at(-1), TAG.octetString, "extension value");
      if (oid === BASIC_CONSTRAINTS_OID) {
        isCertificateAuthority = parseBasicConstraints(content(der, value));
      }
    }
  }

  return {
    der,
    extensionIds,
    isCertificateAuthority,
    issuer: whole(der, issuer),
    notAfter: readTime(der, validity[1]),
    notBefore: readTime(der, validity[0]),
    publicKey: { curve: curve.name, size: curve.size, spki: whole(der, spki) },
    signature: signatureContent.subarray(1),
    signatureHash,
    subject: whole(der, subject),
    tbs: whole(der, tbs),
  };
}

/** Converts a DER `ECDSA-Sig-Value` into the fixed-width `r || s` form Web Crypto verifies. */
function ecdsaDerToRaw(signature: Uint8Array, size: number): Uint8Array<ArrayBuffer> {
  const sequence = expectTag(readNode(signature, 0), TAG.sequence, "signature value");
  if (sequence.end !== signature.length) {
    throw certificateError("Malformed certificate signature");
  }
  const parts = childrenOf(signature, sequence);
  if (parts.length !== 2) {
    throw certificateError("Malformed certificate signature");
  }
  const raw = new Uint8Array(size * 2);
  parts.forEach((part, position) => {
    let integer = content(signature, expectTag(part, TAG.integer, "signature value"));
    while (integer.length > 1 && integer[0] === 0) {
      integer = integer.subarray(1);
    }
    if (integer.length > size) {
      throw certificateError("Malformed certificate signature");
    }
    raw.set(integer, position * size + (size - integer.length));
  });
  return raw;
}

function importCertificateKey(certificate: ParsedCertificate): Promise<CryptoKey> {
  return crypto.subtle
    .importKey(
      "spki",
      new Uint8Array(certificate.publicKey.spki),
      { name: "ECDSA", namedCurve: certificate.publicKey.curve },
      false,
      ["verify"],
    )
    .catch((error: unknown) => {
      throw certificateError("Invalid certificate public key", error);
    });
}

export async function assertCertificateIssuedBy(
  child: ParsedCertificate,
  issuer: ParsedCertificate,
  what: string,
): Promise<void> {
  if (!bytesEqual(child.issuer, issuer.subject)) {
    throw certificateError(`${what} certificate was not issued by the next certificate in the chain`);
  }
  const issuerKey = await importCertificateKey(issuer);
  const valid = await crypto.subtle.verify(
    { hash: child.signatureHash, name: "ECDSA" },
    issuerKey,
    ecdsaDerToRaw(child.signature, issuer.publicKey.size),
    new Uint8Array(child.tbs),
  );
  if (!valid) {
    throw certificateError(`${what} certificate signature is invalid`);
  }
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

interface VerifyAppleCertificateChainOptions {
  /** Instant (epoch ms) at which every certificate must be within its validity period. */
  effectiveAt: number;
  trustedRootFingerprints: readonly string[];
  x5c: unknown;
}

/**
 * Validates an Apple JWS `x5c` chain `[leaf, intermediate, root]` the way Apple's App Store Server Library does
 * (without online OCSP checks) and returns the leaf certificate's verify key.
 */
export async function verifyAppleCertificateChain(options: VerifyAppleCertificateChainOptions): Promise<CryptoKey> {
  if (!Array.isArray(options.x5c) || options.x5c.length !== 3) {
    throw certificateError("Apple JWS x5c must contain exactly three certificates");
  }
  const [leaf, intermediate, root] = options.x5c.map((entry) => parseCertificate(decodeBase64(entry))) as [
    ParsedCertificate,
    ParsedCertificate,
    ParsedCertificate,
  ];

  const pinned = new Set(
    options.trustedRootFingerprints.map((fingerprint) => fingerprint.replaceAll(":", "").toLowerCase()),
  );
  if (!pinned.has(await sha256Hex(root.der))) {
    throw certificateError("Apple JWS root certificate is not trusted");
  }

  for (const [certificate, what] of [
    [leaf, "Leaf"],
    [intermediate, "Intermediate"],
    [root, "Root"],
  ] as const) {
    if (
      !Number.isFinite(options.effectiveAt) ||
      options.effectiveAt < certificate.notBefore ||
      options.effectiveAt > certificate.notAfter
    ) {
      throw certificateError(`${what} certificate is not valid at the transaction's signing time`);
    }
  }
  if (!intermediate.isCertificateAuthority || !intermediate.extensionIds.has(APPLE_INTERMEDIATE_MARKER_OID)) {
    throw certificateError("Intermediate certificate is not an Apple signing authority");
  }
  if (!leaf.extensionIds.has(APPLE_LEAF_MARKER_OID)) {
    throw certificateError("Leaf certificate is not an Apple App Store signing certificate");
  }

  await assertCertificateIssuedBy(intermediate, root, "Intermediate");
  await assertCertificateIssuedBy(leaf, intermediate, "Leaf");

  if (leaf.publicKey.curve !== "P-256") {
    throw certificateError("Leaf certificate key must be P-256 for ES256");
  }
  return importCertificateKey(leaf);
}

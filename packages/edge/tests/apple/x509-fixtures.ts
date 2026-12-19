import { base64UrlEncode } from "../../src/core/index.js";

/**
 * Builds real X.509 v3 certificate chains shaped like Apple's (P-384 root and WWDR-style intermediate, P-256 leaf,
 * ecdsa-with-SHA384) at test time, so no certificates or private keys are committed and nothing expires.
 */

const LEAF_MARKER_OID = "1.2.840.113635.100.6.11.1";
const INTERMEDIATE_MARKER_OID = "1.2.840.113635.100.6.2.1";
const encoder = new TextEncoder();

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function der(tag: number, ...contents: Uint8Array[]): Uint8Array {
  const body = concat(...contents);
  let length: Uint8Array;
  if (body.length < 0x80) {
    length = Uint8Array.of(body.length);
  } else {
    const bytes: number[] = [];
    for (let remaining = body.length; remaining > 0; remaining = Math.floor(remaining / 256)) {
      bytes.unshift(remaining % 256);
    }
    length = Uint8Array.of(0x80 | bytes.length, ...bytes);
  }
  return concat(Uint8Array.of(tag), length, body);
}

const sequence = (...items: Uint8Array[]) => der(0x30, ...items);

function oid(dotted: string): Uint8Array {
  const [first = 0, second = 0, ...rest] = dotted.split(".").map(Number);
  const bytes: number[] = [];
  for (const arc of [first * 40 + second, ...rest]) {
    const chunk = [arc & 0x7f];
    for (let value = Math.floor(arc / 128); value > 0; value = Math.floor(value / 128)) {
      chunk.unshift((value & 0x7f) | 0x80);
    }
    bytes.push(...chunk);
  }
  return der(0x06, Uint8Array.from(bytes));
}

function integer(bytes: Uint8Array): Uint8Array {
  let trimmed = bytes;
  while (trimmed.length > 1 && trimmed[0] === 0 && ((trimmed[1] as number) & 0x80) === 0) {
    trimmed = trimmed.subarray(1);
  }
  return der(0x02, ((trimmed[0] as number) & 0x80) === 0 ? trimmed : concat(Uint8Array.of(0), trimmed));
}

function utcTime(epochMs: number): Uint8Array {
  const iso = new Date(epochMs).toISOString();
  const text = `${iso.slice(2, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
  return der(0x17, encoder.encode(text));
}

const commonName = (value: string) => sequence(der(0x31, sequence(oid("2.5.4.3"), der(0x0c, encoder.encode(value)))));

function extension(id: string, value: Uint8Array, critical = false): Uint8Array {
  return sequence(oid(id), ...(critical ? [der(0x01, Uint8Array.of(0xff))] : []), der(0x04, value));
}

const basicConstraints = (isCa: boolean) =>
  extension("2.5.29.19", isCa ? sequence(der(0x01, Uint8Array.of(0xff))) : sequence(), true);
const marker = (id: string) => extension(id, der(0x05));

interface CertificateSpec {
  extensions?: Uint8Array[];
  issuerName: string;
  notAfter: number;
  notBefore: number;
  serial: number;
  signer: CryptoKey;
  subjectKey: CryptoKey;
  subjectName: string;
}

async function issueCertificate(spec: CertificateSpec): Promise<Uint8Array> {
  const algorithm = sequence(oid("1.2.840.10045.4.3.3")); // ecdsa-with-SHA384
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", spec.subjectKey));
  const tbs = sequence(
    der(0xa0, integer(Uint8Array.of(2))),
    integer(Uint8Array.of(spec.serial)),
    algorithm,
    commonName(spec.issuerName),
    sequence(utcTime(spec.notBefore), utcTime(spec.notAfter)),
    commonName(spec.subjectName),
    spki,
    ...(spec.extensions?.length ? [der(0xa3, sequence(...spec.extensions))] : []),
  );
  const raw = new Uint8Array(
    await crypto.subtle.sign({ hash: "SHA-384", name: "ECDSA" }, spec.signer, new Uint8Array(tbs)),
  );
  const half = raw.length / 2;
  const signature = sequence(integer(raw.subarray(0, half)), integer(raw.subarray(half)));
  return sequence(tbs, algorithm, der(0x03, Uint8Array.of(0), signature));
}

export const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

const generate = (namedCurve: "P-256" | "P-384") =>
  crypto.subtle.generateKey({ name: "ECDSA", namedCurve }, true, ["sign", "verify"]) as Promise<CryptoKeyPair>;

export interface ChainOptions {
  intermediateIsCa?: boolean;
  intermediateMarker?: boolean;
  leafCurve?: "P-256" | "P-384";
  leafMarker?: boolean;
  leafNotAfter?: number;
  leafNotBefore?: number;
  validFrom: number;
}

export interface TestChain {
  intermediate: CryptoKeyPair;
  leaf: CryptoKeyPair;
  root: CryptoKeyPair;
  rootDer: Uint8Array;
  sign: (payload: Record<string, unknown>, header?: Record<string, unknown>) => Promise<string>;
  x5c: string[];
}

const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

export async function createAppleLikeChain(options: ChainOptions): Promise<TestChain> {
  const root = await generate("P-384");
  const intermediate = await generate("P-384");
  const leaf = await generate(options.leafCurve ?? "P-256");
  const start = options.validFrom;

  const rootDer = await issueCertificate({
    extensions: [basicConstraints(true)],
    issuerName: "Test Root CA - G3",
    notAfter: start + 20 * YEAR_MS,
    notBefore: start,
    serial: 1,
    signer: root.privateKey,
    subjectKey: root.publicKey,
    subjectName: "Test Root CA - G3",
  });
  const intermediateDer = await issueCertificate({
    extensions: [
      basicConstraints(options.intermediateIsCa ?? true),
      ...(options.intermediateMarker === false ? [] : [marker(INTERMEDIATE_MARKER_OID)]),
    ],
    issuerName: "Test Root CA - G3",
    notAfter: start + 10 * YEAR_MS,
    notBefore: start,
    serial: 2,
    signer: root.privateKey,
    subjectKey: intermediate.publicKey,
    subjectName: "Test WWDR CA - G6",
  });
  const leafDer = await issueCertificate({
    extensions: [basicConstraints(false), ...(options.leafMarker === false ? [] : [marker(LEAF_MARKER_OID)])],
    issuerName: "Test WWDR CA - G6",
    notAfter: options.leafNotAfter ?? start + 2 * YEAR_MS,
    notBefore: options.leafNotBefore ?? start,
    serial: 3,
    signer: intermediate.privateKey,
    subjectKey: leaf.publicKey,
    subjectName: "Test StoreKit Signing",
  });

  const x5c = [leafDer, intermediateDer, rootDer].map(toBase64);
  const sign = async (payload: Record<string, unknown>, header: Record<string, unknown> = {}) => {
    const headerPart = base64UrlEncode(JSON.stringify({ alg: "ES256", x5c, ...header }));
    const payloadPart = base64UrlEncode(JSON.stringify(payload));
    const signature = await crypto.subtle.sign(
      { hash: "SHA-256", name: "ECDSA" },
      leaf.privateKey,
      encoder.encode(`${headerPart}.${payloadPart}`),
    );
    return `${headerPart}.${payloadPart}.${base64UrlEncode(new Uint8Array(signature))}`;
  };

  return { intermediate, leaf, root, rootDer, sign, x5c };
}

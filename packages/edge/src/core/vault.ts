import { base64UrlDecode, base64UrlEncode } from "./crypto.js";
import { EdgeError } from "./errors.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const VERSION = "v1";
const MIN_SECRET_BYTES = 32;
const IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const HKDF_SALT = encoder.encode("santi020k/edge-vault/v1");
const HKDF_INFO = encoder.encode("aes-256-gcm");

export type VaultSecretInput = string | Uint8Array;

export interface SecretVaultOptions {
  /** Older secrets accepted for `unseal` and `reseal` during key rotation, tried in order after `secret`. */
  previousSecrets?: readonly VaultSecretInput[];
  /** Current encryption secret. Must be at least 32 UTF-8 bytes (or 32 raw bytes). */
  secret: VaultSecretInput;
}

export interface SealOptions {
  /**
   * Additional authenticated data (AAD), such as a tenant or row identifier. The same value must be passed to
   * `unseal` and `reseal`; ciphertext moved to another row or tenant fails decryption.
   */
  aad?: string;
}

export interface ResealResult {
  plaintext: string;
  /** Present only when the value decrypted under one of `previousSecrets` and was re-encrypted with `secret`. */
  resealed?: string;
  rotated: boolean;
}

export interface SecretVault {
  /**
   * Unseals a value and, if it was encrypted with one of `previousSecrets`, re-seals it with the current `secret`
   * so callers can migrate rows lazily on read.
   */
  reseal: (sealed: string, options?: SealOptions) => Promise<ResealResult>;
  /** Encrypts UTF-8 plaintext with AES-256-GCM and a fresh 96-bit IV into `v1.<iv>.<ciphertext>`. */
  seal: (plaintext: string, options?: SealOptions) => Promise<string>;
  /** Decrypts a sealed value using `secret`, falling back to `previousSecrets` in order. */
  unseal: (sealed: string, options?: SealOptions) => Promise<string>;
}

function toSecretBytes(secret: VaultSecretInput, label: string): Uint8Array<ArrayBuffer> {
  if (typeof secret === "string") {
    if (secret.trim().length === 0) {
      throw new RangeError(`${label} must be at least ${MIN_SECRET_BYTES} bytes`);
    }
    const bytes = new Uint8Array(encoder.encode(secret));
    if (bytes.byteLength < MIN_SECRET_BYTES) {
      throw new RangeError(`${label} must be at least ${MIN_SECRET_BYTES} bytes`);
    }
    return bytes;
  }
  if (secret instanceof Uint8Array) {
    if (secret.byteLength < MIN_SECRET_BYTES) {
      throw new RangeError(`${label} must be at least ${MIN_SECRET_BYTES} bytes`);
    }
    return new Uint8Array(secret);
  }
  throw new TypeError(`${label} must be a string or Uint8Array`);
}

function deriveAesGcmKey(secretBytes: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return crypto.subtle
    .importKey("raw", secretBytes, "HKDF", false, ["deriveKey"])
    .then((baseKey) =>
      crypto.subtle.deriveKey(
        { hash: "SHA-256", info: HKDF_INFO, name: "HKDF", salt: HKDF_SALT },
        baseKey,
        { length: 256, name: "AES-GCM" },
        false,
        ["encrypt", "decrypt"],
      ),
    );
}

interface ParsedEnvelope {
  ciphertext: Uint8Array<ArrayBuffer>;
  iv: Uint8Array<ArrayBuffer>;
}

function parseEnvelope(sealed: string): ParsedEnvelope {
  if (typeof sealed !== "string") {
    throw new EdgeError("Malformed sealed secret", { code: "vault_malformed", expose: false, status: 500 });
  }
  const parts = sealed.split(".");
  if (parts.length !== 3 || parts[0] !== VERSION || !parts[1] || !parts[2]) {
    throw new EdgeError("Malformed sealed secret", { code: "vault_malformed", expose: false, status: 500 });
  }
  let iv: Uint8Array<ArrayBuffer>;
  let ciphertext: Uint8Array<ArrayBuffer>;
  try {
    iv = new Uint8Array(base64UrlDecode(parts[1]));
    ciphertext = new Uint8Array(base64UrlDecode(parts[2]));
  } catch (error) {
    throw new EdgeError("Malformed sealed secret", {
      cause: error,
      code: "vault_malformed",
      expose: false,
      status: 500,
    });
  }
  if (iv.byteLength !== IV_BYTES || ciphertext.byteLength < GCM_TAG_BYTES) {
    throw new EdgeError("Malformed sealed secret", { code: "vault_malformed", expose: false, status: 500 });
  }
  return { ciphertext, iv };
}

function buildAlgorithm(iv: Uint8Array<ArrayBuffer>, aad: string | undefined): AesGcmParams {
  if (aad === undefined) {
    return { iv, name: "AES-GCM" };
  }
  return { additionalData: new Uint8Array(encoder.encode(aad)), iv, name: "AES-GCM" };
}

/**
 * Encrypts and decrypts secrets at rest (such as OAuth tokens or provider credentials stored in D1) using
 * AES-256-GCM with HKDF-SHA-256 key derivation, a fresh random 96-bit IV per write, optional associated
 * authenticated data (`aad`) to bind ciphertext to a tenant or row, and zero-downtime key rotation via
 * `previousSecrets`.
 *
 * Derived `CryptoKey`s are cached on the vault instance so multi-row reads derive each key once.
 */
export function createSecretVault(options: SecretVaultOptions): SecretVault {
  const keyMaterials: Uint8Array<ArrayBuffer>[] = [
    toSecretBytes(options.secret, "createSecretVault secret"),
    ...(options.previousSecrets ?? []).map((entry, index) =>
      toSecretBytes(entry, `createSecretVault previousSecrets[${index}]`),
    ),
  ];
  const cachedKeys: (Promise<CryptoKey> | undefined)[] = Array.from({ length: keyMaterials.length });

  const getKey = (index: number): Promise<CryptoKey> => {
    const existing = cachedKeys[index];
    if (existing !== undefined) {
      return existing;
    }
    const material = keyMaterials[index];
    if (!material) {
      return Promise.reject(new RangeError("Vault key index out of range"));
    }
    const pending = deriveAesGcmKey(material);
    cachedKeys[index] = pending;
    pending.catch(() => {
      if (cachedKeys[index] === pending) {
        cachedKeys[index] = undefined;
      }
    });
    return pending;
  };

  const seal = async (plaintext: string, sealOptions?: SealOptions): Promise<string> => {
    if (typeof plaintext !== "string") {
      throw new TypeError("SecretVault seal plaintext must be a string");
    }
    const iv = new Uint8Array(IV_BYTES);
    crypto.getRandomValues(iv);
    const key = await getKey(0);
    const ciphertext = await crypto.subtle.encrypt(
      buildAlgorithm(iv, sealOptions?.aad),
      key,
      new Uint8Array(encoder.encode(plaintext)),
    );
    return `${VERSION}.${base64UrlEncode(iv)}.${base64UrlEncode(new Uint8Array(ciphertext))}`;
  };

  const decryptWithIndex = async (
    envelope: ParsedEnvelope,
    aad: string | undefined,
    index: number,
  ): Promise<{ keyIndex: number; plaintext: string }> => {
    const key = await getKey(index);
    try {
      const plaintextBytes = await crypto.subtle.decrypt(buildAlgorithm(envelope.iv, aad), key, envelope.ciphertext);
      return { keyIndex: index, plaintext: decoder.decode(plaintextBytes) };
    } catch (error) {
      if (index + 1 < keyMaterials.length) {
        return decryptWithIndex(envelope, aad, index + 1);
      }
      throw new EdgeError("Unable to decrypt sealed secret", {
        cause: error,
        code: "vault_decrypt_failed",
        expose: false,
        status: 500,
      });
    }
  };

  return {
    reseal: async (sealed, sealOptions) => {
      const envelope = parseEnvelope(sealed);
      const { keyIndex, plaintext } = await decryptWithIndex(envelope, sealOptions?.aad, 0);
      if (keyIndex === 0) {
        return { plaintext, rotated: false };
      }
      const resealed = await seal(plaintext, sealOptions);
      return { plaintext, resealed, rotated: true };
    },
    seal,
    unseal: async (sealed, sealOptions) => {
      const envelope = parseEnvelope(sealed);
      const { plaintext } = await decryptWithIndex(envelope, sealOptions?.aad, 0);
      return plaintext;
    },
  };
}

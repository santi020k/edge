import { base64UrlEncode, EdgeError } from "@santi020k/edge-core";

const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const JWT_BEARER_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:jwt-bearer";
/** Google rejects assertions that live longer than one hour. */
const ASSERTION_LIFETIME_SECONDS = 3600;
/** Access tokens are refreshed this long before Google says they expire. */
const ACCESS_TOKEN_REFRESH_MARGIN_SECONDS = 60;
const SAFE_GOOGLE_IDENTIFIER = /^[A-Za-z][\w.-]{0,63}$/u;
const STANDARD_BASE64_PATTERN = /^(?:[\d+/A-Za-z]{4})*(?:[\d+/A-Za-z]{2}==|[\d+/A-Za-z]{3}=)?$/u;
const SCOPE_PATTERN = /^https:\/\/[\w./-]+$/u;

type JsonObject = Record<string, unknown>;

export interface GoogleServiceAccount {
  /** `client_email` from the service account JSON key. */
  clientEmail: string;
  /** `private_key` from the service account JSON key: a PKCS#8 PEM. Escaped `\n` sequences are accepted. */
  privateKeyPem: string;
  /** `private_key_id` from the JSON key; sent as the assertion's `kid` when set. */
  privateKeyId?: string;
}

export interface GoogleServiceAccountTokenSourceOptions {
  fetcher?: typeof globalThis.fetch;
  now?: () => number;
  /**
   * OAuth scopes the token grants, such as `https://www.googleapis.com/auth/firebase.messaging` for FCM or
   * `https://www.googleapis.com/auth/devstorage.read_only` for Cloud Storage.
   */
  scopes: readonly string[];
  serviceAccount: GoogleServiceAccount;
}

export interface GoogleAccessTokenSource {
  /** Drops a cached token, for example after an API answered 401 to it; the next call fetches a new one. */
  forget: (accessToken: string) => void;
  /** Resolves a cached token, or exchanges a fresh signed assertion. Concurrent callers share one exchange. */
  getAccessToken: () => Promise<string>;
}

/** How a token source reports failures. The Google Play client keeps its own error codes through this. */
export interface GoogleTokenErrors {
  authFailed: (details?: Record<string, unknown>) => EdgeError;
  invalidServiceAccount: (reason: string, cause?: unknown) => EdgeError;
  unavailable: (message: string, cause?: unknown) => EdgeError;
}

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Only short identifier-like strings from Google error bodies are kept, so nothing request-specific leaks. */
export function safeIdentifier(value: unknown): string | undefined {
  return typeof value === "string" && SAFE_GOOGLE_IDENTIFIER.test(value) ? value : undefined;
}

/** Decodes padded standard base64 (RFC 4648 §4). Rejects base64url characters, whitespace and missing padding. */
export function decodeStandardBase64(input: string): Uint8Array<ArrayBuffer> | null {
  if (!STANDARD_BASE64_PATTERN.test(input)) {
    return null;
  }
  const binary = atob(input);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function pkcs8PemToDer(pem: string, errors: GoogleTokenErrors): Uint8Array<ArrayBuffer> {
  const normalized = pem.replace(/\\n/gu, "\n").trim();
  if (normalized.includes("BEGIN RSA PRIVATE KEY")) {
    throw errors.invalidServiceAccount("privateKeyPem must be PKCS#8 (BEGIN PRIVATE KEY), not PKCS#1");
  }
  const match = /^-----BEGIN PRIVATE KEY-----([\s\w+/=]+)-----END PRIVATE KEY-----$/u.exec(normalized);
  const der = match?.[1] === undefined ? null : decodeStandardBase64(match[1].replace(/\s+/gu, ""));
  if (!der || der.length === 0) {
    throw errors.invalidServiceAccount("privateKeyPem is not a PKCS#8 PEM private key");
  }
  return der;
}

/** Shared by `createGoogleServiceAccountTokenSource` and the Google Play client, which report different codes. */
export function createTokenSource(
  options: GoogleServiceAccountTokenSourceOptions,
  errors: GoogleTokenErrors,
): GoogleAccessTokenSource {
  const { serviceAccount } = options;
  const fetcher = options.fetcher ?? globalThis.fetch;
  const now = options.now ?? (() => Date.now());
  const scope = options.scopes.join(" ");

  let signingKey: Promise<CryptoKey> | undefined;
  let cachedToken: { accessToken: string; refreshAt: number } | undefined;
  let refreshing: Promise<string> | undefined;

  const getSigningKey = (): Promise<CryptoKey> => {
    if (!signingKey) {
      const pending = (async () => {
        const der = pkcs8PemToDer(serviceAccount.privateKeyPem, errors);
        try {
          return await crypto.subtle.importKey("pkcs8", der, { hash: "SHA-256", name: "RSASSA-PKCS1-v1_5" }, false, [
            "sign",
          ]);
        } catch (error) {
          throw errors.invalidServiceAccount("privateKeyPem is not an RSA private key", error);
        }
      })();
      signingKey = pending;
      pending.catch(() => {
        if (signingKey === pending) {
          signingKey = undefined;
        }
      });
    }
    return signingKey;
  };

  const createAssertion = async (issuedAtSeconds: number): Promise<string> => {
    const header = base64UrlEncode(
      JSON.stringify({
        alg: "RS256",
        ...(serviceAccount.privateKeyId ? { kid: serviceAccount.privateKeyId } : {}),
        typ: "JWT",
      }),
    );
    const claims = base64UrlEncode(
      JSON.stringify({
        aud: GOOGLE_TOKEN_URL,
        exp: issuedAtSeconds + ASSERTION_LIFETIME_SECONDS,
        iat: issuedAtSeconds,
        iss: serviceAccount.clientEmail,
        scope,
      }),
    );
    const signingInput = `${header}.${claims}`;
    const signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      await getSigningKey(),
      new TextEncoder().encode(signingInput),
    );
    return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
  };

  const exchangeAssertion = async (): Promise<string> => {
    const issuedAt = now();
    const form = new URLSearchParams();
    form.set("grant_type", JWT_BEARER_GRANT_TYPE);
    form.set("assertion", await createAssertion(Math.floor(issuedAt / 1000)));
    let response: Response;
    try {
      response = await fetcher(GOOGLE_TOKEN_URL, {
        body: form.toString(),
        headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
      });
    } catch (error) {
      throw errors.unavailable("Google OAuth token endpoint is unreachable", error);
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = undefined;
    }
    if (!response.ok) {
      if (response.status >= 500 || response.status === 429) {
        throw errors.unavailable("Google OAuth token endpoint is unavailable");
      }
      const oauthError = isJsonObject(body) ? safeIdentifier(body.error) : undefined;
      throw errors.authFailed({ upstreamStatus: response.status, ...(oauthError ? { oauthError } : {}) });
    }
    const accessToken = isJsonObject(body) ? body.access_token : undefined;
    const expiresIn = isJsonObject(body) ? body.expires_in : undefined;
    const tokenType = isJsonObject(body) ? body.token_type : undefined;
    if (
      typeof accessToken !== "string" ||
      !accessToken ||
      typeof expiresIn !== "number" ||
      !Number.isFinite(expiresIn) ||
      expiresIn <= 0 ||
      (tokenType !== undefined && (typeof tokenType !== "string" || tokenType.toLowerCase() !== "bearer"))
    ) {
      throw errors.authFailed({ upstreamStatus: response.status });
    }
    cachedToken = {
      accessToken,
      refreshAt: issuedAt + Math.max(0, expiresIn - ACCESS_TOKEN_REFRESH_MARGIN_SECONDS) * 1000,
    };
    return accessToken;
  };

  return {
    forget: (accessToken) => {
      if (cachedToken?.accessToken === accessToken) {
        cachedToken = undefined;
      }
    },
    getAccessToken: () => {
      if (cachedToken && now() < cachedToken.refreshAt) {
        return Promise.resolve(cachedToken.accessToken);
      }
      refreshing ??= exchangeAssertion().finally(() => {
        refreshing = undefined;
      });
      return refreshing;
    },
  };
}

const GOOGLE_TOKEN_ERRORS: GoogleTokenErrors = {
  authFailed: (details) =>
    new EdgeError("Google service account authorization failed", {
      code: "google_auth_failed",
      ...(details ? { details } : {}),
      status: 502,
    }),
  invalidServiceAccount: (reason, cause) =>
    new EdgeError(`Invalid Google service account: ${reason}`, {
      cause,
      code: "google_service_account_invalid",
      status: 500,
    }),
  unavailable: (message, cause) => new EdgeError(message, { cause, code: "google_auth_unavailable", status: 503 }),
};

/**
 * OAuth access tokens for any Google API from a service account key, through the JWT bearer grant. Tokens are cached
 * until a minute before they expire, and concurrent callers share one exchange. Use it for FCM, Cloud Storage, or any
 * other Google API that a service account can call; the Google Play client uses the same code.
 *
 * Errors: 503 `google_auth_unavailable` when Google cannot be reached or answers 429/5xx, 502 `google_auth_failed` when
 * it refuses the assertion (`details.oauthError` names why), and 500 `google_service_account_invalid` for a bad key.
 */
export function createGoogleServiceAccountTokenSource(
  options: GoogleServiceAccountTokenSourceOptions,
): GoogleAccessTokenSource {
  const { serviceAccount } = options;
  if (!serviceAccount?.clientEmail || !serviceAccount.privateKeyPem) {
    throw new TypeError("createGoogleServiceAccountTokenSource requires serviceAccount.clientEmail and privateKeyPem");
  }
  if (options.scopes.length === 0 || !options.scopes.every((scope) => SCOPE_PATTERN.test(scope))) {
    throw new TypeError("createGoogleServiceAccountTokenSource requires https:// OAuth scopes");
  }
  return createTokenSource(options, GOOGLE_TOKEN_ERRORS);
}

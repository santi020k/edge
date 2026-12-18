import { EdgeError } from "@santi020k/edge-core";
import { requireJws } from "./jws.js";
import { importEs256PrivateKey, signEs256Jwt } from "./jwt.js";
import {
  type AppStoreEnvironment,
  type AppStoreRenewalInfoPayload,
  type AppStoreTransactionPayload,
  isAppStoreEnvironment,
  type VerifyAppStoreJwsOptions,
  verifyAppStoreSignedRenewalInfo,
  verifyTransaction,
} from "./storekit.js";

/** Apple's recommended hosts since 2026-05-05; the older `*.itunes.apple.com` hosts remain supported. */
const BASE_URLS: Readonly<Record<AppStoreEnvironment, string>> = {
  Production: "https://api.storekit.apple.com",
  Sandbox: "https://api.storekit-sandbox.apple.com",
};

/** Apple rejects tokens whose `exp` is more than 60 minutes after `iat`; reuse a short-lived token for a few minutes. */
const TOKEN_LIFETIME_SECONDS = 600;
const TOKEN_REFRESH_MARGIN_SECONDS = 60;

/** Apple transaction, original transaction and app transaction identifiers are decimal strings. */
const TRANSACTION_ID = /^\d{1,64}$/u;

export interface AppStoreServerApiClientOptions {
  /** Your app's bundle ID. Every signed payload in a response must belong to it. */
  bundleId: string;
  environment: AppStoreEnvironment;
  fetcher?: typeof globalThis.fetch;
  /** The issuer ID from App Store Connect, Users and Access, Integrations, In-App Purchase. */
  issuerId: string;
  /** The ID of the In-App Purchase key. */
  keyId: string;
  now?: () => number;
  /** The contents of the In-App Purchase `.p8` key (PKCS#8 PEM). Keep it in a Worker secret. */
  privateKeyPem: string;
  /** Passed to every JWS verification. Defaults to Apple Root CA - G3; override it only in tests. */
  trustedRootFingerprints?: readonly string[];
}

export interface AppStoreSubscriptionStatusFilter {
  /** Only return subscriptions with these statuses: `1` active, `2` expired, `3` billing retry, `4` grace period, `5` revoked. */
  status?: readonly number[];
}

export interface AppStoreLastTransaction {
  originalTransactionId: string;
  renewalInfo: AppStoreRenewalInfoPayload;
  /** `1` active, `2` expired, `3` billing retry, `4` grace period, `5` revoked. */
  status: number;
  transaction: AppStoreTransactionPayload;
}

export interface AppStoreSubscriptionGroupStatus {
  lastTransactions: AppStoreLastTransaction[];
  subscriptionGroupIdentifier: string;
}

/** Apple's `StatusResponse` with every signed field replaced by its verified payload. */
export interface AppStoreSubscriptionStatuses {
  appAppleId?: number;
  data: AppStoreSubscriptionGroupStatus[];
}

export interface AppStoreTransactionHistoryQuery {
  /** Only transactions purchased before this UNIX time in milliseconds. */
  endDate?: number;
  inAppOwnershipType?: "ASSIGNED" | "FAMILY_SHARED" | "PURCHASED";
  productIds?: readonly string[];
  productTypes?: readonly ("AUTO_RENEWABLE" | "CONSUMABLE" | "NON_CONSUMABLE" | "NON_RENEWABLE")[];
  /** The `revision` of the previous page. Send the same filters with it. */
  revision?: string;
  /** `true` returns only revoked transactions, `false` only non-revoked ones. */
  revoked?: boolean;
  /** By recently modified date. Defaults to `ASCENDING`. */
  sort?: "ASCENDING" | "DESCENDING";
  /** Only transactions purchased at or after this UNIX time in milliseconds. */
  startDate?: number;
  subscriptionGroupIdentifiers?: readonly string[];
}

/** One page (up to 20 transactions) of Apple's `HistoryResponse`, verified. */
export interface AppStoreTransactionHistory {
  appAppleId?: number;
  hasMore: boolean;
  revision: string;
  transactions: AppStoreTransactionPayload[];
}

export interface AppStoreServerApiClient {
  /** `GET /inApps/v1/subscriptions/{transactionId}`: the latest transaction and renewal info per subscription. */
  getAllSubscriptionStatuses: (
    transactionId: string,
    filter?: AppStoreSubscriptionStatusFilter,
  ) => Promise<AppStoreSubscriptionStatuses>;
  /** `GET /inApps/v2/history/{transactionId}`: one page of the customer's transactions, in any state. */
  getTransactionHistory: (
    transactionId: string,
    query?: AppStoreTransactionHistoryQuery,
  ) => Promise<AppStoreTransactionHistory>;
  /** `GET /inApps/v1/transactions/{transactionId}`: one transaction, which may be expired or refunded. */
  getTransactionInfo: (transactionId: string) => Promise<AppStoreTransactionPayload>;
  /** `POST /inApps/v1/notifications/test`: asks Apple to send a `TEST` notification to your notification URL. */
  requestTestNotification: () => Promise<{ testNotificationToken: string }>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function invalidRequest(message: string): EdgeError {
  return new EdgeError(message, { code: "app_store_invalid_request", status: 400 });
}

function invalidResponse(cause?: unknown): EdgeError {
  return new EdgeError("Unexpected App Store Server API response", {
    cause,
    code: "app_store_api_invalid_response",
    status: 502,
  });
}

function transactionPath(transactionId: unknown): string {
  if (typeof transactionId !== "string" || !TRANSACTION_ID.test(transactionId)) {
    throw invalidRequest("Invalid App Store transaction identifier");
  }
  return encodeURIComponent(transactionId);
}

/**
 * Apple documents `Retry-After` as the UNIX time in milliseconds when you may retry, not the RFC 9110 delay in seconds.
 * Values too small to be such a timestamp are read as seconds, in case Apple ever switches to the standard form.
 */
function parseRetryAfter(value: string | null, nowMs: number): number | undefined {
  const trimmed = value?.trim();
  if (!trimmed || !/^\d{1,16}$/u.test(trimmed)) {
    return undefined;
  }
  const parsed = Number(trimmed);
  return parsed >= 1e11 ? parsed : nowMs + parsed * 1000;
}

/** 400 and 404 usually come from the transaction ID your caller sent; anything else is an upstream failure. */
function errorStatus(appleStatus: number): 400 | 404 | 502 | 503 {
  if (appleStatus === 400 || appleStatus === 404) return appleStatus;
  return appleStatus === 429 ? 503 : 502;
}

async function apiError(response: Response, nowMs: number): Promise<EdgeError> {
  let appleErrorCode: number | undefined;
  let appleErrorMessage: string | undefined;
  try {
    const body: unknown = await response.json();
    if (isRecord(body)) {
      if (typeof body.errorCode === "number") appleErrorCode = body.errorCode;
      if (typeof body.errorMessage === "string") appleErrorMessage = body.errorMessage;
    }
  } catch {
    // Apple may answer without a JSON body; the HTTP status still classifies the failure.
  }
  const retryAt = response.status === 429 ? parseRetryAfter(response.headers.get("Retry-After"), nowMs) : undefined;
  return new EdgeError(`App Store Server API responded with HTTP ${response.status}`, {
    code: "app_store_api_error",
    details: {
      ...(appleErrorCode === undefined ? {} : { appleErrorCode }),
      ...(appleErrorMessage === undefined ? {} : { appleErrorMessage }),
      appleStatus: response.status,
      ...(retryAt === undefined ? {} : { retryAt }),
    },
    ...(retryAt === undefined
      ? {}
      : { headers: { "Retry-After": String(Math.max(1, Math.ceil((retryAt - nowMs) / 1000))) } }),
    status: errorStatus(response.status),
  });
}

function appendAll(params: URLSearchParams, name: string, values: readonly unknown[] | undefined): void {
  for (const value of values ?? []) {
    if (typeof value !== "string" || value === "") {
      throw invalidRequest(`Invalid App Store ${name} filter`);
    }
    params.append(name, value);
  }
}

function historyParams(query: AppStoreTransactionHistoryQuery): URLSearchParams {
  const params = new URLSearchParams();
  if (query.revision !== undefined) {
    appendAll(params, "revision", [query.revision]);
  }
  for (const [name, value] of [
    ["startDate", query.startDate],
    ["endDate", query.endDate],
  ] as const) {
    if (value !== undefined) {
      if (!Number.isSafeInteger(value) || value < 0) {
        throw invalidRequest(`App Store ${name} must be a UNIX time in milliseconds`);
      }
      params.set(name, String(value));
    }
  }
  appendAll(params, "productId", query.productIds);
  appendAll(params, "productType", query.productTypes);
  appendAll(params, "sort", query.sort === undefined ? undefined : [query.sort]);
  appendAll(params, "subscriptionGroupIdentifier", query.subscriptionGroupIdentifiers);
  appendAll(
    params,
    "inAppOwnershipType",
    query.inAppOwnershipType === undefined ? undefined : [query.inAppOwnershipType],
  );
  if (query.revoked !== undefined) {
    if (typeof query.revoked !== "boolean") {
      throw invalidRequest("Invalid App Store revoked filter");
    }
    params.set("revoked", String(query.revoked));
  }
  return params;
}

function appAppleIdOf(body: Record<string, unknown>): { appAppleId?: number } {
  return typeof body.appAppleId === "number" ? { appAppleId: body.appAppleId } : {};
}

/**
 * Creates an App Store Server API client for one app and environment. Requests carry a short-lived ES256 token that is
 * reused until a minute before it expires, and every signed transaction and renewal info in a response is verified
 * against Apple's chain before it is returned. Failures throw `EdgeError` without the token or the key.
 */
export function createAppStoreServerApiClient(options: AppStoreServerApiClientOptions): AppStoreServerApiClient {
  if (!isAppStoreEnvironment(options.environment)) {
    throw new Error('environment must be "Production" or "Sandbox"');
  }
  for (const name of ["bundleId", "issuerId", "keyId"] as const) {
    if (typeof options[name] !== "string" || options[name].trim() === "") {
      throw new Error(`${name} is required`);
    }
  }
  const baseUrl = BASE_URLS[options.environment];
  const now = options.now ?? (() => Date.now());
  const fetcher: typeof globalThis.fetch = options.fetcher ?? ((input, init) => globalThis.fetch(input, init));
  const verification: Omit<VerifyAppStoreJwsOptions, "jws"> = {
    allowExpired: true,
    expectedBundleId: options.bundleId,
    expectedEnvironment: options.environment,
    now,
    ...(options.trustedRootFingerprints ? { trustedRootFingerprints: options.trustedRootFingerprints } : {}),
  };

  let signingKey: CryptoKey | undefined;
  let cachedToken: { expiresAtSec: number; jwt: string } | undefined;
  let pendingToken: Promise<string> | undefined;

  const createToken = async (): Promise<string> => {
    signingKey ??= await importEs256PrivateKey(options.privateKeyPem, "privateKeyPem");
    const issuedAt = Math.floor(now() / 1000);
    const expiresAt = issuedAt + TOKEN_LIFETIME_SECONDS;
    const jwt = await signEs256Jwt(
      signingKey,
      { alg: "ES256", kid: options.keyId, typ: "JWT" },
      { aud: "appstoreconnect-v1", bid: options.bundleId, exp: expiresAt, iat: issuedAt, iss: options.issuerId },
    );
    cachedToken = { expiresAtSec: expiresAt, jwt };
    return jwt;
  };

  const getToken = (): Promise<string> => {
    if (cachedToken && Math.floor(now() / 1000) < cachedToken.expiresAtSec - TOKEN_REFRESH_MARGIN_SECONDS) {
      return Promise.resolve(cachedToken.jwt);
    }
    // Concurrent requests share one signing operation instead of each minting a token.
    pendingToken ??= createToken().finally(() => {
      pendingToken = undefined;
    });
    return pendingToken;
  };

  const request = async (method: "GET" | "POST", path: string, params?: URLSearchParams) => {
    const token = await getToken();
    const search = params?.toString();
    let response: Response;
    try {
      response = await fetcher(`${baseUrl}${path}${search ? `?${search}` : ""}`, {
        headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
        method,
      });
    } catch (error) {
      throw new EdgeError("App Store Server API request failed", {
        cause: error,
        code: "app_store_api_error",
        status: 502,
      });
    }
    if (!response.ok) {
      throw await apiError(response, now());
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      throw invalidResponse(error);
    }
    if (!isRecord(body)) {
      throw invalidResponse();
    }
    return body;
  };

  /** A signed payload that fails verification means the response cannot be trusted, whatever the reason. */
  const verified = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      throw error instanceof EdgeError && error.code === "app_store_api_invalid_response"
        ? error
        : invalidResponse(error);
    }
  };

  const verifyTransactionJws = (jws: string) => verifyTransaction({ ...verification, jws }, true);

  return {
    getAllSubscriptionStatuses: async (transactionId, filter = {}) => {
      const path = `/inApps/v1/subscriptions/${transactionPath(transactionId)}`;
      const params = new URLSearchParams();
      for (const status of filter.status ?? []) {
        if (!Number.isInteger(status) || status < 1) {
          throw invalidRequest("Invalid App Store subscription status filter");
        }
        params.append("status", String(status));
      }
      const body = await request("GET", path, params);
      return verified(async () => {
        if (!Array.isArray(body.data)) {
          throw invalidResponse();
        }
        // Check every shape before verifying anything, so a malformed entry never leaves a verification running unobserved.
        const groups = body.data.map((group: unknown) => {
          if (
            !isRecord(group) ||
            typeof group.subscriptionGroupIdentifier !== "string" ||
            !Array.isArray(group.lastTransactions)
          ) {
            throw invalidResponse();
          }
          const items = group.lastTransactions.map((item: unknown) => {
            if (
              !isRecord(item) ||
              typeof item.originalTransactionId !== "string" ||
              typeof item.status !== "number" ||
              !Number.isInteger(item.status)
            ) {
              throw invalidResponse();
            }
            return {
              originalTransactionId: item.originalTransactionId,
              signedRenewalInfo: requireJws(item.signedRenewalInfo),
              signedTransactionInfo: requireJws(item.signedTransactionInfo),
              status: item.status,
            };
          });
          return { items, subscriptionGroupIdentifier: group.subscriptionGroupIdentifier };
        });
        const data = await Promise.all(
          groups.map(async ({ items, subscriptionGroupIdentifier }) => ({
            lastTransactions: await Promise.all(
              items.map(async ({ originalTransactionId, signedRenewalInfo, signedTransactionInfo, status }) => {
                const [transaction, renewalInfo] = await Promise.all([
                  verifyTransactionJws(signedTransactionInfo),
                  verifyAppStoreSignedRenewalInfo({ ...verification, jws: signedRenewalInfo }),
                ]);
                return { originalTransactionId, renewalInfo, status, transaction };
              }),
            ),
            subscriptionGroupIdentifier,
          })),
        );
        return { ...appAppleIdOf(body), data };
      });
    },

    getTransactionHistory: async (transactionId, query = {}) => {
      const path = `/inApps/v2/history/${transactionPath(transactionId)}`;
      const body = await request("GET", path, historyParams(query));
      return verified(async () => {
        const { hasMore, revision, signedTransactions } = body;
        if (typeof hasMore !== "boolean" || typeof revision !== "string" || !Array.isArray(signedTransactions)) {
          throw invalidResponse();
        }
        const jwsList = signedTransactions.map((jws: unknown) => requireJws(jws));
        const transactions = await Promise.all(jwsList.map(verifyTransactionJws));
        return { ...appAppleIdOf(body), hasMore, revision, transactions };
      });
    },

    getTransactionInfo: async (transactionId) => {
      const body = await request("GET", `/inApps/v1/transactions/${transactionPath(transactionId)}`);
      return verified(() => verifyTransactionJws(requireJws(body.signedTransactionInfo)));
    },

    requestTestNotification: async () => {
      const body = await request("POST", "/inApps/v1/notifications/test");
      if (typeof body.testNotificationToken !== "string") {
        throw invalidResponse();
      }
      return { testNotificationToken: body.testNotificationToken };
    },
  };
}

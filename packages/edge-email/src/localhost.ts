import { EdgeError } from "@santi020k/edge-core";

const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Throws a 403 `EdgeError` unless `origin` is `localhost`, `127.0.0.1`, or `[::1]`. */
export function assertLocalhostOrigin(origin: string): void {
  let hostname = "";
  try {
    hostname = new URL(origin).hostname;
  } catch {
    // Unparsable origins are treated as non-local.
  }
  if (!LOCAL_HOSTNAMES.has(hostname)) {
    throw new EdgeError("Memory email transport is allowed only on localhost", {
      code: "email_localhost_only",
      status: 403,
    });
  }
}

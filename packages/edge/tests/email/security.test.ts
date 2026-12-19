import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createFetchMock } from "@santi020k/edge-testing";
import { EdgeError } from "../../src/core/index.js";
import {
  assertLocalhostOrigin,
  createLocalMemoryTransport,
  createResendTransport,
  type EmailMessage,
} from "../../src/email/index.js";

const baseMessage: EmailMessage = { html: "<p>Hi</p>", subject: "Hello", text: "Hi", to: "user@example.com" };

function createTransport(status = 200) {
  const mock = createFetchMock(() => Response.json({ id: "re_1", message: "upstream detail" }, { status }));
  const transport = createResendTransport({
    apiKey: "re_secret_key",
    fetcher: mock.fetch,
    from: "App <a@example.com>",
  });
  return { mock, transport };
}

async function rejectsInvalidHeader(promise: Promise<unknown>) {
  await assert.rejects(
    promise,
    (error: unknown) => error instanceof EdgeError && error.code === "email_invalid_header",
  );
}

describe("email header injection", () => {
  it("rejects CR/LF, NUL, and Unicode line separators in subject, recipients, reply-to, and idempotency key", async () => {
    const { mock, transport } = createTransport();
    for (const bad of ["Hi\r\nBcc: victim@example.com", "Hi\nX: y", "Hi\0", "Hi\u2028Bcc: x@y.z", "Hi\u0085"]) {
      await rejectsInvalidHeader(transport.send({ ...baseMessage, subject: bad }));
    }
    await rejectsInvalidHeader(transport.send({ ...baseMessage, to: "user@example.com\r\nBcc: x@example.com" }));
    await rejectsInvalidHeader(transport.send({ ...baseMessage, replyTo: "a@example.com\nBcc: x@example.com" }));
    await rejectsInvalidHeader(transport.send({ ...baseMessage, idempotencyKey: "key\r\nX-Evil: 1" }));
    assert.equal(mock.calls.length, 0);
  });

  it("refuses list separators that would smuggle extra recipients", async () => {
    const { mock, transport } = createTransport();
    await rejectsInvalidHeader(transport.send({ ...baseMessage, to: "user@example.com, attacker@example.com" }));
    await rejectsInvalidHeader(transport.send({ ...baseMessage, to: "user@example.com;attacker@example.com" }));
    await rejectsInvalidHeader(transport.send({ ...baseMessage, replyTo: "a@example.com,b@example.com" }));
    await rejectsInvalidHeader(transport.send({ ...baseMessage, to: [] }));
    await rejectsInvalidHeader(
      transport.send({ ...baseMessage, to: Array.from({ length: 51 }, (_, index) => `u${index}@example.com`) }),
    );
    assert.equal(mock.calls.length, 0);
  });

  it("rejects an unsafe from address at construction time", () => {
    assert.throws(() => createResendTransport({ apiKey: "k", from: "a@example.com\r\nBcc: x@example.com" }), EdgeError);
  });

  it("does not expose provider errors or the API key when delivery fails", async () => {
    const { transport } = createTransport(422);
    await assert.rejects(transport.send(baseMessage), (error: unknown) => {
      assert.ok(error instanceof EdgeError);
      assert.equal(error.expose, false);
      assert.equal(error.status, 502);
      assert.equal(JSON.stringify(error).includes("re_secret_key"), false);
      assert.equal(error.message.includes("upstream detail"), false);
      return true;
    });
  });
});

describe("assertLocalhostOrigin", () => {
  it("accepts loopback hosts including bracketed IPv6", () => {
    for (const origin of ["http://localhost:8787", "http://127.0.0.1", "http://[::1]:4321"]) {
      assert.doesNotThrow(() => assertLocalhostOrigin(origin));
    }
  });

  it("rejects look-alike and unparsable origins with an EdgeError", () => {
    for (const origin of [
      "https://localhost.attacker.com",
      "http://127.0.0.1.nip.io",
      "http://localhost@evil.example.com",
      "not a url",
      "",
    ]) {
      assert.throws(() => assertLocalhostOrigin(origin), EdgeError, origin);
    }
  });

  it("guards the memory transport on every construction", () => {
    assert.doesNotThrow(() => createLocalMemoryTransport({ origin: "http://127.0.0.1:8787" }));
    for (const origin of ["https://app.example.com", ""]) {
      assert.throws(
        () => createLocalMemoryTransport({ origin }),
        (error: unknown) => error instanceof EdgeError && error.code === "email_localhost_only",
        origin,
      );
    }
  });
});

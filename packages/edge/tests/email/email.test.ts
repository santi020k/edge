import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createFetchMock } from "@santi020k/edge-testing";
import {
  assertLocalhostOrigin,
  createLocalMemoryTransport,
  createResendTransport,
  type EmailDeliveryAudit,
  renderTransactionalEmail,
} from "../../src/email/index.js";

describe("../../src/email/index.js", () => {
  it("delivers via Resend with idempotency header and redacted audit hook", async () => {
    const audits: EmailDeliveryAudit[] = [];
    const mock = createFetchMock(() => Response.json({ id: "re_123" }));
    const transport = createResendTransport({
      apiKey: "resend-secret",
      fetcher: mock.fetch,
      from: "Edge <hello@edge.santi020k.com>",
      onDelivered: (audit) => audits.push(audit),
    });

    const rendered = renderTransactionalEmail({
      action: { href: "https://edge.santi020k.com/quickstart", label: "Open docs" },
      brandName: "Edge",
      heading: "Welcome aboard",
      paragraphs: ["Your Worker is ready <script>alert(1)</script>."],
    });

    assert.equal(rendered.html.includes("<script>"), false);
    assert.match(rendered.html, /&lt;script&gt;/u);
    assert.match(rendered.text, /Open docs: https:\/\/edge\.santi020k\.com\/quickstart/u);

    const result = await transport.send({
      html: rendered.html,
      idempotencyKey: "welcome-user-1",
      subject: "Welcome",
      text: rendered.text,
      to: "user@example.com",
    });

    assert.deepEqual(result, { id: "re_123", provider: "resend" });
    assert.equal(mock.calls[0]?.headers["idempotency-key"], "welcome-user-1");
    assert.deepEqual(audits, [{ id: "re_123", provider: "resend", recipientCount: 1, subject: "Welcome" }]);
  });

  it("blocks header injection, unsafe URLs, and non-localhost memory transport", async () => {
    assert.throws(() => assertLocalhostOrigin("https://prod.example.com"));
    assert.doesNotThrow(() => assertLocalhostOrigin("http://127.0.0.1:8787"));
    assert.throws(() =>
      renderTransactionalEmail({
        action: { href: "javascript:alert(1)", label: "Bad" },
        brandName: "Edge",
        heading: "Test",
        paragraphs: ["Body"],
      }),
    );

    const memory = createLocalMemoryTransport({ origin: "http://localhost:8787" });
    await memory.send({ html: "<p>Hi</p>", subject: "Hi", text: "Hi", to: "dev@localhost" });
    assert.equal(memory.inbox.length, 1);
    memory.clear();
    assert.equal(memory.inbox.length, 0);
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createEmailPreviewHandler,
  createLocalMemoryTransport,
  renderTransactionalEmail,
} from "../../src/email/index.js";

describe("@santi020k/edge/email preview", () => {
  it("lists, shows, and isolates captured messages on localhost only", async () => {
    const transport = createLocalMemoryTransport({ origin: "http://localhost:8787" });
    const preview = createEmailPreviewHandler(transport);

    const empty = preview(new Request("http://localhost:8787/__emails"));
    assert.equal(empty.status, 200);
    assert.match(await empty.text(), /No messages yet/u);

    const rendered = renderTransactionalEmail({
      action: { href: "https://app.example.com/verify?code=1", label: "Verify" },
      brandName: "Acme",
      heading: "Confirm your email",
      paragraphs: ["Use the button below."],
    });
    await transport.send({ ...rendered, subject: "Welcome <script>", to: ["ada@example.com"] });
    const { id: secondId } = await transport.send({
      html: "<p>Second</p><script>alert(1)</script>",
      replyTo: "help@example.com",
      subject: "Second",
      tags: [{ name: "flow", value: "reset" }],
      text: "Second <text>",
      to: "bob@example.com",
    });

    const list = preview(new Request("http://127.0.0.1:8787/__emails"));
    const listHtml = await list.text();
    assert.equal(list.headers.get("Cache-Control"), "no-store");
    assert.match(list.headers.get("Content-Security-Policy") ?? "", /default-src 'none'/u);
    assert.ok(listHtml.indexOf("Second") < listHtml.indexOf("Welcome"), "newest first");
    assert.match(listHtml, /Welcome &lt;script&gt;/u);
    assert.doesNotMatch(listHtml, /<script>/u);

    const detail = await preview(new Request(`http://localhost:8787/__emails?id=${secondId}`)).text();
    assert.match(detail, /<dt>Reply-To<\/dt><dd>help@example.com<\/dd>/u);
    assert.match(detail, /flow=reset/u);
    assert.match(detail, /<iframe sandbox title="HTML body" src="\?id=mem_[\w-]+&amp;format=html">/u);
    assert.match(detail, /Second &lt;text&gt;/u);

    const body = preview(new Request(`http://localhost:8787/__emails?id=${secondId}&format=html`));
    assert.match(body.headers.get("Content-Security-Policy") ?? "", /^sandbox;/u);
    assert.equal(await body.text(), "<p>Second</p><script>alert(1)</script>");
    const text = preview(new Request(`http://localhost:8787/__emails?id=${secondId}&format=text`));
    assert.equal(text.headers.get("Content-Type"), "text/plain; charset=utf-8");

    assert.equal(preview(new Request("http://localhost:8787/__emails?id=missing")).status, 404);
    assert.equal(preview(new Request("https://app.example.com/__emails")).status, 404);
    assert.equal(preview(new Request("http://localhost:8787/__emails", { method: "POST" })).status, 405);
  });
});

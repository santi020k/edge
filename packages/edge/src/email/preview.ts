import type { MemoryEmailTransport } from "./index.js";
import { assertLocalhostOrigin } from "./localhost.js";

const PAGE_POLICY =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'";
// `sandbox` without `allow-scripts` keeps captured HTML inert: no scripts, forms, or top navigation, and an opaque
// origin, even when the message is opened directly.
const MESSAGE_POLICY =
  "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data: https:; font-src data: https:; frame-ancestors 'self'";

function escapeHtml(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#39;");
}

function recipients(to: string | readonly string[]): string {
  return typeof to === "string" ? to : to.join(", ");
}

function respond(body: string, contentType: string, policy: string, status = 200): Response {
  return new Response(body, {
    headers: {
      "Cache-Control": "no-store",
      "Content-Security-Policy": policy,
      "Content-Type": contentType,
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
    status,
  });
}

function page(title: string, content: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>
:root { color-scheme: light dark; font-family: system-ui, sans-serif; line-height: 1.5; }
body { margin: 0 auto; max-width: 64rem; padding: 1.5rem; }
h1 { font-size: 1.25rem; margin: 0 0 1rem; }
table { border-collapse: collapse; width: 100%; }
th, td { border-bottom: 1px solid color-mix(in srgb, currentColor 18%, transparent); padding: 0.5rem; text-align: left; }
dl { display: grid; gap: 0.25rem 1rem; grid-template-columns: max-content 1fr; }
dt { font-weight: 600; }
iframe { background: #fff; border: 1px solid color-mix(in srgb, currentColor 25%, transparent); height: 36rem; width: 100%; }
pre { overflow-x: auto; white-space: pre-wrap; }
</style>
</head>
<body>
${content}
</body>
</html>`;
}

/**
 * Local inbox viewer for messages captured by {@link createLocalMemoryTransport}. Mount it on a dev-only route, such as
 * `app.get("/__emails", (c) => preview(c.req.raw))`. It answers only requests addressed to `localhost`, `127.0.0.1`,
 * or `[::1]` (404 otherwise), lists the inbox newest first, shows one message with `?id=`, and renders each HTML body
 * in a sandboxed frame so captured links and scripts stay inert.
 */
export function createEmailPreviewHandler(transport: MemoryEmailTransport): (request: Request) => Response {
  return (request) => {
    const url = new URL(request.url);
    try {
      assertLocalhostOrigin(url.origin);
    } catch {
      return respond("Not found", "text/plain; charset=utf-8", "default-src 'none'", 404);
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return respond("Method not allowed", "text/plain; charset=utf-8", "default-src 'none'", 405);
    }

    const id = url.searchParams.get("id");
    if (id === null) {
      const rows = [...transport.inbox]
        .reverse()
        .map((captured) => {
          const link = `?id=${encodeURIComponent(captured.id)}`;
          return `<tr><td><a href="${escapeHtml(link)}">${escapeHtml(captured.subject)}</a></td><td>${escapeHtml(recipients(captured.to))}</td></tr>`;
        })
        .join("\n");
      const content =
        transport.inbox.length === 0
          ? "<h1>Captured email</h1>\n<p>No messages yet. Trigger a flow that sends email, then reload.</p>"
          : `<h1>Captured email (${transport.inbox.length})</h1>\n<table>\n<thead><tr><th>Subject</th><th>To</th></tr></thead>\n<tbody>\n${rows}\n</tbody>\n</table>`;
      return respond(page("Captured email", content), "text/html; charset=utf-8", PAGE_POLICY);
    }

    const message = transport.inbox.find((candidate) => candidate.id === id);
    if (!message) {
      return respond("Not found", "text/plain; charset=utf-8", "default-src 'none'", 404);
    }
    const format = url.searchParams.get("format");
    if (format === "html") {
      return respond(message.html, "text/html; charset=utf-8", MESSAGE_POLICY);
    }
    if (format === "text") {
      return respond(message.text, "text/plain; charset=utf-8", "default-src 'none'");
    }

    const base = `?id=${encodeURIComponent(message.id)}`;
    const details = [
      ["To", recipients(message.to)],
      ["Subject", message.subject],
      ...(message.replyTo ? [["Reply-To", message.replyTo]] : []),
      ...(message.tags?.length ? [["Tags", message.tags.map((tag) => `${tag.name}=${tag.value}`).join(", ")]] : []),
    ]
      .map(([label = "", value = ""]) => `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd>`)
      .join("\n");
    const content = `<p><a href="?">All messages</a></p>
<h1>${escapeHtml(message.subject)}</h1>
<dl>
${details}
</dl>
<iframe sandbox title="HTML body" src="${escapeHtml(`${base}&format=html`)}"></iframe>
<h2>Plain text</h2>
<pre>${escapeHtml(message.text)}</pre>`;
    return respond(page(message.subject, content), "text/html; charset=utf-8", PAGE_POLICY);
  };
}

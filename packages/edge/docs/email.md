# `@santi020k/edge/email`

Transactional email delivery and escaped EN/ES HTML + text rendering for Cloudflare Workers:

- `createResendTransport`: Resend HTTP API client with header-value validation, idempotency keys, and a delivery audit hook.
- `createLocalMemoryTransport` / `assertLocalhostOrigin`: In-memory inbox for tests and local development, with a localhost guard.
- `renderTransactionalEmail`: HTML-escaped EN/ES layout with a matching plain-text part.

## Install

[Build the local packages](https://edge.santi020k.com/quickstart/#install) and install `@santi020k/edge` with Hono 4.

## Usage

```ts
import { createResendTransport, renderTransactionalEmail } from "@santi020k/edge/email";

const transport = createResendTransport({
  apiKey: env.RESEND_API_KEY,
  from: "Edge <hello@example.com>",
  onDelivered: (audit) => console.info("email.sent", audit), // { id, provider, recipientCount, subject }
});

const { html, text } = renderTransactionalEmail({
  action: { href: "https://app.example.com/verify?token=…", label: "Verify email" },
  brandName: "Edge",
  heading: "Confirm your email",
  locale: "en",
  paragraphs: ["Tap the button below to confirm your address."],
});

await transport.send({
  html,
  idempotencyKey: `verify-${userId}`,
  subject: "Confirm your email",
  text,
  to: "user@example.com",
});
```

### Local development

Send to an in-memory inbox while running `wrangler dev`, and read it in the browser:

```ts
import {
  createEmailPreviewHandler,
  createLocalMemoryTransport,
  createResendTransport,
  type EmailTransport,
  type MemoryEmailTransport,
} from "@santi020k/edge/email";

let devInbox: MemoryEmailTransport | undefined;

function emailTransport(env: Env, origin: string): EmailTransport {
  if (env.EMAIL_MODE === "memory") {
    devInbox ??= createLocalMemoryTransport({ origin }); // throws unless origin is localhost
    return devInbox;
  }
  return createResendTransport({ apiKey: env.RESEND_API_KEY, from: "Edge <hello@example.com>" });
}

app.get("/__emails", (context) => {
  if (!devInbox) return context.notFound();
  return createEmailPreviewHandler(devInbox)(context.req.raw);
});
```

Open `http://localhost:8787/__emails` to list captured messages, newest first, and select one to see its headers, its HTML in a sandboxed frame, and its plain-text part.

## Behavior and limits

- `from`, `subject`, every `to` entry, `replyTo`, and `idempotencyKey` are rejected (`400 email_invalid_header`) when empty or when they contain control characters (CR, LF, NUL, other C0 controls except tab, DEL, NEL, U+2028, U+2029).
- Each `to` / `replyTo` entry must be a single mailbox containing `@`; `,` and `;` are rejected so untrusted input cannot add recipients. A message accepts 1–50 recipients. Display names that contain a comma are therefore not supported.
- Non-2xx Resend responses throw `EdgeError` `502 email_delivery_failed` with `expose: false`; the provider body and API key are never included.
- `createLocalMemoryTransport({ origin })` requires the request or app origin and throws `email_localhost_only` (403) unless its host is `localhost`, `127.0.0.1`, or `[::1]`, so a production Worker can never silently swap real delivery for the in-memory inbox.
- `renderTransactionalEmail` HTML-escapes every text input, only accepts `http:`/`https:` action URLs, and falls back to a default accent color unless `accentHex` is a 6-digit hex color. The plain-text part is not escaped (it is plain text).
- `createEmailPreviewHandler` answers only requests addressed to `localhost`, `127.0.0.1`, or `[::1]` (404 otherwise) and only `GET`/`HEAD`. Pages send `Cache-Control: no-store`, `noindex`, and a strict `Content-Security-Policy`. Captured HTML is served with a `sandbox` policy and shown in a sandboxed frame, so its scripts, forms, and links stay inert. The memory inbox lives in one isolate and is lost on restart.

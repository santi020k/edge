import { EdgeError } from "@santi020k/edge-core";

export interface EmailMessage {
  html: string;
  idempotencyKey?: string;
  replyTo?: string;
  subject: string;
  tags?: readonly { name: string; value: string }[];
  text: string;
  to: string | readonly string[];
}

export interface EmailDeliveryAudit {
  id: string;
  provider: "memory" | "resend";
  recipientCount: number;
  subject: string;
}

export interface EmailDeliveryResult {
  id: string;
  provider: "memory" | "resend";
}

export interface EmailTransport {
  send: (message: EmailMessage) => Promise<EmailDeliveryResult>;
}

export interface ResendTransportOptions {
  apiKey: string;
  endpoint?: string;
  fetcher?: typeof globalThis.fetch;
  from: string;
  onDelivered?: (audit: EmailDeliveryAudit) => void;
  replyTo?: string;
}

/** Resend accepts at most 50 recipients per message. */
const MAX_RECIPIENTS = 50;

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    // C0 controls (except horizontal tab), DEL, NEL, and the Unicode line/paragraph separators.
    if ((code < 0x20 && code !== 0x09) || code === 0x7f || code === 0x85 || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

function invalidHeader(field: string): EdgeError {
  return new EdgeError(`Invalid email header value for ${field}`, { code: "email_invalid_header", status: 400 });
}

function assertSafeHeaderValue(field: string, value: string): string {
  if (!value.trim() || hasControlChar(value)) {
    throw invalidHeader(field);
  }
  return value.trim();
}

/** One mailbox per entry: list separators would let untrusted input smuggle extra recipients. */
function assertSingleMailbox(field: string, value: string): string {
  const safe = assertSafeHeaderValue(field, value);
  if (safe.includes(",") || safe.includes(";") || !safe.includes("@")) {
    throw invalidHeader(field);
  }
  return safe;
}

export function createResendTransport(options: ResendTransportOptions): EmailTransport {
  const endpoint = options.endpoint ?? "https://api.resend.com/emails";
  const fetcher = options.fetcher ?? globalThis.fetch;
  const from = assertSafeHeaderValue("from", options.from);

  return {
    send: async (message) => {
      const recipients = (Array.isArray(message.to) ? message.to : [message.to]).map((entry) =>
        assertSingleMailbox("to", entry),
      );
      if (recipients.length === 0 || recipients.length > MAX_RECIPIENTS) {
        throw invalidHeader("to");
      }
      const subject = assertSafeHeaderValue("subject", message.subject);
      const replyTo = message.replyTo ?? options.replyTo;

      const headers: Record<string, string> = {
        Authorization: `Bearer ${options.apiKey}`,
        "Content-Type": "application/json",
      };
      if (message.idempotencyKey) {
        headers["Idempotency-Key"] = assertSafeHeaderValue("idempotencyKey", message.idempotencyKey);
      }

      const response = await fetcher(endpoint, {
        body: JSON.stringify({
          from,
          html: message.html,
          ...(replyTo ? { reply_to: assertSingleMailbox("replyTo", replyTo) } : {}),
          subject,
          ...(message.tags ? { tags: message.tags } : {}),
          text: message.text,
          to: recipients,
        }),
        headers,
        method: "POST",
      });

      if (!response.ok) {
        throw new EdgeError("Transactional email delivery failed", {
          code: "email_delivery_failed",
          details: { status: response.status },
          expose: false,
          status: 502,
        });
      }

      const payload = (await response.json()) as { id?: string };
      const id = payload.id ?? crypto.randomUUID();
      options.onDelivered?.({
        id,
        provider: "resend",
        recipientCount: recipients.length,
        subject,
      });
      return { id, provider: "resend" };
    },
  };
}

export interface MemoryEmailTransport extends EmailTransport {
  clear: () => void;
  inbox: readonly (EmailMessage & { id: string })[];
}

const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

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

/**
 * In-memory inbox for tests and local development. `origin` (the request or app origin) is required and must be
 * `localhost`, `127.0.0.1`, or `[::1]`, so a misconfigured production Worker fails instead of silently dropping mail.
 */
export function createLocalMemoryTransport(options: { origin: string }): MemoryEmailTransport {
  assertLocalhostOrigin(options.origin);
  const inbox: (EmailMessage & { id: string })[] = [];

  return {
    clear: () => {
      inbox.length = 0;
    },
    inbox,
    send: (message) => {
      const id = `mem_${crypto.randomUUID()}`;
      inbox.push({ ...message, id });
      return Promise.resolve({ id, provider: "memory" as const });
    },
  };
}

export interface TransactionalEmailTemplateInput {
  accentHex?: string;
  action?: { href: string; label: string };
  brandName: string;
  footer?: string;
  heading: string;
  locale?: "en" | "es";
  paragraphs: readonly string[];
  preheader?: string;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function assertSafeUrl(href: string): string {
  const parsed = new URL(href);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new EdgeError("Email action URL must use http or https", { code: "email_invalid_url", status: 400 });
  }
  return parsed.href;
}

export function renderTransactionalEmail(input: TransactionalEmailTemplateInput): { html: string; text: string } {
  const locale = input.locale ?? "en";
  const accent = input.accentHex && /^#[\da-f]{6}$/iu.test(input.accentHex) ? input.accentHex : "#1c4e8a";
  const defaultFooter =
    locale === "es"
      ? `Enviado por ${input.brandName}. Si no esperabas este correo, puedes ignorarlo.`
      : `Sent by ${input.brandName}. If you did not expect this message, you can safely ignore it.`;
  const footer = input.footer ?? defaultFooter;
  const actionUrl = input.action ? assertSafeUrl(input.action.href) : undefined;

  const htmlParagraphs = input.paragraphs
    .map(
      (paragraph) =>
        `<p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#243042;">${escapeHtml(paragraph)}</p>`,
    )
    .join("\n");

  const htmlAction =
    input.action && actionUrl
      ? `<p style="margin:24px 0;"><a href="${escapeHtml(actionUrl)}" style="display:inline-block;padding:12px 20px;border-radius:10px;background:${accent};color:#ffffff;font-weight:600;text-decoration:none;">${escapeHtml(input.action.label)}</a></p>`
      : "";

  const preheaderHtml = input.preheader
    ? `<span style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(input.preheader)}</span>`
    : "";

  const html = `<!doctype html>
<html lang="${locale}">
  <body style="margin:0;padding:24px;background:#f6f4ef;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;">
    ${preheaderHtml}
    <div style="max-width:560px;margin:0 auto;padding:32px;background:#ffffff;border:1px solid #e2ddd3;border-radius:16px;">
      <p style="margin:0 0 12px;font-size:12px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:${accent};">${escapeHtml(input.brandName)}</p>
      <h1 style="margin:0 0 16px;font-size:22px;line-height:1.3;color:#141d2b;">${escapeHtml(input.heading)}</h1>
      ${htmlParagraphs}
      ${htmlAction}
      <hr style="border:0;border-top:1px solid #e7e3da;margin:24px 0 16px;" />
      <p style="margin:0;font-size:12px;line-height:1.5;color:#5a6577;">${escapeHtml(footer)}</p>
    </div>
  </body>
</html>`;

  const textParts = [
    `${input.brandName} — ${input.heading}`,
    "",
    ...input.paragraphs,
    ...(input.action && actionUrl ? ["", `${input.action.label}: ${actionUrl}`] : []),
    "",
    footer,
  ];

  return { html, text: textParts.join("\n") };
}

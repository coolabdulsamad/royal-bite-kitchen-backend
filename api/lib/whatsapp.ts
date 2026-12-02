/**
 * Meta WhatsApp Cloud API client — outbound messages + webhook signature
 * verification. Kept tiny on purpose: the bot logic lives in whatsappBot.ts,
 * this file only knows how to talk to graph.facebook.com.
 *
 * Security: inbound webhooks are proven by X-Hub-Signature-256 =
 * "sha256=" + HMAC-SHA256(app secret, RAW body). The raw body (not a parsed
 * re-serialization) is what gets hashed — callers must pass c.req.text().
 */
import { createHmac, timingSafeEqual } from "node:crypto";

const GRAPH_BASE = "https://graph.facebook.com/v21.0";
const TIMEOUT_MS = 10_000;

export class WhatsAppError extends Error {
  httpStatus: number | undefined;
  constructor(message: string, httpStatus?: number) {
    super(message);
    this.name = "WhatsAppError";
    this.httpStatus = httpStatus;
  }
}

export interface WaButton {
  id: string;
  title: string; // ≤ 20 chars (Meta limit)
}

export interface WaListRow {
  id: string;
  title: string; // ≤ 24 chars
  description?: string; // ≤ 72 chars
}

export type OutboundMessage =
  | { type: "text"; body: string }
  | { type: "buttons"; body: string; buttons: WaButton[] }
  | {
      type: "list";
      body: string;
      buttonLabel: string; // ≤ 20 chars
      sectionTitle: string;
      rows: WaListRow[]; // ≤ 10 rows total
    };

/** Build the Cloud API payload for one outbound message. */
export function buildPayload(to: string, msg: OutboundMessage): Record<string, unknown> {
  const base = { messaging_product: "whatsapp", recipient_type: "individual", to };
  if (msg.type === "text") {
    return { ...base, type: "text", text: { preview_url: true, body: msg.body } };
  }
  if (msg.type === "buttons") {
    return {
      ...base,
      type: "interactive",
      interactive: {
        type: "button",
        body: { text: msg.body },
        action: {
          buttons: msg.buttons.slice(0, 3).map((b) => ({
            type: "reply",
            reply: { id: b.id.slice(0, 256), title: b.title.slice(0, 20) },
          })),
        },
      },
    };
  }
  return {
    ...base,
    type: "interactive",
    interactive: {
      type: "list",
      body: { text: msg.body },
      action: {
        button: msg.buttonLabel.slice(0, 20),
        sections: [
          {
            title: msg.sectionTitle.slice(0, 24),
            rows: msg.rows.slice(0, 10).map((r) => ({
              id: r.id.slice(0, 256),
              title: r.title.slice(0, 24),
              ...(r.description ? { description: r.description.slice(0, 72) } : {}),
            })),
          },
        ],
      },
    },
  };
}

/** Send one message via the Cloud API. Throws WhatsAppError on any failure. */
export async function sendMessage(
  accessToken: string,
  phoneNumberId: string,
  to: string,
  msg: OutboundMessage,
): Promise<string | null> {
  const res = await fetch(`${GRAPH_BASE}/${phoneNumberId}/messages`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(buildPayload(to, msg)),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const data = (await res.json().catch(() => null)) as {
    messages?: { id: string }[];
    error?: { message?: string };
  } | null;
  if (!res.ok || data?.error) {
    throw new WhatsAppError(
      data?.error?.message ?? `WhatsApp API HTTP ${res.status}`,
      res.status,
    );
  }
  return data?.messages?.[0]?.id ?? null;
}

/**
 * Verify X-Hub-Signature-256 against the raw request body. Format-checked
 * first ("sha256=" + 64 hex) so timingSafeEqual never throws on garbage.
 */
export function verifyMetaSignature(
  appSecret: string,
  rawBody: string,
  signatureHeader: string | undefined,
): boolean {
  if (!appSecret || !signatureHeader) return false;
  if (!/^sha256=[0-9a-f]{64}$/.test(signatureHeader)) return false;
  const expected = createHmac("sha256", appSecret).update(rawBody, "utf8").digest("hex");
  const actual = signatureHeader.slice("sha256=".length);
  return timingSafeEqual(Buffer.from(actual, "utf8"), Buffer.from(expected, "utf8"));
}

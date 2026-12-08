/**
 * Meta Instagram Messaging client — outbound DMs with optional quick-reply
 * chips. Kept tiny on purpose: the bot logic lives in instagramBot.ts, this
 * file only knows how to talk to graph.facebook.com.
 *
 * Differences from the WhatsApp Cloud API (whatsapp.ts):
 *  - the customer is addressed by Instagram-scoped sender id (ig_sid), never
 *    by phone — Meta does not share phone numbers on Instagram;
 *  - interactive lists/buttons don't exist; quick_replies (max 13 chips,
 *    title ≤ 20 chars) are the tap-targets, and the bot also accepts typed
 *    numbers/names;
 *  - message text is capped at 1000 characters by Meta, so longer bot
 *    replies are clipped for delivery (the full text stays in the log).
 *
 * Webhook signature verification is Meta-platform HMAC — shared with the
 * WhatsApp webhook via verifyMetaSignature (imported by the route).
 */
const GRAPH_BASE = "https://graph.facebook.com/v21.0";
const TIMEOUT_MS = 10_000;

/** Meta caps Instagram message text at 1000 characters. */
export const IG_TEXT_LIMIT = 1000;
/** Meta allows at most 13 quick-reply chips per message. */
export const IG_MAX_QUICK_REPLIES = 13;

export class InstagramError extends Error {
  httpStatus: number | undefined;
  constructor(message: string, httpStatus?: number) {
    super(message);
    this.name = "InstagramError";
    this.httpStatus = httpStatus;
  }
}

export interface IgQuickReply {
  /** Chip label — Meta limit 20 chars. */
  title: string;
  /** Comes back as quick_reply.payload when tapped — Meta limit 1000 bytes. */
  payload: string;
}

export interface IgOutbound {
  text: string;
  quickReplies?: IgQuickReply[];
}

/** Clip text to Meta's 1000-char Instagram limit (log keeps the full body). */
export function clipText(text: string): string {
  if (text.length <= IG_TEXT_LIMIT) return text;
  return `${text.slice(0, IG_TEXT_LIMIT - 1)}…`;
}

/** Build the Send API payload for one outbound message. */
export function buildPayload(igSid: string, msg: IgOutbound): Record<string, unknown> {
  const message: Record<string, unknown> = { text: clipText(msg.text) };
  const chips = (msg.quickReplies ?? []).slice(0, IG_MAX_QUICK_REPLIES);
  if (chips.length > 0) {
    message.quick_replies = chips.map((c) => ({
      content_type: "text",
      title: c.title.slice(0, 20),
      payload: c.payload.slice(0, 1000),
    }));
  }
  return {
    recipient: { id: igSid },
    message,
  };
}

/** Send one DM via the Send API. Throws InstagramError on any failure. */
export async function sendMessage(
  accessToken: string,
  pageId: string,
  igSid: string,
  msg: IgOutbound,
): Promise<string | null> {
  const res = await fetch(`${GRAPH_BASE}/${pageId || "me"}/messages`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(buildPayload(igSid, msg)),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const data = (await res.json().catch(() => null)) as {
    message_id?: string;
    error?: { message?: string };
  } | null;
  if (!res.ok || data?.error) {
    throw new InstagramError(
      data?.error?.message ?? `Instagram API HTTP ${res.status}`,
      res.status,
    );
  }
  return data?.message_id ?? null;
}

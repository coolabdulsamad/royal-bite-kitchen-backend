/**
 * Instagram ordering bot (v54) — the state machine behind the DM ordering
 * channel. Inbound messages arrive from api/routes/instagramWebhook.ts (Meta
 * webhook in live mode, simulated payloads in dev); every reply is recorded
 * in instagram_messages and — when live credentials are stored — actually
 * sent through the Instagram Messaging API.
 *
 * Same design rules as the WhatsApp bot (whatsappBot.ts), adapted for
 * Instagram:
 *  - customers are keyed by Instagram-scoped sender id (ig_sid) — Meta never
 *    shares their phone, so the bot ASKS for a phone number at checkout and
 *    stores it on the session and the order (customer_instagram_sid on the
 *    order keeps status notifications working after the session expires);
 *  - Instagram has no interactive lists/buttons, so menus are numbered text
 *    plus quick-reply chips (max 13) — typed numbers and names work too;
 *  - one active session per ig_sid (30-min sliding expiry); abandoned carts
 *    expire cleanly and the next message starts fresh;
 *  - ordering runs through placeChannelOrder — the SAME pricing/idempotency
 *    core as the web shop and the WhatsApp bot;
 *  - STOP / START opt-out honored before anything else;
 *  - unknown input never dead-ends: it always lands on help + menu hint;
 *  - "talk to staff" sets needs_staff, which surfaces in the staff
 *    notification feed + the Instagram log in Settings.
 */
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  instagramMessages,
  instagramOptouts,
  instagramSessions,
  orders,
  settings,
} from "@db/schema";
import {
  bankTransferIsReady,
  paystackIsLive,
  resolveDeliveryFee,
  toBankTransferSettings,
  toBusinessSettings,
  toInstagramSettings,
  toOrderingSettings,
  toPaystackSettings,
  instagramIsLive,
  type BankTransferSettings,
  type InstagramSettings,
  type OrderingSettings,
  type PaystackSettings,
} from "@contracts/settings";
import { formatNaira } from "@contracts/money";
import { formatEtaRange, riderLegMinutes } from "@contracts/orders";
import { sendMessage, type IgOutbound, type IgQuickReply } from "./instagram";
import { loadPublicMenu, type PublicMenuCategory, type PublicMenuItem } from "./publicMenu";
import { placeChannelOrder, isDuplicateKey } from "./placeOrder";
import {
  attachReceiptToTransferOrder,
  createChannelPaymentIntent,
} from "./payments";
import { initializeTransaction } from "./paystack";
import { normalizeWaPhone } from "./whatsappBot";
import { priceOrderLines, type OrderLineInput } from "../pricing";
import { log } from "./logger";
import type { getDb } from "../queries/connection";

type Db = ReturnType<typeof getDb>;

const SESSION_TTL_MS = 30 * 60_000;
const ITEMS_PER_PAGE = 9; // leaves chip room for "More ▶" + "⬅ Menu"

/** Canonical ig_sid: digits only, 5–25 chars (Meta assigns numeric ids). */
export function normalizeIgSid(raw: string): string {
  return raw.replace(/\D/g, "").slice(0, 25);
}

interface SessionContext {
  catId?: number;
  page?: number;
  itemId?: number;
  groupIdx?: number;
  chosen?: number[];
  name?: string;
  phone?: string;
  /** Ids in the order they were last listed — enables "reply with 3". */
  shownIds?: number[];
  lastOrderNo?: string;
  fulfillment?: "pickup" | "delivery";
  address?: string;
  zoneId?: number | null;
  /** v58: reference of the open "pay now" intent (state await_payment). */
  paymentRef?: string;
}

interface Session {
  id: number;
  igSid: string;
  phone: string | null;
  state: string;
  cart: OrderLineInput[];
  ctx: SessionContext;
  needsStaff: boolean;
}

interface BotEnv {
  ig: InstagramSettings;
  businessName: string;
  businessPhone: string;
  prepNoticeMinutes: number;
  minOrderKobo: number;
  ordering: OrderingSettings;
  /** v58 checkout payments: Paystack "pay now" + manual bank transfer. */
  paystack: PaystackSettings;
  bank: BankTransferSettings;
  menu: PublicMenuCategory[];
  origin: string;
}

// ---------------------------------------------------------------------------
// Transport: every reply is logged; live mode also sends it through Meta.
// ---------------------------------------------------------------------------

async function reply(db: Db, ig: InstagramSettings, igSid: string, msg: IgOutbound): Promise<void> {
  await db.insert(instagramMessages).values({
    igSid,
    direction: "out",
    kind: msg.quickReplies?.length ? "quick" : "text",
    body: msg.text.slice(0, 4000),
  });
  if (!instagramIsLive(ig)) return; // dev mode: the log IS the outbox
  try {
    await sendMessage(ig.accessToken, ig.pageId, igSid, msg);
  } catch (err) {
    // Persist the failure into the conversation log — deployment logs are
    // hard to reach, and Settings → Instagram shows this row to the manager.
    const message = err instanceof Error ? err.message : String(err);
    await db
      .insert(instagramMessages)
      .values({ igSid, direction: "out", kind: "error", body: `SEND FAILED: ${message}`.slice(0, 4000) })
      .catch(() => {});
    log.error("instagram send failed", { sid: igSid.slice(-4), err: String(err) });
  }
}

// ---------------------------------------------------------------------------
// Session persistence
// ---------------------------------------------------------------------------

async function loadSession(
  db: Db,
  igSid: string,
): Promise<{ session: Session | null; expired: boolean }> {
  const [row] = await db
    .select()
    .from(instagramSessions)
    .where(eq(instagramSessions.igSid, igSid))
    .limit(1);
  if (!row) return { session: null, expired: false };
  if (row.expiresAt.getTime() < Date.now()) {
    await db.delete(instagramSessions).where(eq(instagramSessions.id, row.id));
    return { session: null, expired: true };
  }
  let cart: OrderLineInput[] = [];
  let ctx: SessionContext = {};
  try {
    cart = JSON.parse(row.cartJson) as OrderLineInput[];
  } catch {
    cart = [];
  }
  try {
    ctx = JSON.parse(row.contextJson) as SessionContext;
  } catch {
    ctx = {};
  }
  return {
    session: {
      id: row.id,
      igSid: row.igSid,
      phone: row.phone,
      state: row.state,
      cart: Array.isArray(cart) ? cart : [],
      ctx,
      needsStaff: row.needsStaff,
    },
    expired: false,
  };
}

async function saveSession(
  db: Db,
  igSid: string,
  phone: string | null,
  state: string,
  cart: OrderLineInput[],
  ctx: SessionContext,
  needsStaff: boolean,
): Promise<void> {
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  const cartJson = JSON.stringify(cart);
  const contextJson = JSON.stringify(ctx);
  await db
    .insert(instagramSessions)
    .values({ igSid, phone, state, cartJson, contextJson, needsStaff, expiresAt })
    .onDuplicateKeyUpdate({
      set: { phone, state, cartJson, contextJson, needsStaff, expiresAt },
    });
}

async function deleteSession(db: Db, igSid: string): Promise<void> {
  await db.delete(instagramSessions).where(eq(instagramSessions.igSid, igSid));
}

// ---------------------------------------------------------------------------
// Message builders
// ---------------------------------------------------------------------------

function cartLineKey(l: OrderLineInput): string {
  return `${l.itemId}:${[...l.optionIds].sort((a, b) => a - b).join(",")}`;
}

function findItem(menu: PublicMenuCategory[], itemId: number): PublicMenuItem | null {
  for (const c of menu) for (const it of c.items) if (it.id === itemId) return it;
  return null;
}

function findCategory(menu: PublicMenuCategory[], catId: number): PublicMenuCategory | null {
  return menu.find((c) => c.id === catId) ?? null;
}

/** Numbered text list — works with typed replies AND quick-reply chips. */
function numbered(rows: { label: string }[]): string {
  return rows.map((r, i) => `${i + 1}. ${r.label}`).join("\n");
}

async function sendCategories(db: Db, env: BotEnv, session: Session): Promise<void> {
  if (env.menu.length === 0) {
    await reply(db, env.ig, session.igSid, {
      text: `Our menu isn't available right now — please call ${env.businessPhone || "us"} to order. 🙏`,
    });
    return;
  }
  session.state = "menu";
  session.ctx = { ...session.ctx, shownIds: env.menu.map((c) => c.id) };
  const rows = env.menu.map((c) => ({ label: c.name }));
  await reply(db, env.ig, session.igSid, {
    text:
      `What are you craving? 🍽️\n\n${numbered(rows)}\n\n` +
      `Reply with a number or name — or type STATUS <order no> to track an order, CART to review your order, STAFF to talk to a person.`,
    quickReplies: env.menu.slice(0, 13).map((c) => ({ title: c.name, payload: `cat_${c.id}` })),
  });
}

async function sendItems(
  db: Db,
  env: BotEnv,
  session: Session,
  catId: number,
  page: number,
): Promise<void> {
  const cat = findCategory(env.menu, catId);
  if (!cat) {
    await sendCategories(db, env, session);
    return;
  }
  const offset = page * ITEMS_PER_PAGE;
  const slice = cat.items.slice(offset, offset + ITEMS_PER_PAGE);
  const hasMore = offset + ITEMS_PER_PAGE < cat.items.length;
  session.state = "items";
  session.ctx = { ...session.ctx, catId, page, shownIds: slice.map((i) => i.id) };
  const rows = slice.map((it) => ({ label: `${it.name} — ${formatNaira(it.priceKobo)}` }));
  if (hasMore) {
    rows.push({ label: `More items ▶ (${cat.items.length - offset - slice.length} more)` });
  }
  const chips: IgQuickReply[] = slice.map((it) => ({
    title: it.name,
    payload: `item_${it.id}`,
  }));
  if (hasMore) chips.push({ title: "More ▶", payload: `page_${catId}_${page + 1}` });
  chips.push({ title: "⬅ Menu", payload: "back_menu" });
  await reply(db, env.ig, session.igSid, {
    text: `*${cat.name}* — tap an item to add it (type MENU anytime to jump back):\n\n${numbered(rows)}`,
    quickReplies: chips.slice(0, 13),
  });
}

async function sendModifierGroup(db: Db, env: BotEnv, session: Session): Promise<void> {
  const item = findItem(env.menu, session.ctx.itemId ?? -1);
  if (!item) {
    await sendCategories(db, env, session);
    return;
  }
  const group = item.modifierGroups[session.ctx.groupIdx ?? 0];
  if (!group) {
    await sendQty(db, env, session);
    return;
  }
  const multi = group.selectionType !== "single";
  const chosen = new Set(session.ctx.chosen ?? []);
  const rows = group.options.map((o) => ({
    label:
      `${chosen.has(o.id) ? "✓ " : ""}${o.name}` +
      (o.priceDeltaKobo > 0 ? ` (+ ${formatNaira(o.priceDeltaKobo)})` : ""),
  }));
  if (multi) rows.push({ label: "Done ✓" });
  session.state = "item";
  const chips: IgQuickReply[] = group.options.map((o) => ({
    title: `${chosen.has(o.id) ? "✓ " : ""}${o.name}`.slice(0, 20),
    payload: `mod_${o.id}`,
  }));
  if (multi) chips.push({ title: "Done ✓", payload: "moddone" });
  await reply(db, env.ig, session.igSid, {
    text:
      `*${item.name}* — ${group.name}` +
      (multi ? " (pick any, then Done ✓)" : " (pick one)") +
      `:\n\n${numbered(rows)}`,
    quickReplies: chips.slice(0, 13),
  });
}

async function sendQty(db: Db, env: BotEnv, session: Session): Promise<void> {
  const item = findItem(env.menu, session.ctx.itemId ?? -1);
  if (!item) {
    await sendCategories(db, env, session);
    return;
  }
  session.state = "qty";
  await reply(db, env.ig, session.igSid, {
    text: `How many × *${item.name}*?`,
    quickReplies: [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => ({
      title: `${n}`,
      payload: `qty_${n}`,
    })),
  });
}

async function sendCart(db: Db, env: BotEnv, session: Session, note?: string): Promise<void> {
  if (session.cart.length === 0) {
    session.state = "menu";
    await reply(db, env.ig, session.igSid, {
      text: `Your cart is empty 🛒 — type MENU to start browsing.`,
      quickReplies: [{ title: "🍽️ Menu", payload: "cmd_menu" }],
    });
    return;
  }
  let priced;
  try {
    priced = await priceOrderLines(db, session.cart);
  } catch (err) {
    // An item went unavailable mid-chat — drop broken lines and say so.
    session.cart = [];
    session.state = "menu";
    await reply(db, env.ig, session.igSid, {
      text:
        `Something in your cart just became unavailable, so I cleared it to be safe 🙏 ` +
        `Type MENU to start again — sorry about that!`,
      quickReplies: [{ title: "🍽️ Menu", payload: "cmd_menu" }],
    });
    return;
  }
  session.state = "cart";
  const lines = priced.pricedLines.map(
    (l) =>
      `• ${l.quantity}× ${l.itemName}${l.modifiers.length > 0 ? ` (${l.modifiers.map((m) => m.option).join(", ")})` : ""} — ${formatNaira(l.lineTotalKobo)}`,
  );
  await reply(db, env.ig, session.igSid, {
    text:
      (note ? `${note}\n\n` : "") +
      `🛒 *Your order:*\n${lines.join("\n")}\n\n*Items: ${formatNaira(priced.subtotalKobo)}*` +
      `\n(${env.ordering.deliveryEnabled ? "pickup or delivery — fees shown at checkout" : `pay at pickup — ready in about ${env.prepNoticeMinutes} min`})`,
    quickReplies: [
      { title: "＋ Add more", payload: "addmore" },
      { title: "Checkout ✅", payload: "checkout" },
      { title: "Clear cart", payload: "clearcart" },
    ],
  });
}

/** Current server-side quote for the session delivery choice (never trust the stored fee). */
function deliveryQuoteForSession(env: BotEnv, session: Session) {
  if (session.ctx.fulfillment !== "delivery") return null;
  return resolveDeliveryFee(env.ordering, session.ctx.zoneId ?? null);
}

async function sendFulfillment(db: Db, env: BotEnv, session: Session): Promise<void> {
  const pickupOn = env.ordering.pickupEnabled;
  const deliveryOn = env.ordering.deliveryEnabled;
  if (pickupOn && !deliveryOn) {
    session.ctx.fulfillment = "pickup";
    await sendConfirm(db, env, session);
    return;
  }
  if (deliveryOn && !pickupOn) {
    session.ctx.fulfillment = "delivery";
    await sendZones(db, env, session);
    return;
  }
  if (!pickupOn && !deliveryOn) {
    session.state = "cart";
    await reply(db, env.ig, session.igSid, {
      text: `Both pickup and delivery are off right now — please call ${env.businessPhone || "us"} 🙏`,
    });
    return;
  }
  session.state = "fulfillment";
  await reply(db, env.ig, session.igSid, {
    text: `How should we get the food to you?`,
    quickReplies: [
      { title: "🏃 Pickup", payload: "ful_pickup" },
      { title: "🛵 Delivery", payload: "ful_delivery" },
    ],
  });
}

async function sendZones(db: Db, env: BotEnv, session: Session): Promise<void> {
  session.state = "zone";
  const zones = env.ordering.zones.filter((z) => z.active).slice(0, 12);
  // shownIds = zone ids in listed order; ordinal N+1 (last row) = "Other areas".
  session.ctx = { ...session.ctx, fulfillment: "delivery", shownIds: zones.map((z) => z.id) };
  const rows = zones.map((z) => ({ label: `${z.name} — ${formatNaira(z.feeKobo)}` }));
  rows.push({ label: `Other areas — ${formatNaira(env.ordering.deliveryFeeKobo)}` });
  const chips: IgQuickReply[] = zones.map((z) => ({
    title: z.name.slice(0, 20),
    payload: `zone_${z.id}`,
  }));
  chips.push({ title: "Other areas", payload: "zone_other" });
  await reply(db, env.ig, session.igSid, {
    text: `Where are we delivering? Pick your area — the fee is added once.\n\n${numbered(rows)}`,
    quickReplies: chips.slice(0, 13),
  });
}

async function sendAskAddress(db: Db, env: BotEnv, session: Session): Promise<void> {
  session.state = "checkout_address";
  const quote = deliveryQuoteForSession(env, session);
  await reply(db, env.ig, session.igSid, {
    text:
      `Got it — *${quote?.zoneName ?? "Other areas"}* delivery (${formatNaira(quote?.feeKobo ?? 0)}).\n` +
      `Now reply with the full delivery address (street, house number, landmark).`,
  });
}

async function sendConfirm(db: Db, env: BotEnv, session: Session): Promise<void> {
  const priced = await priceOrderLines(db, session.cart);
  session.state = "confirm";
  const lines = priced.pricedLines.map(
    (l) => `• ${l.quantity}× ${l.itemName} — ${formatNaira(l.lineTotalKobo)}`,
  );
  const quote = deliveryQuoteForSession(env, session);
  if (session.ctx.fulfillment === "delivery") {
    if (!quote) {
      // Zones changed mid-chat — make the customer pick a fresh area.
      session.ctx.zoneId = undefined;
      await sendZones(db, env, session);
      return;
    }
    if (!session.ctx.address) {
      await sendAskAddress(db, env, session);
      return;
    }
  }
  const feeKobo = quote?.feeKobo ?? 0;
  const totalKobo = priced.subtotalKobo + feeKobo;
  // ETA line (v57): pickup = kitchen prep; delivery = prep + zone travel.
  const etaMinutes = quote
    ? env.prepNoticeMinutes + quote.etaMinutes
    : env.prepNoticeMinutes;
  await reply(db, env.ig, session.igSid, {
    text:
      `Please confirm 🙏\n\n${lines.join("\n")}\n\n` +
      `*Items: ${formatNaira(priced.subtotalKobo)}*\n` +
      (quote
        ? `*Delivery (${quote.zoneName}): ${formatNaira(feeKobo)}*\n` +
          `*Total: ${formatNaira(totalKobo)}*\n` +
          `Name: ${session.ctx.name}\nPhone: ${session.ctx.phone}\nDeliver to: ${session.ctx.address}\n` +
          `Estimated delivery time: *${formatEtaRange(etaMinutes)}* ⏱️`
        : `*Total: ${formatNaira(totalKobo)}*\n` +
          `Name: ${session.ctx.name}\nPhone: ${session.ctx.phone}\nPickup at ${env.businessName}\n` +
          `Ready in about ${formatEtaRange(etaMinutes)} ⏱️`),
    quickReplies: [
      { title: "✅ Place order", payload: "confirm" },
      { title: "✖ Cancel", payload: "cancel" },
    ],
  });
}

/**
 * v58 checkout payment choice — same three options as the WhatsApp bot,
 * rendered as quick-reply chips (Instagram has no interactive lists).
 */
function paymentOptionsAvailable(env: BotEnv): boolean {
  return env.paystack.enabled || bankTransferIsReady(env.bank);
}

async function sendPaymentChoice(db: Db, env: BotEnv, session: Session): Promise<void> {
  if (!paymentOptionsAvailable(env)) {
    await placeOrderFromSession(db, env, session, "handover");
    return;
  }
  session.state = "payment";
  const priced = await priceOrderLines(db, session.cart);
  const quote = deliveryQuoteForSession(env, session);
  const totalKobo = priced.subtotalKobo + (quote?.feeKobo ?? 0);
  const chips: IgQuickReply[] = [];
  if (env.paystack.enabled) chips.push({ title: "💳 Pay now online", payload: "pay_now" });
  if (bankTransferIsReady(env.bank)) chips.push({ title: "🏦 Bank transfer", payload: "pay_transfer" });
  chips.push({
    title: session.ctx.fulfillment === "delivery" ? "🤝 Pay on delivery" : "🤝 Pay at pickup",
    payload: "pay_later",
  });
  chips.push({ title: "✖ Cancel", payload: "cancel" });
  await reply(db, env.ig, session.igSid, {
    text:
      `*Total: ${formatNaira(totalKobo)}* — how would you like to pay? 💳\n` +
      `Paying now confirms your order instantly; transfer needs a quick receipt check.`,
    quickReplies: chips,
  });
}

/** v58 "💳 Pay now": freeze the cart into a payment intent, send the link. */
async function startBotPayment(db: Db, env: BotEnv, session: Session): Promise<void> {
  if (session.cart.length === 0 || !session.ctx.name || !session.ctx.phone) {
    await sendCategories(db, env, session);
    return;
  }
  const fulfillment = session.ctx.fulfillment ?? "pickup";
  const quote = deliveryQuoteForSession(env, session);
  if (fulfillment === "delivery" && (!quote || !session.ctx.address)) {
    await sendZones(db, env, session);
    return;
  }
  try {
    const live = paystackIsLive(env.paystack);
    const intent = await createChannelPaymentIntent(db, {
      channel: "instagram",
      phone: session.ctx.phone,
      instagramSid: session.igSid,
      customerName: session.ctx.name,
      lines: session.cart,
      fulfillment,
      delivery:
        fulfillment === "delivery" && quote && session.ctx.address
          ? {
              address: session.ctx.address,
              zoneId: quote.zoneId,
              zoneName: quote.zoneName,
              feeKobo: quote.feeKobo,
              etaMinutes: quote.etaMinutes,
            }
          : undefined,
      prepNoticeMinutes: env.prepNoticeMinutes,
      minOrderKobo: env.minOrderKobo,
      idempotencyKey: `igpay-${session.igSid}-${session.id}`,
      origin: env.origin,
      paystackSecretKey: live ? env.paystack.secretKey : null,
      initialize: initializeTransaction,
    });
    session.state = "await_payment";
    session.ctx.paymentRef = intent.reference;
    const payUrl =
      intent.authorizationUrl ?? `${env.origin}/order/pay/confirm?ref=${intent.reference}`;
    await reply(db, env.ig, session.igSid, {
      text:
        `💳 Pay *${formatNaira(intent.amountKobo)}* securely here:\n${payUrl}\n\n` +
        `Once it goes through your order is confirmed AUTOMATICALLY — no receipt needed. ` +
        `The link expires in 30 minutes.\n\n` +
        `Changed your mind? Type *TRANSFER* for bank transfer or *LATER* to pay on ` +
        `${fulfillment === "delivery" ? "delivery" : "pickup"}.`,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Something went wrong";
    await reply(db, env.ig, session.igSid, {
      text: `I couldn't start online payment: ${message}\n\nType *TRANSFER* for bank transfer or *LATER* to pay on ${fulfillment === "delivery" ? "delivery" : "pickup"}.`,
    });
  }
}

/**
 * v58 receipt intake — an image DM is tied to the customer's latest unpaid
 * bank-transfer order. Instagram attachments arrive as CDN URLs (no auth
 * needed); dev payloads may carry the image inline as dataBase64.
 */
async function handleReceiptImage(
  db: Db,
  env: BotEnv,
  igSid: string,
  image: { url?: string; dataBase64?: string },
): Promise<string> {
  let mime = "image/jpeg";
  let dataBase64: string;
  let bytes: number;
  if (image.dataBase64) {
    dataBase64 = image.dataBase64;
    bytes = Math.floor((dataBase64.length * 3) / 4);
  } else if (image.url) {
    try {
      const res = await fetch(image.url, { signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength > 10 * 1024 * 1024) throw new Error("image too large");
      mime = res.headers.get("content-type")?.split(";")[0] ?? mime;
      dataBase64 = buf.toString("base64");
      bytes = buf.byteLength;
    } catch (err) {
      log.error("instagram media download failed", { err: String(err) });
      await reply(db, env.ig, igSid, {
        text: `I couldn't download that photo 😕 — please send it again (a clear shot of the transfer receipt).`,
      });
      return "media-failed";
    }
  } else {
    return "image-ignored";
  }
  if (!mime.startsWith("image/")) {
    await reply(db, env.ig, igSid, {
      text: `That doesn't look like a photo — please snap the receipt/debit alert and send it as an image 📸`,
    });
    return "receipt-not-image";
  }
  const attached = await attachReceiptToTransferOrder(db, {
    channel: "instagram",
    instagramSid: igSid,
    mime,
    dataBase64,
    bytes,
  });
  if (!attached) {
    await reply(db, env.ig, igSid, {
      text:
        `Thanks for the photo! I couldn't match it to an unpaid transfer order on this chat 🤔\n` +
        `If you're paying for an order, type STATUS <order no> to check it, or STAFF to talk to the team.`,
    });
    return "receipt-unmatched";
  }
  await reply(db, env.ig, igSid, {
    text:
      `📸 *Receipt received* for order *${attached.orderNo}* — thank you!\n` +
      `The team has been notified and will confirm your payment shortly. ` +
      `We'll message you here the moment it's marked paid. 🙏`,
  });
  return "receipt-attached";
}

async function placeOrderFromSession(
  db: Db,
  env: BotEnv,
  session: Session,
  paymentMethod: "handover" | "transfer" = "handover",
): Promise<void> {
  if (session.cart.length === 0 || !session.ctx.name || !session.ctx.phone) {
    await sendCategories(db, env, session);
    return;
  }
  try {
    const fulfillment = session.ctx.fulfillment ?? "pickup";
    const quote = deliveryQuoteForSession(env, session);
    if (fulfillment === "delivery") {
      if (!quote || !session.ctx.address) {
        await reply(db, env.ig, session.igSid, {
          text: `That delivery area isn't available anymore — please pick again.`,
        });
        await sendZones(db, env, session);
        return;
      }
    }
    const placed = await placeChannelOrder(db, {
      source: "instagram",
      phone: session.ctx.phone,
      instagramSid: session.igSid,
      customerName: session.ctx.name,
      lines: session.cart,
      idempotencyKey: `ig-${session.igSid}-${session.id}`,
      minOrderKobo: env.minOrderKobo,
      fulfillment,
      paymentMethod,
      delivery:
        fulfillment === "delivery" && quote && session.ctx.address
          ? {
              address: session.ctx.address,
              zoneId: quote.zoneId,
              zoneName: quote.zoneName,
              feeKobo: quote.feeKobo,
              etaMinutes: quote.etaMinutes,
            }
          : undefined,
      prepNoticeMinutes: env.prepNoticeMinutes,
    });
    session.ctx.lastOrderNo = placed.orderNo;
    const etaLine = placed.etaMinutes
      ? fulfillment === "delivery"
        ? `Estimated delivery time: *${formatEtaRange(placed.etaMinutes)}* ⏱️\n`
        : `Ready in about *${formatEtaRange(placed.etaMinutes)}* ⏱️\n`
      : "";
    // Bank transfer (v58): order on the board UNPAID — receipt photo into
    // this chat, staff confirm on the order card, customer gets notified.
    const paymentLine =
      paymentMethod === "transfer"
        ? `*To pay, transfer ${formatNaira(placed.totalKobo)} to:*\n\n` +
          `🏦 Bank: *${env.bank.bankName}*\n` +
          `Account: *${env.bank.accountNumber}*\n` +
          `Name: *${env.bank.accountName}*\n\n` +
          `Then snap the receipt or debit alert and *send it HERE as a photo* 📸 — ` +
          `we'll confirm it and fire the kitchen immediately.\n`
        : `Total: ${formatNaira(placed.totalKobo)} — pay ${fulfillment === "delivery" ? "the rider on arrival" : "at pickup"}.\n`;
    await reply(db, env.ig, session.igSid, {
      text:
        `🎉 Order *${placed.orderNo}* confirmed${placed.duplicate ? " (already placed)" : ""}!\n\n` +
        (placed.feeKobo > 0
          ? `Items: ${formatNaira(placed.subtotalKobo)}\nDelivery: ${formatNaira(placed.feeKobo)}\n`
          : "") +
        (paymentMethod === "transfer" ? `Total: *${formatNaira(placed.totalKobo)}*\n` : "") +
        paymentLine +
        etaLine +
        (fulfillment === "delivery"
          ? `Deliver to: ${session.ctx.address}\n`
          : "") +
        `We'll message you here as it moves.` +
        `\n\nTrack it anytime: type STATUS ${placed.orderNo}\n` +
        `or visit ${env.origin}/order/track?no=${placed.orderNo}`,
    });
    // The order is placed — retire the session so the next message starts a
    // fresh cart (and a fresh idempotency key).
    await deleteSession(db, session.igSid);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Something went wrong";
    await reply(db, env.ig, session.igSid, {
      text: `I couldn't place that order: ${message}\n\nType CART to review your order or MENU to start over.`,
    });
  }
}

async function sendStatus(
  db: Db,
  env: BotEnv,
  session: Session,
  orderNoRaw: string,
  phoneRaw?: string,
): Promise<void> {
  const orderNo = orderNoRaw.trim().toUpperCase();
  const [order] = await db
    .select({
      orderNo: orders.orderNo,
      status: orders.status,
      totalKobo: orders.totalKobo,
      customerPhone: orders.customerPhone,
      customerInstagramSid: orders.customerInstagramSid,
      fulfillment: orders.fulfillment,
      deliveryAddress: orders.deliveryAddress,
      deliveryZone: orders.deliveryZone,
      deliveryFeeKobo: orders.deliveryFeeKobo,
      paymentMethod: orders.paymentMethod,
      saleId: orders.saleId,
    })
    .from(orders)
    .where(
      and(eq(orders.orderNo, orderNo), inArray(orders.source, ["web", "whatsapp", "instagram"])),
    )
    .limit(1);
  // Anti-oracle (same rule as webshop.trackOrder): the caller must prove they
  // own the order — either they're chatting from the ig_sid that placed it,
  // or they know the phone number it was placed with.
  let allowed = false;
  if (order) {
    if (order.customerInstagramSid && order.customerInstagramSid === session.igSid) {
      allowed = true;
    } else {
      const proof = phoneRaw ?? session.ctx.phone ?? session.phone ?? "";
      const digits = proof.replace(/\D/g, "");
      if (digits.length >= 7 && order.customerPhone?.endsWith(digits.slice(-10))) {
        allowed = true;
      }
    }
  }
  if (!order || !allowed) {
    await reply(db, env.ig, session.igSid, {
      text:
        `I couldn't find order "${orderNo}" for this chat 🤔\n` +
        `If you ordered with a different account, type STATUS ${orderNo} <phone you ordered with>.`,
    });
    return;
  }
  const statusText: Record<string, string> = {
    placed: "received and waiting for the kitchen 📋",
    preparing: "on the fire right now 👨‍🍳",
    ready:
      order.fulfillment === "delivery"
        ? `ready and waiting for a rider ✅ — we'll message when it's on the way`
        : `READY for pickup ✅ — come on over! (${formatNaira(order.totalKobo)}, pay at pickup)`,
    delivering: "on the way with our rider 🛵",
    delivered: "delivered — enjoy! 😋",
    served: "served — enjoy! 😋",
    completed: "completed — thank you! 🙏",
    cancelled: "cancelled. Sorry about that — call us if this looks wrong.",
  };
  const deliveryNote =
    order.fulfillment === "delivery"
      ? `\nDeliver to: ${order.deliveryAddress ?? "—"}` +
        `\nArea: ${order.deliveryZone ?? "Other areas"}` +
        `\nDelivery fee: ${formatNaira(order.deliveryFeeKobo)}`
      : "";
  const paymentNote =
    order.saleId
      ? "\nPayment: ✅ confirmed"
      : order.paymentMethod === "transfer"
        ? "\nPayment: 🏦 awaiting transfer confirmation — send your receipt photo here if you haven't."
        : "";
  await reply(db, env.ig, session.igSid, {
    text: `Order *${order.orderNo}* is ${statusText[order.status] ?? order.status}${deliveryNote}${paymentNote}`,
  });
}

async function sendHelp(db: Db, env: BotEnv, igSid: string): Promise<void> {
  await reply(db, env.ig, igSid, {
    text:
      `Here's what I can do 🤖\n\n` +
      `• *MENU* — browse and place an order\n` +
      `• *CART* — review what you've picked\n` +
      `• *STATUS ORD-000123* — track an order\n` +
      `• *STAFF* — talk to a person\n` +
      `• *STOP* — no more messages from us\n\n` +
      `You can also order on the web: ${env.origin}/order`,
    quickReplies: [
      { title: "🍽️ Menu", payload: "cmd_menu" },
      { title: "🛒 Cart", payload: "cmd_cart" },
      { title: "🙋 Staff", payload: "cmd_staff" },
    ],
  });
}

// ---------------------------------------------------------------------------
// Inbound entry point
// ---------------------------------------------------------------------------

export interface InboundArgs {
  igSid: string;
  igMessageId?: string;
  text?: string;
  replyId?: string;
  replyTitle?: string;
  /** v58: inbound image (bank-transfer receipt) — CDN url in live mode,
   *  inline dataBase64 for dev-simulated payloads. */
  image?: { url?: string; dataBase64?: string };
  origin: string;
}

export async function handleInbound(db: Db, args: InboundArgs): Promise<string> {
  const igSid = normalizeIgSid(args.igSid);
  if (igSid.length < 5) return "bad-sid";

  // Inbound dedupe: Meta retries webhook deliveries, so the mid unique
  // index is the idempotency latch — a retried message is logged once and
  // processed once. (Dev payloads without a mid skip this.)
  if (args.igMessageId) {
    try {
      await db.insert(instagramMessages).values({
        igSid,
        direction: "in",
        kind: args.image ? "image" : "text",
        igMessageId: args.igMessageId,
        body: (args.image ? "[Receipt image]" : (args.text ?? (args.replyTitle ? `[tap] ${args.replyTitle}` : args.replyId ?? ""))).slice(0, 4000),
      });
    } catch (err) {
      if (isDuplicateKey(err)) return "duplicate";
      throw err;
    }
  } else {
    await db.insert(instagramMessages).values({
      igSid,
      direction: "in",
      kind: args.image ? "image" : "text",
      body: (args.image ? "[Receipt image]" : (args.text ?? args.replyId ?? "")).slice(0, 4000),
    });
  }

  const rows = await db.select({ key: settings.key, value: settings.value }).from(settings);
  const ig = toInstagramSettings(rows);
  const ordering = toOrderingSettings(rows);
  const business = toBusinessSettings(rows);
  const env: BotEnv = {
    ig,
    businessName: business.businessName,
    businessPhone: business.businessPhone,
    prepNoticeMinutes: ordering.prepNoticeMinutes,
    minOrderKobo: ordering.minOrderKobo,
    ordering,
    paystack: toPaystackSettings(rows),
    bank: toBankTransferSettings(rows),
    menu: [],
    origin: args.origin,
  };

  const text = (args.text ?? "").trim();
  const lower = text.toLowerCase();
  const replyId = args.replyId ?? "";

  // ── Opt-out / opt-in — honored before anything else, even when closed ──
  const [optout] = await db
    .select()
    .from(instagramOptouts)
    .where(eq(instagramOptouts.igSid, igSid))
    .limit(1);
  if (optout) {
    if (lower === "start" || lower === "unstop") {
      await db.delete(instagramOptouts).where(eq(instagramOptouts.igSid, igSid));
      await reply(db, ig, igSid, {
        text: `Welcome back! ✅ You'll hear from us again. Type MENU to start an order.`,
      });
      return "optin";
    }
    return "opted-out";
  }
  if (lower === "stop" || lower === "unsubscribe") {
    await db
      .insert(instagramOptouts)
      .values({ igSid })
      .onDuplicateKeyUpdate({ set: { igSid } });
    await deleteSession(db, igSid);
    await reply(db, ig, igSid, {
      text: `Done — no more messages from us 👋 (Send START anytime to opt back in.)`,
    });
    return "optout";
  }

  // ── Receipt photos (v58) — handled BEFORE the channel gate: a transfer
  // receipt for an open order must land even when ordering is closed. ──
  if (args.image) {
    return handleReceiptImage(db, env, igSid, args.image);
  }

  // ── Channel gate ──
  if (!ordering.enabled || !ordering.instagramEnabled) {
    await reply(db, ig, igSid, {
      text: `Thanks for messaging ${business.businessName}! Online ordering is closed right now — please call ${business.businessPhone || "us"} and we'll sort you out. 🙏`,
    });
    return "closed";
  }

  env.menu = await loadPublicMenu(db);

  // ── Session (30-min sliding expiry; expired carts start fresh) ──
  const loaded = await loadSession(db, igSid);
  let session: Session = loaded.session ?? {
    id: 0,
    igSid,
    phone: null,
    state: "start",
    cart: [],
    ctx: {},
    needsStaff: false,
  };
  // session.id is 0 for a brand-new row — persist + reload so the checkout
  // idempotency key (ig-{sid}-{session.id}) is stable for this cart.
  if (session.id === 0) {
    await saveSession(db, igSid, session.phone, session.state, session.cart, session.ctx, session.needsStaff);
    const fresh = await loadSession(db, igSid);
    if (fresh.session) session = fresh.session;
  }

  if (loaded.expired) {
    await reply(db, ig, igSid, {
      text: `Your previous cart timed out after 30 minutes, so we're starting fresh 🔄`,
    });
  }

  const finish = async (outcome: string): Promise<string> => {
    await saveSession(db, igSid, session.phone, session.state, session.cart, session.ctx, session.needsStaff);
    return outcome;
  };

  // ── Quick-reply taps (payloads) ──
  if (replyId) {
    if (replyId === "cmd_menu" || replyId === "back_menu" || replyId === "addmore") {
      await sendCategories(db, env, session);
      return finish("menu");
    }
    if (replyId === "cmd_cart") {
      await sendCart(db, env, session);
      return finish("cart");
    }
    if (replyId === "cmd_staff") {
      session.needsStaff = true;
      await reply(db, ig, igSid, {
        text:
          `No problem — I've flagged your chat for the team 🙋 ` +
          `Someone will reach out shortly.${env.businessPhone ? ` In a hurry? Call ${env.businessPhone}.` : ""}`,
      });
      return finish("needs-staff");
    }
    if (replyId.startsWith("cat_")) {
      await sendItems(db, env, session, Number(replyId.slice(4)), 0);
      return finish("items");
    }
    if (replyId.startsWith("page_")) {
      const [, catId, page] = replyId.split("_");
      await sendItems(db, env, session, Number(catId), Number(page));
      return finish("items-page");
    }
    if (replyId.startsWith("item_")) {
      const itemId = Number(replyId.slice(5));
      const item = findItem(env.menu, itemId);
      if (!item) {
        await reply(db, ig, igSid, {
          text: `That item isn't available right now 🙏 — type MENU to see what's cooking.`,
        });
        return finish("item-gone");
      }
      session.ctx = { ...session.ctx, itemId, groupIdx: 0, chosen: [] };
      if (item.modifierGroups.length === 0) {
        await sendQty(db, env, session);
        return finish("qty");
      }
      await sendModifierGroup(db, env, session);
      return finish("modifiers");
    }
    if (replyId.startsWith("mod_") || replyId === "moddone") {
      const item = findItem(env.menu, session.ctx.itemId ?? -1);
      const group = item?.modifierGroups[session.ctx.groupIdx ?? 0];
      if (!item || !group) {
        await sendCategories(db, env, session);
        return finish("lost-item");
      }
      const chosen = new Set(session.ctx.chosen ?? []);
      if (replyId !== "moddone") {
        const optionId = Number(replyId.slice(4));
        const option = group.options.find((o) => o.id === optionId);
        if (!option) {
          await sendModifierGroup(db, env, session);
          return finish("bad-option");
        }
        if (group.selectionType === "single") {
          for (const o of group.options) chosen.delete(o.id);
          chosen.add(optionId);
          session.ctx.chosen = [...chosen];
          session.ctx.groupIdx = (session.ctx.groupIdx ?? 0) + 1;
          await sendModifierGroup(db, env, session);
          return finish("mod-single");
        }
        if (chosen.has(optionId)) chosen.delete(optionId);
        else chosen.add(optionId);
        session.ctx.chosen = [...chosen];
        await sendModifierGroup(db, env, session);
        return finish("mod-toggle");
      }
      // moddone
      if (group.required && !group.options.some((o) => chosen.has(o.id))) {
        await reply(db, ig, igSid, {
          text: `"${group.name}" needs at least one choice 🙏 — tap one above.`,
        });
        return finish("mod-required");
      }
      session.ctx.groupIdx = (session.ctx.groupIdx ?? 0) + 1;
      await sendModifierGroup(db, env, session);
      return finish("mod-done");
    }
    if (replyId.startsWith("qty_")) {
      const qty = Math.max(1, Math.min(99, Number(replyId.slice(4)) || 1));
      const itemId = session.ctx.itemId ?? -1;
      if (!findItem(env.menu, itemId)) {
        await sendCategories(db, env, session);
        return finish("lost-item");
      }
      const line: OrderLineInput = { itemId, quantity: qty, optionIds: session.ctx.chosen ?? [] };
      const key = cartLineKey(line);
      const existing = session.cart.find((l) => cartLineKey(l) === key);
      if (existing) existing.quantity = Math.min(99, existing.quantity + qty);
      else session.cart.push(line);
      session.ctx = { phone: session.ctx.phone, name: session.ctx.name };
      await sendCart(db, env, session, `Added ${qty}× ${findItem(env.menu, itemId)?.name ?? "item"} ✅`);
      return finish("added");
    }
    if (replyId === "clearcart") {
      session.cart = [];
      session.state = "menu";
      await reply(db, ig, igSid, { text: `Cart cleared 🧹 — type MENU to start again.` });
      return finish("cleared");
    }
    if (replyId === "checkout") {
      if (session.cart.length === 0) {
        await sendCart(db, env, session);
        return finish("empty-checkout");
      }
      await sendAskName(db, env, session);
      return finish("ask-name");
    }
    if (replyId === "ful_pickup") {
      session.ctx.fulfillment = "pickup";
      session.ctx.zoneId = undefined;
      session.ctx.address = undefined;
      await sendConfirm(db, env, session);
      return finish("pickup");
    }
    if (replyId === "ful_delivery") {
      await sendZones(db, env, session);
      return finish("zones");
    }
    if (replyId === "zone_other" || replyId.startsWith("zone_")) {
      session.ctx.zoneId = replyId === "zone_other" ? null : Number(replyId.slice(5));
      const quote = deliveryQuoteForSession(env, session);
      if (!quote) {
        await reply(db, ig, igSid, {
          text: `That delivery area isn't available anymore — please pick again.`,
        });
        await sendZones(db, env, session);
        return finish("stale-zone");
      }
      await sendAskAddress(db, env, session);
      return finish("ask-address");
    }
    if (replyId === "confirm") {
      if (session.state !== "confirm") {
        await sendCategories(db, env, session);
        return finish("stale-confirm");
      }
      // v58: with payments configured the customer picks HOW to pay first;
      // otherwise the order goes straight to the board (pay on handover).
      await sendPaymentChoice(db, env, session);
      return finish("payment-choice");
    }
    if (replyId === "pay_now") {
      if (session.state !== "payment" && session.state !== "await_payment") {
        await sendCategories(db, env, session);
        return finish("stale-pay");
      }
      if (!env.paystack.enabled) {
        await sendPaymentChoice(db, env, session);
        return finish("pay-unavailable");
      }
      await startBotPayment(db, env, session);
      return finish("pay-link");
    }
    if (replyId === "pay_transfer") {
      if (session.state !== "payment" && session.state !== "await_payment") {
        await sendCategories(db, env, session);
        return finish("stale-pay");
      }
      if (!bankTransferIsReady(env.bank)) {
        await sendPaymentChoice(db, env, session);
        return finish("pay-unavailable");
      }
      await placeOrderFromSession(db, env, session, "transfer");
      return "ordered"; // session retired inside placeOrderFromSession
    }
    if (replyId === "pay_later") {
      if (session.state !== "payment" && session.state !== "await_payment") {
        await sendCategories(db, env, session);
        return finish("stale-pay");
      }
      await placeOrderFromSession(db, env, session, "handover");
      return "ordered"; // session retired inside placeOrderFromSession
    }
    if (replyId === "cancel") {
      session.state = "cart";
      await sendCart(db, env, session, "No problem — order cancelled before it reached the kitchen.");
      return finish("cancelled-checkout");
    }
    await sendHelp(db, env, igSid);
    return finish("unknown-reply");
  }

  // ── Text commands (work in every state) ──
  if (lower === "menu" || lower === "order" || lower === "food") {
    await sendCategories(db, env, session);
    return finish("menu");
  }
  if (lower === "cart" || lower === "basket") {
    await sendCart(db, env, session);
    return finish("cart");
  }
  if (lower === "checkout") {
    if (session.cart.length === 0) await sendCart(db, env, session);
    else await sendAskName(db, env, session);
    return finish("checkout");
  }
  if (lower === "help" || lower === "?") {
    await sendHelp(db, env, igSid);
    return finish("help");
  }
  if (["human", "staff", "agent", "person", "talk to staff", "call me"].includes(lower)) {
    session.needsStaff = true;
    await reply(db, ig, igSid, {
      text:
        `No problem — I've flagged your chat for the team 🙋 ` +
        `Someone will reach out shortly.${env.businessPhone ? ` In a hurry? Call ${env.businessPhone}.` : ""}`,
    });
    return finish("needs-staff");
  }
  const statusMatch =
    lower.match(/^status\s+(\S+)(?:\s+(\S+))?$/) ?? lower.match(/^(ord-\d{1,10})$/);
  if (statusMatch) {
    await sendStatus(db, env, session, statusMatch[1], statusMatch[2]);
    return finish("status");
  }
  if (["hi", "hello", "hey", "start", "good morning", "good afternoon", "good evening", "get_started"].includes(lower)) {
    await reply(db, ig, igSid, { text: ig.welcomeText });
    await sendCategories(db, env, session);
    return finish("welcome");
  }

  // ── State-dependent text ──
  if (session.state === "checkout_name") {
    if (text.length < 2 || text.length > 120) {
      await reply(db, ig, igSid, {
        text: `That name doesn't look right — reply with the name for the order (2–120 characters).`,
      });
      return finish("bad-name");
    }
    session.ctx.name = text;
    await sendAskPhone(db, env, session);
    return finish("ask-phone");
  }
  if (session.state === "checkout_phone") {
    const phone = normalizeWaPhone(text);
    if (phone.length < 7 || phone.length > 15) {
      await reply(db, ig, igSid, {
        text: `That phone number doesn't look right — reply with the number for this order (e.g. 0803 123 4567).`,
      });
      return finish("bad-phone");
    }
    session.ctx.phone = phone;
    session.phone = phone;
    await sendFulfillment(db, env, session);
    return finish("fulfillment");
  }
  if (session.state === "checkout_address") {
    if (text.length < 5 || text.length > 500) {
      await reply(db, ig, igSid, {
        text: `Please reply with the full delivery address — street, house number and a landmark (5–500 characters).`,
      });
      return finish("bad-address");
    }
    session.ctx.address = text;
    await sendConfirm(db, env, session);
    return finish("confirm");
  }
  // v58: mid-checkout payment switches ("TRANSFER" / "LATER" / "PAY").
  if (session.state === "await_payment" || session.state === "payment") {
    if (lower === "transfer" && bankTransferIsReady(env.bank)) {
      await placeOrderFromSession(db, env, session, "transfer");
      return "ordered";
    }
    if (["later", "pay later", "pay on delivery", "pay at pickup"].includes(lower)) {
      await placeOrderFromSession(db, env, session, "handover");
      return "ordered";
    }
    if (lower === "pay" && env.paystack.enabled) {
      await startBotPayment(db, env, session);
      return finish("pay-link-resent");
    }
  }
  if (session.state === "qty" && /^\d{1,2}$/.test(lower)) {
    const qty = Math.max(1, Math.min(99, Number(lower)));
    const itemId = session.ctx.itemId ?? -1;
    if (findItem(env.menu, itemId)) {
      const line: OrderLineInput = { itemId, quantity: qty, optionIds: session.ctx.chosen ?? [] };
      const key = cartLineKey(line);
      const existing = session.cart.find((l) => cartLineKey(l) === key);
      if (existing) existing.quantity = Math.min(99, existing.quantity + qty);
      else session.cart.push(line);
      session.ctx = { phone: session.ctx.phone, name: session.ctx.name };
      await sendCart(db, env, session, `Added ${qty}× ${findItem(env.menu, itemId)?.name ?? "item"} ✅`);
      return finish("added");
    }
  }
  // Typed zone pick: ordinal against the last zone list, or the area name.
  if (session.state === "zone") {
    const zones = env.ordering.zones.filter((z) => z.active);
    let zoneId: number | null | undefined;
    if (/^\d{1,2}$/.test(lower) && session.ctx.shownIds?.length) {
      const n = Number(lower);
      if (n >= 1 && n <= session.ctx.shownIds.length) zoneId = session.ctx.shownIds[n - 1];
      else if (n === session.ctx.shownIds.length + 1) zoneId = null; // "Other areas" row
    } else if (lower === "other areas" || lower === "other") {
      zoneId = null;
    } else {
      const byName = zones.find((z) => z.name.toLowerCase() === lower);
      if (byName) zoneId = byName.id;
    }
    if (zoneId !== undefined) {
      session.ctx.zoneId = zoneId;
      const quote = deliveryQuoteForSession(env, session);
      if (quote) {
        await sendAskAddress(db, env, session);
        return finish("ask-address");
      }
      await sendZones(db, env, session);
      return finish("stale-zone");
    }
  }
  // Ordinal / name matching against the last list we showed.
  if (
    (session.state === "menu" || session.state === "items") &&
    session.ctx.shownIds?.length
  ) {
    const ids = session.ctx.shownIds;
    let picked: number | null = null;
    if (/^\d{1,2}$/.test(lower)) {
      const n = Number(lower);
      if (n >= 1 && n <= ids.length) picked = ids[n - 1];
    }
    if (session.state === "menu") {
      const match = env.menu.find((c) => c.id === picked || c.name.toLowerCase() === lower);
      if (match) {
        await sendItems(db, env, session, match.id, 0);
        return finish("items");
      }
    } else if (session.state === "items") {
      const cat = findCategory(env.menu, session.ctx.catId ?? -1);
      const match = cat?.items.find((it) => it.id === picked || it.name.toLowerCase() === lower);
      if (match) {
        session.ctx = { ...session.ctx, itemId: match.id, groupIdx: 0, chosen: [] };
        if (match.modifierGroups.length === 0) await sendQty(db, env, session);
        else await sendModifierGroup(db, env, session);
        return finish("item");
      }
    }
  }
  // ── Never a dead end ──
  await sendHelp(db, env, igSid);
  return finish("unknown");
}

async function sendAskName(db: Db, env: BotEnv, session: Session): Promise<void> {
  session.state = "checkout_name";
  await reply(db, env.ig, session.igSid, {
    text: `Almost done! What name should the kitchen call out for this order?`,
  });
}

async function sendAskPhone(db: Db, env: BotEnv, session: Session): Promise<void> {
  session.state = "checkout_phone";
  await reply(db, env.ig, session.igSid, {
    text:
      `Thanks ${session.ctx.name}! What phone number should we reach you on for this order?\n` +
      `(e.g. 0803 123 4567 — the rider may call when they arrive)`,
  });
}

// ---------------------------------------------------------------------------
// Staff-side status notifications (called from orders.advance / orders.cancel)
// ---------------------------------------------------------------------------

export async function notifyInstagramOrderStatus(
  db: Db,
  args: {
    orderId: number;
    event: "preparing" | "ready" | "delivering" | "delivered" | "cancelled";
    reason?: string;
  },
): Promise<void> {
  try {
    const [order] = await db
      .select({
        orderNo: orders.orderNo,
        source: orders.source,
        customerInstagramSid: orders.customerInstagramSid,
        fulfillment: orders.fulfillment,
        etaMinutes: orders.etaMinutes,
      })
      .from(orders)
      .where(eq(orders.id, args.orderId))
      .limit(1);
    if (!order || order.source !== "instagram" || !order.customerInstagramSid) return;
    const igSid = order.customerInstagramSid;

    // Opt-out honored on outbound too — STOP means silence.
    const [optout] = await db
      .select()
      .from(instagramOptouts)
      .where(eq(instagramOptouts.igSid, igSid))
      .limit(1);
    if (optout) return;

    const rows = await db.select({ key: settings.key, value: settings.value }).from(settings);
    const ig = toInstagramSettings(rows);
    const ordering = toOrderingSettings(rows);
    const eta = order.etaMinutes ?? null;
    const etaSuffix =
      eta === null
        ? ""
        : args.event === "delivering"
          ? ` ETA: *${formatEtaRange(riderLegMinutes(eta, ordering.prepNoticeMinutes))}* ⏱️`
          : args.event === "ready" && order.fulfillment === "delivery"
            ? ` ETA: *${formatEtaRange(eta)}* ⏱️`
            : "";
    const body =
      args.event === "preparing"
        ? `👨‍🍳 Good news — the kitchen just started on order *${order.orderNo}*!`
        : args.event === "ready"
          ? order.fulfillment === "delivery"
            ? `✅ Order *${order.orderNo}* is READY — we're handing it to a rider shortly.${etaSuffix}`
            : `✅ Order *${order.orderNo}* is READY for pickup — come on over!`
          : args.event === "delivering"
            ? `🛵 Order *${order.orderNo}* is on the way — our rider is heading to you.${etaSuffix}`
            : args.event === "delivered"
              ? `📦 Order *${order.orderNo}* has been delivered. Enjoy!`
              : `❌ Order *${order.orderNo}* was cancelled${args.reason ? ` (${args.reason})` : ""}. Sorry — call us if this looks wrong.`;
    await db.insert(instagramMessages).values({
      igSid,
      direction: "out",
      kind: "notification",
      body,
    });
    if (!instagramIsLive(ig)) return;
    try {
      await sendMessage(ig.accessToken, ig.pageId, igSid, { text: body });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await db
        .insert(instagramMessages)
        .values({ igSid, direction: "out", kind: "error", body: `SEND FAILED: ${message}`.slice(0, 4000) })
        .catch(() => {});
      log.error("instagram status notify failed", { orderNo: order.orderNo, err: String(err) });
    }
  } catch (err) {
    // Notifications are best-effort: never let them break the kitchen board.
    log.error("instagram notify wrapper failed", { orderId: args.orderId, err: String(err) });
  }
}

/**
 * One-off outbound text for payment updates (v58) — logged like any reply,
 * opt-out honored, live send when credentials exist. Best-effort: never throws.
 */
export async function sendInstagramText(db: Db, igSidRaw: string, body: string): Promise<void> {
  try {
    const igSid = normalizeIgSid(igSidRaw);
    if (!igSid) return;
    const [optout] = await db
      .select()
      .from(instagramOptouts)
      .where(eq(instagramOptouts.igSid, igSid))
      .limit(1);
    if (optout) return;
    const rows = await db.select({ key: settings.key, value: settings.value }).from(settings);
    await reply(db, toInstagramSettings(rows), igSid, { text: body });
  } catch (err) {
    log.error("instagram text notify failed", { err: String(err) });
  }
}

/** Latest Instagram conversations for the Settings log viewer. */
export async function recentMessages(db: Db, limit: number) {
  return db
    .select()
    .from(instagramMessages)
    .orderBy(desc(instagramMessages.id))
    .limit(limit);
}

export async function pendingHelpRequests(db: Db) {
  return db
    .select({
      id: instagramSessions.id,
      igSid: instagramSessions.igSid,
      phone: instagramSessions.phone,
      updatedAt: instagramSessions.updatedAt,
    })
    .from(instagramSessions)
    .where(sql`${instagramSessions.needsStaff}`)
    .orderBy(desc(instagramSessions.updatedAt))
    .limit(20);
}

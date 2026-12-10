/**
 * WhatsApp ordering bot — the state machine behind the Phase 5 chat ordering
 * channel. Inbound messages arrive from api/routes/whatsappWebhook.ts (Meta
 * Cloud API webhook in live mode, simulated payloads in dev); every reply is
 * recorded in whatsapp_messages and — when live credentials are stored —
 * actually sent through the Cloud API.
 *
 * Design rules (plan §Phase 5):
 *  - one active session per phone (whatsapp_sessions, 30-min sliding expiry);
 *    abandoned carts expire cleanly and the next message starts fresh;
 *  - ordering runs through placeChannelOrder — the SAME pricing/idempotency
 *    core as the web shop, so a WhatsApp cart costs exactly what the web app
 *    would charge and webhook retries can never double-fire the kitchen;
 *  - STOP / START opt-out honored before anything else;
 *  - unknown input never dead-ends: it always lands on help + menu hint;
 *  - "talk to staff" sets needs_staff, which surfaces in the staff
 *    notification feed + the WhatsApp log in Settings.
 */
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  orders,
  settings,
  whatsappMessages,
  whatsappOptouts,
  whatsappSessions,
} from "@db/schema";
import {
  bankTransferIsReady,
  paystackIsLive,
  resolveDeliveryFee,
  toBankTransferSettings,
  toBusinessSettings,
  toOrderingSettings,
  toPaystackSettings,
  toWhatsappSettings,
  whatsappIsLive,
  type BankTransferSettings,
  type OrderingSettings,
  type PaystackSettings,
  type WhatsAppSettings,
} from "@contracts/settings";
import { formatNaira } from "@contracts/money";
import { formatEtaRange, riderLegMinutes } from "@contracts/orders";
import { downloadMedia, sendMessage, type OutboundMessage } from "./whatsapp";
import { loadPublicMenu, type PublicMenuCategory, type PublicMenuItem } from "./publicMenu";
import { placeChannelOrder, isDuplicateKey } from "./placeOrder";
import {
  attachReceiptToTransferOrder,
  createChannelPaymentIntent,
} from "./payments";
import { initializeTransaction } from "./paystack";
import { priceOrderLines, type OrderLineInput } from "../pricing";
import { log } from "./logger";
import type { getDb } from "../queries/connection";

type Db = ReturnType<typeof getDb>;

const SESSION_TTL_MS = 30 * 60_000;
const ITEMS_PER_PAGE = 9; // 10-row list limit, minus the "More items ▶" row

/** Canonical digits-only phone (same rule as webshop.normalizePhone). */
export function normalizeWaPhone(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("0")) return `234${digits.slice(1)}`;
  return digits;
}

interface SessionContext {
  catId?: number;
  page?: number;
  itemId?: number;
  groupIdx?: number;
  chosen?: number[];
  profileName?: string;
  name?: string;
  /** Ids in the order they were last listed — enables "reply with 3". */
  shownIds?: number[];
  lastOrderNo?: string;
  /** Phase 6 checkout: pickup or our own rider delivery. */
  fulfillment?: "pickup" | "delivery";
  address?: string;
  zoneId?: number | null;
  /** v58: reference of the open "pay now" intent (state await_payment). */
  paymentRef?: string;
}

interface Session {
  id: number;
  phone: string;
  state: string;
  cart: OrderLineInput[];
  ctx: SessionContext;
  needsStaff: boolean;
}

interface BotEnv {
  wa: WhatsAppSettings;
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

async function reply(
  db: Db,
  wa: WhatsAppSettings,
  phone: string,
  msg: OutboundMessage,
): Promise<void> {
  const kind = msg.type === "text" ? "text" : msg.type;
  await db.insert(whatsappMessages).values({
    phone,
    direction: "out",
    kind,
    body: msg.body.slice(0, 4000),
  });
  if (!whatsappIsLive(wa)) return; // dev mode: the log IS the outbox
  try {
    await sendMessage(wa.accessToken, wa.phoneNumberId, phone, msg);
  } catch (err) {
    // Persist the failure into the conversation log — deployment logs are
    // hard to reach, and Settings → WhatsApp shows this row to the manager.
    const message = err instanceof Error ? err.message : String(err);
    await db
      .insert(whatsappMessages)
      .values({ phone, direction: "out", kind: "error", body: `SEND FAILED: ${message}`.slice(0, 4000) })
      .catch(() => {});
    log.error("whatsapp send failed", { phone: phone.slice(-4), err: String(err) });
  }
}

// ---------------------------------------------------------------------------
// Session persistence
// ---------------------------------------------------------------------------

async function loadSession(
  db: Db,
  phone: string,
): Promise<{ session: Session | null; expired: boolean }> {
  const [row] = await db
    .select()
    .from(whatsappSessions)
    .where(eq(whatsappSessions.phone, phone))
    .limit(1);
  if (!row) return { session: null, expired: false };
  if (row.expiresAt.getTime() < Date.now()) {
    await db.delete(whatsappSessions).where(eq(whatsappSessions.id, row.id));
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
  phone: string,
  state: string,
  cart: OrderLineInput[],
  ctx: SessionContext,
  needsStaff: boolean,
): Promise<void> {
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  const cartJson = JSON.stringify(cart);
  const contextJson = JSON.stringify(ctx);
  await db
    .insert(whatsappSessions)
    .values({ phone, state, cartJson, contextJson, needsStaff, expiresAt })
    .onDuplicateKeyUpdate({
      set: { state, cartJson, contextJson, needsStaff, expiresAt },
    });
}

async function deleteSession(db: Db, phone: string): Promise<void> {
  await db.delete(whatsappSessions).where(eq(whatsappSessions.phone, phone));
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

async function sendCategories(db: Db, env: BotEnv, session: Session): Promise<void> {
  if (env.menu.length === 0) {
    await reply(db, env.wa, session.phone, {
      type: "text",
      body: `Our menu isn't available right now — please call ${env.businessPhone || "us"} to order. 🙏`,
    });
    return;
  }
  session.state = "menu";
  session.ctx = { ...session.ctx, shownIds: env.menu.map((c) => c.id) };
  await reply(db, env.wa, session.phone, {
    type: "list",
    body:
      `What are you craving? 🍽️ Pick a category below — or type STATUS <order no> to track an order, ` +
      `CART to review your order, STAFF to talk to a person.`,
    buttonLabel: "View menu",
    sectionTitle: "Menu categories",
    rows: env.menu.slice(0, 10).map((c) => ({ id: `cat_${c.id}`, title: c.name })),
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
  const rows = slice.map((it) => ({
    id: `item_${it.id}`,
    title: it.name,
    description: formatNaira(it.priceKobo),
  }));
  if (hasMore) {
    rows.push({
      id: `page_${catId}_${page + 1}`,
      title: "More items ▶",
      description: `${cat.items.length - offset - slice.length} more in ${cat.name}`,
    });
  }
  await reply(db, env.wa, session.phone, {
    type: "list",
    body: `*${cat.name}* — tap an item to add it (type MENU anytime to jump back to categories):`,
    buttonLabel: "Choose item",
    sectionTitle: cat.name,
    rows,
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
    id: `mod_${o.id}`,
    title: `${chosen.has(o.id) ? "✓ " : ""}${o.name}`,
    description:
      o.priceDeltaKobo > 0 ? `+ ${formatNaira(o.priceDeltaKobo)}` : "No extra charge",
  }));
  if (multi) {
    rows.push({
      id: "moddone",
      title: "Done ✓",
      description: group.required ? "Required — pick at least one" : "Continue",
    });
  }
  session.state = "item";
  await reply(db, env.wa, session.phone, {
    type: "list",
    body:
      `*${item.name}* — ${group.name}` +
      (multi ? " (pick any, then Done ✓)" : " (pick one)") +
      ":",
    buttonLabel: "Choose",
    sectionTitle: group.name,
    rows,
  });
}

async function sendQty(db: Db, env: BotEnv, session: Session): Promise<void> {
  const item = findItem(env.menu, session.ctx.itemId ?? -1);
  if (!item) {
    await sendCategories(db, env, session);
    return;
  }
  session.state = "qty";
  await reply(db, env.wa, session.phone, {
    type: "list",
    body: `How many × *${item.name}*?`,
    buttonLabel: "Quantity",
    sectionTitle: item.name,
    rows: [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => ({
      id: `qty_${n}`,
      title: `${n}`,
    })),
  });
}

async function sendCart(db: Db, env: BotEnv, session: Session, note?: string): Promise<void> {
  if (session.cart.length === 0) {
    session.state = "menu";
    await reply(db, env.wa, session.phone, {
      type: "text",
      body: `Your cart is empty 🛒 — type MENU to start browsing.`,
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
    await reply(db, env.wa, session.phone, {
      type: "text",
      body:
        `Something in your cart just became unavailable, so I cleared it to be safe 🙏 ` +
        `Type MENU to start again — sorry about that!`,
    });
    return;
  }
  session.state = "cart";
  const lines = priced.pricedLines.map(
    (l) =>
      `• ${l.quantity}× ${l.itemName}${l.modifiers.length > 0 ? ` (${l.modifiers.map((m) => m.option).join(", ")})` : ""} — ${formatNaira(l.lineTotalKobo)}`,
  );
  await reply(db, env.wa, session.phone, {
    type: "buttons",
    body:
      (note ? `${note}\n\n` : "") +
      `🛒 *Your order:*\n${lines.join("\n")}\n\n*Items: ${formatNaira(priced.subtotalKobo)}*` +
      `\n(${env.ordering.deliveryEnabled ? "pickup or delivery — fees shown at checkout" : `pay at pickup — ready in about ${env.prepNoticeMinutes} min`})`,
    buttons: [
      { id: "addmore", title: "＋ Add more" },
      { id: "checkout", title: "Checkout ✅" },
      { id: "clearcart", title: "Clear cart" },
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
    await reply(db, env.wa, session.phone, {
      type: "text",
      body: `Both pickup and delivery are off right now — please call ${env.businessPhone || "us"} 🙏`,
    });
    return;
  }
  session.state = "fulfillment";
  await reply(db, env.wa, session.phone, {
    type: "buttons",
    body: `How should we get the food to you?`,
    buttons: [
      { id: "ful_pickup", title: "🏃 Pickup" },
      { id: "ful_delivery", title: "🛵 Delivery" },
    ],
  });
}

async function sendZones(db: Db, env: BotEnv, session: Session): Promise<void> {
  session.state = "zone";
  session.ctx.fulfillment = "delivery";
  const zones = env.ordering.zones.filter((z) => z.active).slice(0, 9);
  const rows = zones.map((z) => ({
    id: `zone_${z.id}`,
    title: z.name.slice(0, 24),
    description: `${formatNaira(z.feeKobo)} delivery`,
  }));
  rows.push({
    id: "zone_other",
    title: "Other areas",
    description: `${formatNaira(env.ordering.deliveryFeeKobo)} delivery`,
  });
  await reply(db, env.wa, session.phone, {
    type: "list",
    body: `Where are we delivering? Pick your area — the fee is added once.`,
    buttonLabel: "Choose area",
    sectionTitle: "Delivery areas",
    rows,
  });
}

async function sendAskAddress(db: Db, env: BotEnv, session: Session): Promise<void> {
  session.state = "checkout_address";
  const quote = deliveryQuoteForSession(env, session);
  await reply(db, env.wa, session.phone, {
    type: "text",
    body:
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
  await reply(db, env.wa, session.phone, {
    type: "buttons",
    body:
      `Please confirm 🙏\n\n${lines.join("\n")}\n\n` +
      `*Items: ${formatNaira(priced.subtotalKobo)}*\n` +
      (quote
        ? `*Delivery (${quote.zoneName}): ${formatNaira(feeKobo)}*\n` +
          `*Total: ${formatNaira(totalKobo)}*\n` +
          `Name: ${session.ctx.name}\nDeliver to: ${session.ctx.address}\n` +
          `Estimated delivery time: *${formatEtaRange(etaMinutes)}* ⏱️`
        : `*Total: ${formatNaira(totalKobo)}*\n` +
          `Name: ${session.ctx.name}\nPickup at ${env.businessName}\n` +
          `Ready in about ${formatEtaRange(etaMinutes)} ⏱️`),
    buttons: [
      { id: "confirm", title: "✅ Place order" },
      { id: "cancel", title: "✖ Cancel" },
    ],
  });
}

/**
 * v58 checkout payment choice — after the customer confirms the order they
 * pick HOW to pay: Paystack "pay now" (order is created when the money
 * settles), bank transfer (order placed now, receipt photo confirms it), or
 * pay on handover (the classic flow). When neither online nor transfer is
 * configured the bot skips this step entirely and places the order.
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
  const rows: { id: string; title: string; description: string }[] = [];
  if (env.paystack.enabled) {
    rows.push({
      id: "pay_now",
      title: "💳 Pay now online",
      description: "Card, bank or USSD — confirmed instantly",
    });
  }
  if (bankTransferIsReady(env.bank)) {
    rows.push({
      id: "pay_transfer",
      title: "🏦 Bank transfer",
      description: "Send your receipt here to confirm",
    });
  }
  rows.push({
    id: "pay_later",
    title: session.ctx.fulfillment === "delivery" ? "🤝 Pay on delivery" : "🤝 Pay at pickup",
    description: "Cash, card or transfer on handover",
  });
  rows.push({ id: "cancel", title: "✖ Cancel order", description: "Back to your cart" });
  await reply(db, env.wa, session.phone, {
    type: "list",
    body:
      `*Total: ${formatNaira(totalKobo)}* — how would you like to pay? 💳\n` +
      `Paying now confirms your order instantly; transfer needs a quick receipt check.`,
    buttonLabel: "Choose payment",
    sectionTitle: "Payment",
    rows,
  });
}

/** v58 "💳 Pay now": freeze the cart into a payment intent, send the link. */
async function startBotPayment(db: Db, env: BotEnv, session: Session): Promise<void> {
  if (session.cart.length === 0 || !session.ctx.name) {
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
      channel: "whatsapp",
      phone: session.phone,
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
      idempotencyKey: `wapay-${session.phone}-${session.id}`,
      origin: env.origin,
      paystackSecretKey: live ? env.paystack.secretKey : null,
      initialize: initializeTransaction,
    });
    session.state = "await_payment";
    session.ctx.paymentRef = intent.reference;
    const payUrl =
      intent.authorizationUrl ?? `${env.origin}/order/pay/confirm?ref=${intent.reference}`;
    await reply(db, env.wa, session.phone, {
      type: "text",
      body:
        `💳 Pay *${formatNaira(intent.amountKobo)}* securely here:\n${payUrl}\n\n` +
        `Once it goes through your order is confirmed AUTOMATICALLY — no receipt needed. ` +
        `The link expires in 30 minutes.\n\n` +
        `Changed your mind? Type *TRANSFER* for bank transfer or *LATER* to pay on ` +
        `${fulfillment === "delivery" ? "delivery" : "pickup"}.`,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Something went wrong";
    await reply(db, env.wa, session.phone, {
      type: "text",
      body: `I couldn't start online payment: ${message}\n\nType *TRANSFER* for bank transfer or *LATER* to pay on ${fulfillment === "delivery" ? "delivery" : "pickup"}.`,
    });
  }
}

/**
 * v58 receipt intake — a photo sent into the chat is tied to the customer's
 * latest unpaid bank-transfer order and surfaced on the staff order card
 * ("View receipt" → confirm marks paid). Runs even when ordering is closed:
 * a receipt for an open order must never bounce off the channel gate.
 */
async function handleReceiptImage(
  db: Db,
  env: BotEnv,
  phone: string,
  image: { mediaId?: string; mimeType?: string; dataBase64?: string },
): Promise<string> {
  let mime = image.mimeType ?? "image/jpeg";
  let dataBase64: string;
  let bytes: number;
  if (image.dataBase64) {
    // Dev-mode simulated payloads carry the image inline.
    dataBase64 = image.dataBase64;
    bytes = Math.floor((dataBase64.length * 3) / 4);
  } else if (image.mediaId && whatsappIsLive(env.wa)) {
    try {
      const media = await downloadMedia(env.wa.accessToken, image.mediaId);
      mime = media.mime;
      dataBase64 = media.data.toString("base64");
      bytes = media.data.byteLength;
    } catch (err) {
      log.error("whatsapp media download failed", { err: String(err) });
      await reply(db, env.wa, phone, {
        type: "text",
        body: `I couldn't download that photo 😕 — please send it again (a clear shot of the transfer receipt).`,
      });
      return "media-failed";
    }
  } else {
    return "image-ignored";
  }
  if (!mime.startsWith("image/")) {
    await reply(db, env.wa, phone, {
      type: "text",
      body: `That doesn't look like a photo — please snap the receipt/debit alert and send it as an image 📸`,
    });
    return "receipt-not-image";
  }
  const attached = await attachReceiptToTransferOrder(db, {
    channel: "whatsapp",
    senderPhone: phone,
    mime,
    dataBase64,
    bytes,
  });
  if (!attached) {
    await reply(db, env.wa, phone, {
      type: "text",
      body:
        `Thanks for the photo! I couldn't match it to an unpaid transfer order on this number 🤔\n` +
        `If you're paying for an order, type STATUS <order no> to check it, or STAFF to talk to the team.`,
    });
    return "receipt-unmatched";
  }
  await reply(db, env.wa, phone, {
    type: "text",
    body:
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
  if (session.cart.length === 0 || !session.ctx.name) {
    await sendCategories(db, env, session);
    return;
  }
  try {
    const fulfillment = session.ctx.fulfillment ?? "pickup";
    const quote = deliveryQuoteForSession(env, session);
    if (fulfillment === "delivery") {
      if (!quote || !session.ctx.address) {
        await reply(db, env.wa, session.phone, {
          type: "text",
          body: `That delivery area isn't available anymore — please pick again.`,
        });
        await sendZones(db, env, session);
        return;
      }
    }
    const placed = await placeChannelOrder(db, {
      source: "whatsapp",
      phone: session.phone,
      customerName: session.ctx.name,
      lines: session.cart,
      idempotencyKey: `wa-${session.phone}-${session.id}`,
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
    // Bank transfer (v58): the order is on the board UNPAID — the customer
    // sends the receipt photo into this chat and staff confirm it on the
    // order card, which marks the order paid and notifies the customer.
    const paymentLine =
      paymentMethod === "transfer"
        ? `*To pay, transfer ${formatNaira(placed.totalKobo)} to:*\n\n` +
          `🏦 Bank: *${env.bank.bankName}*\n` +
          `Account: *${env.bank.accountNumber}*\n` +
          `Name: *${env.bank.accountName}*\n\n` +
          `Then snap the receipt or debit alert and *send it HERE as a photo* 📸 — ` +
          `we'll confirm it and fire the kitchen immediately.\n`
        : `Total: ${formatNaira(placed.totalKobo)} — pay ${fulfillment === "delivery" ? "the rider on arrival" : "at pickup"}.\n`;
    await reply(db, env.wa, session.phone, {
      type: "text",
      body:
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
    await deleteSession(db, session.phone);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Something went wrong";
    await reply(db, env.wa, session.phone, {
      type: "text",
      body: `I couldn't place that order: ${message}\n\nType CART to review your order or MENU to start over.`,
    });
  }
}

async function sendStatus(
  db: Db,
  env: BotEnv,
  phone: string,
  orderNoRaw: string,
): Promise<void> {
  const orderNo = orderNoRaw.trim().toUpperCase();
  const [order] = await db
    .select({
      orderNo: orders.orderNo,
      status: orders.status,
      totalKobo: orders.totalKobo,
      customerPhone: orders.customerPhone,
      fulfillment: orders.fulfillment,
      deliveryAddress: orders.deliveryAddress,
      deliveryZone: orders.deliveryZone,
      deliveryFeeKobo: orders.deliveryFeeKobo,
      paymentMethod: orders.paymentMethod,
      saleId: orders.saleId,
    })
    .from(orders)
    .where(and(eq(orders.orderNo, orderNo), inArray(orders.source, ["web", "whatsapp"])))
    .limit(1);
  // Same anti-oracle rule as webshop.trackOrder: wrong phone = "not found".
  if (!order || !order.customerPhone || !order.customerPhone.endsWith(phone.slice(-10))) {
    await reply(db, env.wa, phone, {
      type: "text",
      body: `I couldn't find order "${orderNo}" on this number 🤔 — check the number and try again (e.g. STATUS ORD-000123).`,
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
  await reply(db, env.wa, phone, {
    type: "text",
    body: `Order *${order.orderNo}* is ${statusText[order.status] ?? order.status}${deliveryNote}${paymentNote}`,
  });
}

async function sendHelp(db: Db, env: BotEnv, phone: string): Promise<void> {
  await reply(db, env.wa, phone, {
    type: "text",
    body:
      `Here's what I can do 🤖\n\n` +
      `• *MENU* — browse and place an order\n` +
      `• *CART* — review what you've picked\n` +
      `• *STATUS ORD-000123* — track an order\n` +
      `• *STAFF* — talk to a person\n` +
      `• *STOP* — no more messages from us\n\n` +
      `You can also order on the web: ${env.origin}/order`,
  });
}

// ---------------------------------------------------------------------------
// Inbound entry point
// ---------------------------------------------------------------------------

export interface InboundArgs {
  phone: string;
  waMessageId?: string;
  text?: string;
  replyId?: string;
  replyTitle?: string;
  profileName?: string;
  /** v58: inbound photo (bank-transfer receipt). Live payloads carry the
   *  Meta media id (downloaded with the access token); dev payloads may
   *  carry the image inline as dataBase64. */
  image?: { mediaId?: string; mimeType?: string; dataBase64?: string };
  origin: string;
}

export async function handleInbound(db: Db, args: InboundArgs): Promise<string> {
  const phone = normalizeWaPhone(args.phone);
  if (phone.length < 7 || phone.length > 15) return "bad-phone";

  // Inbound dedupe: Meta retries webhook deliveries, so the wamid unique
  // index is the idempotency latch — a retried message is logged once and
  // processed once. (Dev payloads without a wamid skip this.)
  if (args.waMessageId) {
    try {
      await db.insert(whatsappMessages).values({
        phone,
        direction: "in",
        kind: args.image ? "image" : "text",
        waMessageId: args.waMessageId,
        body: (args.image ? "[Receipt image]" : (args.text ?? (args.replyTitle ? `[tap] ${args.replyTitle}` : args.replyId ?? ""))).slice(0, 4000),
      });
    } catch (err) {
      if (isDuplicateKey(err)) return "duplicate";
      throw err;
    }
  } else {
    await db.insert(whatsappMessages).values({
      phone,
      direction: "in",
      kind: args.image ? "image" : "text",
      body: (args.image ? "[Receipt image]" : (args.text ?? args.replyId ?? "")).slice(0, 4000),
    });
  }

  const rows = await db.select({ key: settings.key, value: settings.value }).from(settings);
  const wa = toWhatsappSettings(rows);
  const ordering = toOrderingSettings(rows);
  const business = toBusinessSettings(rows);
  const env: BotEnv = {
    wa,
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
    .from(whatsappOptouts)
    .where(eq(whatsappOptouts.phone, phone))
    .limit(1);
  if (optout) {
    if (lower === "start" || lower === "unstop") {
      await db.delete(whatsappOptouts).where(eq(whatsappOptouts.phone, phone));
      await reply(db, wa, phone, {
        type: "text",
        body: `Welcome back! ✅ You'll hear from us again. Type MENU to start an order.`,
      });
      return "optin";
    }
    return "opted-out";
  }
  if (lower === "stop" || lower === "unsubscribe") {
    await db
      .insert(whatsappOptouts)
      .values({ phone })
      .onDuplicateKeyUpdate({ set: { phone } });
    await deleteSession(db, phone);
    await reply(db, wa, phone, {
      type: "text",
      body: `Done — no more messages from us 👋 (Send START anytime to opt back in.)`,
    });
    return "optout";
  }

  // ── Receipt photos (v58) — handled BEFORE the channel gate: a transfer
  // receipt for an open order must land even when ordering is closed. ──
  if (args.image) {
    return handleReceiptImage(db, env, phone, args.image);
  }

  // ── Channel gate ──
  if (!ordering.enabled || !ordering.whatsappEnabled) {
    await reply(db, wa, phone, {
      type: "text",
      body: `Thanks for messaging ${business.businessName}! Online ordering is closed right now — please call ${business.businessPhone || "us"} and we'll sort you out. 🙏`,
    });
    return "closed";
  }

  env.menu = await loadPublicMenu(db);

  // ── Session (30-min sliding expiry; expired carts start fresh) ──
  const loaded = await loadSession(db, phone);
  let session: Session = loaded.session ?? {
    id: 0,
    phone,
    state: "start",
    cart: [],
    ctx: { profileName: args.profileName },
    needsStaff: false,
  };
  if (args.profileName) session.ctx.profileName = args.profileName;
  // session.id is 0 for a brand-new row — persist + reload so the checkout
  // idempotency key (wa-{phone}-{session.id}) is stable for this cart.
  if (session.id === 0) {
    await saveSession(db, phone, session.state, session.cart, session.ctx, session.needsStaff);
    const fresh = await loadSession(db, phone);
    if (fresh.session) session = fresh.session;
  }

  if (loaded.expired) {
    await reply(db, wa, phone, {
      type: "text",
      body: `Your previous cart timed out after 30 minutes, so we're starting fresh 🔄`,
    });
  }

  const finish = async (outcome: string): Promise<string> => {
    await saveSession(db, phone, session.state, session.cart, session.ctx, session.needsStaff);
    return outcome;
  };

  // ── Interactive replies (button/list taps) ──
  if (replyId) {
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
        await reply(db, wa, phone, {
          type: "text",
          body: `That item isn't available right now 🙏 — type MENU to see what's cooking.`,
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
        await reply(db, wa, phone, {
          type: "text",
          body: `“${group.name}” needs at least one choice 🙏 — tap one above.`,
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
      session.ctx = { profileName: session.ctx.profileName };
      await sendCart(db, env, session, `Added ${qty}× ${findItem(env.menu, itemId)?.name ?? "item"} ✅`);
      return finish("added");
    }
    if (replyId === "addmore") {
      await sendCategories(db, env, session);
      return finish("more");
    }
    if (replyId === "clearcart") {
      session.cart = [];
      session.state = "menu";
      await reply(db, wa, phone, { type: "text", body: `Cart cleared 🧹 — type MENU to start again.` });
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
    if (replyId === "name_default") {
      session.ctx.name = session.ctx.profileName ?? "WhatsApp customer";
      await sendFulfillment(db, env, session);
      return finish("fulfillment");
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
        await reply(db, wa, phone, {
          type: "text",
          body: `That delivery area isn't available anymore — please pick again.`,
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
    await sendHelp(db, env, phone);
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
    await sendHelp(db, env, phone);
    return finish("help");
  }
  if (["human", "staff", "agent", "person", "talk to staff", "call me"].includes(lower)) {
    session.needsStaff = true;
    await reply(db, wa, phone, {
      type: "text",
      body:
        `No problem — I've flagged your chat for the team 🙋 ` +
        `Someone will reach out shortly.${env.businessPhone ? ` In a hurry? Call ${env.businessPhone}.` : ""}`,
    });
    return finish("needs-staff");
  }
  const statusMatch = lower.match(/^status\s+(\S+)$/) ?? lower.match(/^(ord-\d{1,10})$/);
  if (statusMatch) {
    await sendStatus(db, env, phone, statusMatch[1]);
    return finish("status");
  }
  if (["hi", "hello", "hey", "start", "good morning", "good afternoon", "good evening"].includes(lower)) {
    await reply(db, wa, phone, { type: "text", body: wa.welcomeText });
    await sendCategories(db, env, session);
    return finish("welcome");
  }

  // ── State-dependent text ──
  if (session.state === "checkout_name") {
    if (text.length < 2 || text.length > 120) {
      await reply(db, wa, phone, {
        type: "text",
        body: `That name doesn't look right — reply with the name for the order (2–120 characters).`,
      });
      return finish("bad-name");
    }
    session.ctx.name = text;
    await sendFulfillment(db, env, session);
    return finish("fulfillment");
  }
  if (session.state === "checkout_address") {
    if (text.length < 5 || text.length > 500) {
      await reply(db, wa, phone, {
        type: "text",
        body: `Please reply with the full delivery address — street, house number and a landmark (5–500 characters).`,
      });
      return finish("bad-address");
    }
    session.ctx.address = text;
    await sendConfirm(db, env, session);
    return finish("confirm");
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
      session.ctx = { profileName: session.ctx.profileName };
      await sendCart(db, env, session, `Added ${qty}× ${findItem(env.menu, itemId)?.name ?? "item"} ✅`);
      return finish("added");
    }
  }
  // v58: mid-checkout payment switches — the customer changed their mind at
  // the Paystack link ("TRANSFER" / "LATER") or wants the link again ("PAY").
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
  // Ordinal / name matching against the last list we showed.
  if ((session.state === "menu" || session.state === "items") && session.ctx.shownIds?.length) {
    const ids = session.ctx.shownIds;
    let picked: number | null = null;
    if (/^\d{1,2}$/.test(lower)) {
      const n = Number(lower);
      if (n >= 1 && n <= ids.length) picked = ids[n - 1];
    }
    if (session.state === "menu") {
      const match = env.menu.find(
        (c) => c.id === picked || c.name.toLowerCase() === lower,
      );
      if (match) {
        await sendItems(db, env, session, match.id, 0);
        return finish("items");
      }
    } else {
      const cat = findCategory(env.menu, session.ctx.catId ?? -1);
      const match = cat?.items.find(
        (it) => it.id === picked || it.name.toLowerCase() === lower,
      );
      if (match) {
        session.ctx = { ...session.ctx, itemId: match.id, groupIdx: 0, chosen: [] };
        if (match.modifierGroups.length === 0) await sendQty(db, env, session);
        else await sendModifierGroup(db, env, session);
        return finish("item");
      }
    }
  }

  // ── Never a dead end ──
  await sendHelp(db, env, phone);
  return finish("unknown");
}

/** Did this phone ever have a session row? (for the "cart expired" note) */
async function sendAskName(db: Db, env: BotEnv, session: Session): Promise<void> {
  session.state = "checkout_name";
  const profileName = session.ctx.profileName;
  const msg: OutboundMessage = profileName
    ? {
        type: "buttons",
        body: `Almost done! What name should the kitchen call out for this order?\n\nTap below to use *${profileName}*, or reply with a different name.`,
        buttons: [{ id: "name_default", title: `Use ${profileName.slice(0, 12)}` }],
      }
    : {
        type: "text",
        body: `Almost done! What name should the kitchen call out for this order?`,
      };
  await reply(db, env.wa, session.phone, msg);
}

// ---------------------------------------------------------------------------
// Staff-side status notifications (called from orders.advance / orders.cancel)
// ---------------------------------------------------------------------------

export async function notifyWhatsAppOrderStatus(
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
        customerPhone: orders.customerPhone,
        fulfillment: orders.fulfillment,
        etaMinutes: orders.etaMinutes,
      })
      .from(orders)
      .where(eq(orders.id, args.orderId))
      .limit(1);
    if (!order || order.source !== "whatsapp" || !order.customerPhone) return;
    const phone = normalizeWaPhone(order.customerPhone);

    // Opt-out honored on outbound too — STOP means silence.
    const [optout] = await db
      .select()
      .from(whatsappOptouts)
      .where(eq(whatsappOptouts.phone, phone))
      .limit(1);
    if (optout) return;

    const rows = await db.select({ key: settings.key, value: settings.value }).from(settings);
    const wa = toWhatsappSettings(rows);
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
    await db.insert(whatsappMessages).values({
      phone,
      direction: "out",
      kind: "notification",
      body,
    });
    if (!whatsappIsLive(wa)) return;
    try {
      await sendMessage(wa.accessToken, wa.phoneNumberId, phone, { type: "text", body });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await db
        .insert(whatsappMessages)
        .values({ phone, direction: "out", kind: "error", body: `SEND FAILED: ${message}`.slice(0, 4000) })
        .catch(() => {});
      log.error("whatsapp status notify failed", { orderNo: order.orderNo, err: String(err) });
    }
  } catch (err) {
    // Notifications are best-effort: never let them break the kitchen board.
    log.error("whatsapp notify wrapper failed", { orderId: args.orderId, err: String(err) });
  }
}

/**
 * One-off outbound text for payment updates (v58) — logged like any reply,
 * opt-out honored, live send when credentials exist. Best-effort: never throws.
 */
export async function sendWhatsAppText(db: Db, phoneRaw: string, body: string): Promise<void> {
  try {
    const phone = normalizeWaPhone(phoneRaw);
    if (phone.length < 7) return;
    const [optout] = await db
      .select()
      .from(whatsappOptouts)
      .where(eq(whatsappOptouts.phone, phone))
      .limit(1);
    if (optout) return;
    const rows = await db.select({ key: settings.key, value: settings.value }).from(settings);
    await reply(db, toWhatsappSettings(rows), phone, { type: "text", body });
  } catch (err) {
    log.error("whatsapp text notify failed", { err: String(err) });
  }
}

/** Latest WhatsApp conversations for the Settings log viewer. */
export async function recentMessages(db: Db, limit: number) {
  return db
    .select()
    .from(whatsappMessages)
    .orderBy(desc(whatsappMessages.id))
    .limit(limit);
}

export async function pendingHelpRequests(db: Db) {
  return db
    .select({
      id: whatsappSessions.id,
      phone: whatsappSessions.phone,
      updatedAt: whatsappSessions.updatedAt,
    })
    .from(whatsappSessions)
    .where(sql`${whatsappSessions.needsStaff}`)
    .orderBy(desc(whatsappSessions.updatedAt))
    .limit(20);
}

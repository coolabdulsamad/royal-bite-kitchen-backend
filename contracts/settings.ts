/** Restaurant-wide configuration keys stored in the `settings` table. */
import type { ExpenseApprovalPolicy } from "./money";

export const SETTING_KEYS = [
  "business_name",
  "business_address",
  "business_phone",
  "receipt_footer",
  "receipt_show_address",
  "expense_approval_required",
  "expense_approval_threshold_kobo",
  // ------------------------------------------------- online ordering (v40)
  "ordering_enabled",
  "ordering_pickup_enabled",
  "ordering_delivery_enabled",
  "ordering_whatsapp_enabled",
  "ordering_instagram_enabled",
  "ordering_hours",
  "ordering_min_order_kobo",
  "ordering_delivery_fee_kobo",
  "ordering_delivery_zones",
  "ordering_prep_notice_minutes",
  // ------------------------------------------------- rider payouts (v57)
  "ordering_rider_commission_kobo",
  // ------------------------------------------------- customer accounts (v42)
  "sms_provider",
  "sms_termii_api_key",
  "sms_sender_id",
  // ------------------------------------------------- online payments (v43)
  "paystack_enabled",
  "paystack_secret_key",
  "paystack_public_key",
  // ------------------------------------------------- WhatsApp bot (v44)
  "whatsapp_phone_number_id",
  "whatsapp_access_token",
  "whatsapp_app_secret",
  "whatsapp_verify_token",
  "whatsapp_business_number",
  "whatsapp_welcome_text",
  // ------------------------------------------------- more payments (v49)
  "bank_transfer_enabled",
  "bank_transfer_bank_name",
  "bank_transfer_account_number",
  "bank_transfer_account_name",
  // ------------------------------------------------- social sign-in (v49)
  "google_client_id",
  // ------------------------------------------------- Instagram bot (v54)
  "instagram_page_id",
  "instagram_access_token",
  "instagram_app_secret",
  "instagram_verify_token",
  "instagram_username",
  "instagram_welcome_text",
] as const;

export type SettingKey = (typeof SETTING_KEYS)[number];

/** Keys only the superadmin may change (the approval workflow rules). */
export const SUPERADMIN_SETTING_KEYS: readonly SettingKey[] = [
  "expense_approval_required",
  "expense_approval_threshold_kobo",
  // Payment provider credentials — plan §Phase 4: superadmin only, masked.
  "paystack_enabled",
  "paystack_secret_key",
  "paystack_public_key",
  // WhatsApp Cloud API credentials + bot texts — superadmin only, secrets masked.
  "whatsapp_phone_number_id",
  "whatsapp_access_token",
  "whatsapp_app_secret",
  "whatsapp_verify_token",
  "whatsapp_business_number",
  "whatsapp_welcome_text",
  // Bank-transfer details shown to customers — superadmin only (v49).
  "bank_transfer_enabled",
  "bank_transfer_bank_name",
  "bank_transfer_account_number",
  "bank_transfer_account_name",
  // Google sign-in client id — public by nature, but superadmin-managed (v49).
  "google_client_id",
  // Instagram Messaging credentials — superadmin only, secrets masked (v54).
  "instagram_page_id",
  "instagram_access_token",
  "instagram_app_secret",
  "instagram_verify_token",
  "instagram_username",
  "instagram_welcome_text",
];

export interface BusinessSettings {
  businessName: string;
  businessAddress: string;
  businessPhone: string;
  receiptFooter: string;
  receiptShowAddress: boolean;
}

export const DEFAULT_SETTINGS: BusinessSettings = {
  businessName: "Royal Bite Kitchen",
  businessAddress: "",
  businessPhone: "",
  receiptFooter: "Thank you for dining with us",
  receiptShowAddress: true,
};

/** Map raw DB rows (key/value strings) onto the typed settings shape. */
export function toBusinessSettings(rows: { key: string; value: string }[]): BusinessSettings {
  const map = new Map(rows.map((r) => [r.key, r.value]));
  return {
    businessName: map.get("business_name") || DEFAULT_SETTINGS.businessName,
    businessAddress: map.get("business_address") ?? DEFAULT_SETTINGS.businessAddress,
    businessPhone: map.get("business_phone") ?? DEFAULT_SETTINGS.businessPhone,
    receiptFooter: map.get("receipt_footer") || DEFAULT_SETTINGS.receiptFooter,
    receiptShowAddress: map.get("receipt_show_address") !== "false",
  };
}

export const SETTING_LABEL: Record<SettingKey, string> = {
  business_name: "Business name",
  business_address: "Address",
  business_phone: "Phone",
  receipt_footer: "Receipt footer",
  receipt_show_address: "Show address on receipts",
  expense_approval_required: "Expense approvals",
  expense_approval_threshold_kobo: "Approval-free amount",
  ordering_enabled: "Web ordering",
  ordering_pickup_enabled: "Pickup orders",
  ordering_delivery_enabled: "Delivery orders",
  ordering_whatsapp_enabled: "WhatsApp ordering",
  ordering_instagram_enabled: "Instagram ordering",
  ordering_hours: "Ordering hours",
  ordering_min_order_kobo: "Minimum order",
  ordering_delivery_fee_kobo: "Delivery fee",
  ordering_delivery_zones: "Delivery zones",
  ordering_prep_notice_minutes: "Preparation notice",
  ordering_rider_commission_kobo: "Rider pay per delivery",
  sms_provider: "SMS provider",
  sms_termii_api_key: "Termii API key",
  sms_sender_id: "SMS sender ID",
  paystack_enabled: "Online card payments",
  paystack_secret_key: "Paystack secret key",
  paystack_public_key: "Paystack public key",
  whatsapp_phone_number_id: "WhatsApp phone number ID",
  whatsapp_access_token: "WhatsApp access token",
  whatsapp_app_secret: "WhatsApp app secret",
  whatsapp_verify_token: "WhatsApp webhook verify token",
  whatsapp_business_number: "WhatsApp business number",
  whatsapp_welcome_text: "WhatsApp welcome message",
  bank_transfer_enabled: "Bank transfer payments",
  bank_transfer_bank_name: "Bank name",
  bank_transfer_account_number: "Account number",
  bank_transfer_account_name: "Account name",
  google_client_id: "Google sign-in client ID",
  instagram_page_id: "Instagram page / account ID",
  instagram_access_token: "Instagram access token",
  instagram_app_secret: "Instagram app secret",
  instagram_verify_token: "Instagram webhook verify token",
  instagram_username: "Instagram username",
  instagram_welcome_text: "Instagram welcome message",
};

/** Online-ordering configuration (public web shop + WhatsApp channels). */
export interface OrderingSettings {
  /** Master switch — when false the public catalog/order API refuses. */
  enabled: boolean;
  pickupEnabled: boolean;
  deliveryEnabled: boolean;
  whatsappEnabled: boolean;
  instagramEnabled: boolean;
  /** Free-text service window shown to customers, e.g. "09:00 – 21:00". */
  hours: string;
  minOrderKobo: number;
  /** Fallback fee for addresses outside every zone ("Other areas"). */
  deliveryFeeKobo: number;
  /** Named delivery zones (v45) — fee by area, admin-managed. */
  zones: DeliveryZone[];
  /** How far ahead of pickup the kitchen wants orders, in minutes. */
  prepNoticeMinutes: number;
  /** What a rider earns per completed delivery, in kobo (v57). */
  riderCommissionKobo: number;
}

/** A named delivery zone — fee matched by area name at checkout (Phase 6). */
export interface DeliveryZone {
  id: number;
  name: string;
  feeKobo: number;
  /** Typical rider travel time to this zone, in minutes (v57 ETA display). */
  etaMinutes: number;
  active: boolean;
}

/** Fallback travel estimate when the address matches no zone ("Other areas"). */
export const DEFAULT_ZONE_ETA_MINUTES = 25;

/** What a rider earns per completed delivery — payout bookkeeping (v57). */
export const DEFAULT_RIDER_COMMISSION_KOBO = 50000;

export const DEFAULT_ORDERING_SETTINGS: OrderingSettings = {
  enabled: false,
  pickupEnabled: true,
  deliveryEnabled: false,
  whatsappEnabled: false,
  instagramEnabled: false,
  hours: "",
  minOrderKobo: 0,
  deliveryFeeKobo: 0,
  zones: [],
  prepNoticeMinutes: 20,
  riderCommissionKobo: DEFAULT_RIDER_COMMISSION_KOBO,
};

/** Parse + normalize the zones JSON — never trust stored shapes blindly. */
export function parseDeliveryZones(raw: string | null | undefined): DeliveryZone[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const zones: DeliveryZone[] = [];
    for (const z of parsed) {
      if (typeof z !== "object" || z === null) continue;
      const rec = z as Record<string, unknown>;
      const id = Number(rec.id);
      const name = String(rec.name ?? "").trim().slice(0, 60);
      const feeKobo = Math.max(0, Math.round(Number(rec.feeKobo) || 0));
      const etaRaw = Math.round(Number(rec.etaMinutes) || 0);
      const etaMinutes = etaRaw > 0 ? Math.min(240, etaRaw) : DEFAULT_ZONE_ETA_MINUTES;
      if (!Number.isInteger(id) || id <= 0 || name.length < 2) continue;
      zones.push({ id, name, feeKobo, etaMinutes, active: rec.active !== false });
    }
    return zones;
  } catch {
    return [];
  }
}

/** Parse the online-ordering settings out of raw settings rows. */
export function toOrderingSettings(
  rows: { key: string; value: string }[],
): OrderingSettings {
  const map = new Map(rows.map((r) => [r.key, r.value]));
  const kobo = (key: string, fallback: number) => {
    const rawStr = map.get(key);
    if (rawStr == null || rawStr === "") return fallback;
    const raw = Number(rawStr);
    return Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : fallback;
  };
  return {
    enabled: map.get("ordering_enabled") === "true",
    pickupEnabled: map.get("ordering_pickup_enabled") !== "false",
    deliveryEnabled: map.get("ordering_delivery_enabled") === "true",
    whatsappEnabled: map.get("ordering_whatsapp_enabled") === "true",
    instagramEnabled: map.get("ordering_instagram_enabled") === "true",
    hours: (map.get("ordering_hours") ?? "").slice(0, 60),
    minOrderKobo: kobo("ordering_min_order_kobo", 0),
    deliveryFeeKobo: kobo("ordering_delivery_fee_kobo", 0),
    zones: parseDeliveryZones(map.get("ordering_delivery_zones")),
    prepNoticeMinutes: Math.min(240, kobo("ordering_prep_notice_minutes", 20)),
    riderCommissionKobo: kobo(
      "ordering_rider_commission_kobo",
      DEFAULT_RIDER_COMMISSION_KOBO,
    ),
  };
}

/**
 * Resolve a delivery fee + travel estimate server-side (web checkout AND the
 * bots use this): a picked zone wins; zoneId null = "Other areas" at the
 * default fee and default travel estimate. Returns null when delivery is off
 * or the zone id is unknown/inactive — callers turn that into a validation
 * error, never a silent fee of 0.
 */
export function resolveDeliveryFee(
  ordering: OrderingSettings,
  zoneId: number | null,
): {
  zoneId: number | null;
  zoneName: string;
  feeKobo: number;
  etaMinutes: number;
} | null {
  if (!ordering.deliveryEnabled) return null;
  if (zoneId === null) {
    return {
      zoneId: null,
      zoneName: "Other areas",
      feeKobo: ordering.deliveryFeeKobo,
      etaMinutes: DEFAULT_ZONE_ETA_MINUTES,
    };
  }
  const zone = ordering.zones.find((z) => z.id === zoneId && z.active);
  if (!zone) return null;
  return {
    zoneId: zone.id,
    zoneName: zone.name,
    feeKobo: zone.feeKobo,
    etaMinutes: zone.etaMinutes,
  };
}

/** SMS delivery configuration for customer OTP codes (v42). */
export interface SmsSettings {
  /** "none" (dev — code is returned in the API response) or "termii". */
  provider: "none" | "termii";
  termiiApiKey: string;
  senderId: string;
}

export const DEFAULT_SMS_SETTINGS: SmsSettings = {
  provider: "none",
  termiiApiKey: "",
  senderId: "RoyalBite",
};

/** Parse SMS settings out of raw settings rows. */
export function toSmsSettings(rows: { key: string; value: string }[]): SmsSettings {
  const map = new Map(rows.map((r) => [r.key, r.value]));
  const provider = map.get("sms_provider") === "termii" ? "termii" : "none";
  return {
    provider,
    termiiApiKey: (map.get("sms_termii_api_key") ?? "").trim(),
    senderId: (map.get("sms_sender_id") || DEFAULT_SMS_SETTINGS.senderId).slice(0, 11),
  };
}

/** Paystack online-payment configuration (v43). */
export interface PaystackSettings {
  /** Master switch — the shop only offers "Pay now" when this is on. */
  enabled: boolean;
  /** Server-side secret — NEVER leaves the API (masked in admin reads). */
  secretKey: string;
  /** Publishable key — safe to expose to the shop for inline checkout. */
  publicKey: string;
}

export const DEFAULT_PAYSTACK_SETTINGS: PaystackSettings = {
  enabled: false,
  secretKey: "",
  publicKey: "",
};

/** Parse Paystack settings out of raw settings rows. */
export function toPaystackSettings(
  rows: { key: string; value: string }[],
): PaystackSettings {
  const map = new Map(rows.map((r) => [r.key, r.value]));
  return {
    enabled: map.get("paystack_enabled") === "true",
    secretKey: (map.get("paystack_secret_key") ?? "").trim(),
    publicKey: (map.get("paystack_public_key") ?? "").trim(),
  };
}

/** A secret is "live" once a real key is stored — until then, dev mode. */
export function paystackIsLive(s: PaystackSettings): boolean {
  return s.secretKey.startsWith("sk_");
}

/** WhatsApp Cloud API configuration (v44 / Phase 5 bot). */
export interface WhatsAppSettings {
  /** Meta phone-number id (the sender identity on the Cloud API). */
  phoneNumberId: string;
  /** Permanent access token — NEVER leaves the API (masked in admin reads). */
  accessToken: string;
  /** Meta app secret — signs inbound webhooks (X-Hub-Signature-256). */
  appSecret: string;
  /** Shared secret for the webhook GET handshake (we choose it, Meta echoes it). */
  verifyToken: string;
  /** Display number customers chat with (e.g. +234 913 730 7649). */
  businessNumber: string;
  /** First message a new chatter receives (editable, 500 chars max). */
  welcomeText: string;
}

export const DEFAULT_WHATSAPP_SETTINGS: WhatsAppSettings = {
  phoneNumberId: "",
  accessToken: "",
  appSecret: "",
  verifyToken: "",
  businessNumber: "",
  welcomeText:
    "Welcome to Royal Bite Kitchen! 🍽️ Reply MENU to browse and order, STATUS <order no> to track an order, or STAFF to talk to a person.",
};

/** Parse WhatsApp settings out of raw settings rows. */
export function toWhatsappSettings(
  rows: { key: string; value: string }[],
): WhatsAppSettings {
  const map = new Map(rows.map((r) => [r.key, r.value]));
  return {
    phoneNumberId: (map.get("whatsapp_phone_number_id") ?? "").trim(),
    accessToken: (map.get("whatsapp_access_token") ?? "").trim(),
    appSecret: (map.get("whatsapp_app_secret") ?? "").trim(),
    verifyToken: (map.get("whatsapp_verify_token") ?? "").trim(),
    businessNumber: (map.get("whatsapp_business_number") ?? "").trim().slice(0, 40),
    welcomeText: (
      map.get("whatsapp_welcome_text") || DEFAULT_WHATSAPP_SETTINGS.welcomeText
    ).slice(0, 500),
  };
}

/**
 * Live = credentials to actually reach Meta are stored. Without them the bot
 * still runs the full conversation, but outbound replies are only recorded
 * in the message log (dev mode — same idea as the Paystack simulator).
 */
export function whatsappIsLive(s: WhatsAppSettings): boolean {
  return s.accessToken.length > 0 && s.phoneNumberId.length > 0;
}

/** Instagram Messaging configuration (v54 bot) — Meta Graph API. */
export interface InstagramSettings {
  /** Instagram Business Account id (the sender identity — "me" on the API). */
  pageId: string;
  /** Page access token with instagram_manage_messages — NEVER leaves the API. */
  accessToken: string;
  /** Meta app secret — signs inbound webhooks (X-Hub-Signature-256). */
  appSecret: string;
  /** Shared secret for the webhook GET handshake (we choose it, Meta echoes it). */
  verifyToken: string;
  /** Display handle customers DM (e.g. @royalbitekitchen). */
  username: string;
  /** First message a new chatter receives (editable, 500 chars max). */
  welcomeText: string;
}

export const DEFAULT_INSTAGRAM_SETTINGS: InstagramSettings = {
  pageId: "",
  accessToken: "",
  appSecret: "",
  verifyToken: "",
  username: "",
  welcomeText:
    "Welcome to Royal Bite Kitchen! 🍽️ Reply MENU to browse and order, STATUS <order no> to track an order, or STAFF to talk to a person.",
};

/** Parse Instagram settings out of raw settings rows. */
export function toInstagramSettings(
  rows: { key: string; value: string }[],
): InstagramSettings {
  const map = new Map(rows.map((r) => [r.key, r.value]));
  return {
    pageId: (map.get("instagram_page_id") ?? "").trim(),
    accessToken: (map.get("instagram_access_token") ?? "").trim(),
    appSecret: (map.get("instagram_app_secret") ?? "").trim(),
    verifyToken: (map.get("instagram_verify_token") ?? "").trim(),
    username: (map.get("instagram_username") ?? "").trim().slice(0, 40),
    welcomeText: (
      map.get("instagram_welcome_text") || DEFAULT_INSTAGRAM_SETTINGS.welcomeText
    ).slice(0, 500),
  };
}

/**
 * Live = credentials to actually reach Meta are stored. Without them the bot
 * still runs the full conversation, but outbound replies are only recorded
 * in the message log (dev mode — same idea as the WhatsApp bot).
 */
export function instagramIsLive(s: InstagramSettings): boolean {
  return s.accessToken.length > 0 && s.pageId.length > 0;
}

/** Manual bank-transfer payment details shown at checkout (v49). */
export interface BankTransferSettings {
  /** Master switch — the shop only offers "Bank transfer" when this is on. */
  enabled: boolean;
  bankName: string;
  accountNumber: string;
  accountName: string;
}

export const DEFAULT_BANK_TRANSFER_SETTINGS: BankTransferSettings = {
  enabled: false,
  bankName: "",
  accountNumber: "",
  accountName: "",
};

/** Parse bank-transfer settings out of raw settings rows. */
export function toBankTransferSettings(
  rows: { key: string; value: string }[],
): BankTransferSettings {
  const map = new Map(rows.map((r) => [r.key, r.value]));
  return {
    enabled: map.get("bank_transfer_enabled") === "true",
    bankName: (map.get("bank_transfer_bank_name") ?? "").trim().slice(0, 80),
    accountNumber: (map.get("bank_transfer_account_number") ?? "").trim().slice(0, 20),
    accountName: (map.get("bank_transfer_account_name") ?? "").trim().slice(0, 120),
  };
}

/** The transfer option is only offered when the details are complete. */
export function bankTransferIsReady(s: BankTransferSettings): boolean {
  return s.enabled && s.bankName.length > 0 && s.accountNumber.length >= 8;
}

/** Google sign-in (v49) — the client id is public; users sign in via Google. */
export interface GoogleAuthSettings {
  /** OAuth web client id from Google Cloud Console (public by design). */
  clientId: string;
}

export function toGoogleAuthSettings(
  rows: { key: string; value: string }[],
): GoogleAuthSettings {
  const map = new Map(rows.map((r) => [r.key, r.value]));
  return { clientId: (map.get("google_client_id") ?? "").trim().slice(0, 200) };
}

export function googleAuthIsLive(s: GoogleAuthSettings): boolean {
  return s.clientId.includes(".apps.googleusercontent.com");
}

/** Mask a stored secret for admin display: keep the last 4 characters. */
export function maskSecret(secret: string): string {
  if (!secret) return "";
  return `••••••••${secret.slice(-4)}`;
}

/** Parse the expense-approval policy out of raw settings rows. */
export function toExpenseApprovalPolicy(
  rows: { key: string; value: string }[],
): ExpenseApprovalPolicy {
  const map = new Map(rows.map((r) => [r.key, r.value]));
  const rawThreshold = Number(map.get("expense_approval_threshold_kobo") ?? "0");
  return {
    required: map.get("expense_approval_required") !== "false",
    thresholdKobo:
      Number.isFinite(rawThreshold) && rawThreshold > 0 ? Math.round(rawThreshold) : 0,
  };
}

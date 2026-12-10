import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { desc, eq, sql } from "drizzle-orm";
import { createRouter } from "../middleware";
import { permProcedure, superadminProcedure } from "../auth/guards";
import { getDb } from "../queries/connection";
import {
  instagramMessages,
  instagramSessions,
  settings,
  whatsappMessages,
  whatsappSessions,
} from "@db/schema";
import {
  bankTransferIsReady,
  DEFAULT_ZONE_ETA_MINUTES,
  googleAuthIsLive,
  instagramIsLive,
  maskSecret,
  paystackIsLive,
  toBankTransferSettings,
  toGoogleAuthSettings,
  toInstagramSettings,
  toOrderingSettings,
  toPaystackSettings,
  toWhatsappSettings,
  whatsappIsLive,
  type SettingKey,
} from "@contracts/settings";
import { formatNaira } from "@contracts/money";
import { logEvent } from "../audit";

const updateInput = z.object({
  enabled: z.boolean(),
  pickupEnabled: z.boolean(),
  deliveryEnabled: z.boolean(),
  whatsappEnabled: z.boolean(),
  instagramEnabled: z.boolean().optional().default(false),
  /** Free-text service window, e.g. "09:00 – 21:00" (empty = always open). */
  hours: z.string().trim().max(60),
  minOrderNaira: z.number().min(0).max(1_000_000),
  deliveryFeeNaira: z.number().min(0).max(100_000),
  prepNoticeMinutes: z.number().int().min(0).max(240),
  /** Per-delivery rider pay (v57). */
  riderCommissionNaira: z.number().min(0).max(100_000).optional(),
});

/**
 * Online-ordering configuration (web shop + WhatsApp). Viewed under the
 * "ordering" domain; only manage-level roles (admin/superadmin by default)
 * may change it. The public webshop router reads these same rows.
 */
export const orderingRouter = createRouter({
  settings: permProcedure("ordering", "view").query(async () => {
    const db = getDb();
    const rows = await db
      .select({ key: settings.key, value: settings.value })
      .from(settings);
    return toOrderingSettings(rows);
  }),

  update: permProcedure("ordering", "manage")
    .input(updateInput)
    .mutation(async ({ ctx, input }) => {
      const db = getDb();
      const pairs: [SettingKey, string][] = [
        ["ordering_enabled", input.enabled ? "true" : "false"],
        ["ordering_pickup_enabled", input.pickupEnabled ? "true" : "false"],
        ["ordering_delivery_enabled", input.deliveryEnabled ? "true" : "false"],
        ["ordering_whatsapp_enabled", input.whatsappEnabled ? "true" : "false"],
        ["ordering_instagram_enabled", input.instagramEnabled ? "true" : "false"],
        ["ordering_hours", input.hours],
        ["ordering_min_order_kobo", String(Math.round(input.minOrderNaira * 100))],
        ["ordering_delivery_fee_kobo", String(Math.round(input.deliveryFeeNaira * 100))],
        ["ordering_prep_notice_minutes", String(input.prepNoticeMinutes)],
      ];
      if (input.riderCommissionNaira !== undefined) {
        pairs.push([
          "ordering_rider_commission_kobo",
          String(Math.round(input.riderCommissionNaira * 100)),
        ]);
      }
      for (const [key, value] of pairs) {
        await db
          .insert(settings)
          .values({ key, value, updatedById: ctx.staff.sub })
          .onDuplicateKeyUpdate({ set: { value, updatedById: ctx.staff.sub } });
      }
      void logEvent(db, {
        actor: ctx.staff,
        action: "ordering.settings",
        entityType: "settings",
        detail:
          `Ordering ${input.enabled ? "ENABLED" : "disabled"} — ` +
          `pickup ${input.pickupEnabled ? "on" : "off"}, delivery ${input.deliveryEnabled ? "on" : "off"} ` +
          `(fee ${formatNaira(Math.round(input.deliveryFeeNaira * 100))}), ` +
          `whatsapp ${input.whatsappEnabled ? "on" : "off"}, instagram ${input.instagramEnabled ? "on" : "off"}, ` +
          `min order ${formatNaira(Math.round(input.minOrderNaira * 100))}, ` +
          `hours "${input.hours || "always"}", prep notice ${input.prepNoticeMinutes} min`,
      });
      const rows = await db
        .select({ key: settings.key, value: settings.value })
        .from(settings);
      return toOrderingSettings(rows);
    }),

  /**
   * Delivery zones (v45 / Phase 6) — the named areas riders serve, each with
   * its own fee. Stored as JSON in settings; web checkout, the WhatsApp bot
   * and reports all read the parsed shape from contracts/settings.ts.
   */
  updateZones: permProcedure("ordering", "manage")
    .input(
      z.object({
        zones: z
          .array(
            z.object({
              /** Existing zones keep their id; new rows leave it blank. */
              id: z.number().int().positive().optional(),
              name: z.string().trim().min(2).max(60),
              feeNaira: z.number().min(0).max(100_000),
              /** Travel estimate from kitchen to this area (v57 ETA). */
              etaMinutes: z.number().int().min(5).max(240).optional(),
              active: z.boolean(),
            }),
          )
          .max(20),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const db = getDb();
      const seenNames = new Set<string>();
      const usedIds = new Set<number>();
      let nextId = 1;
      for (const z of input.zones) {
        if (z.id !== undefined) nextId = Math.max(nextId, z.id + 1);
      }
      const zones = input.zones.map((z) => {
        const key = z.name.toLowerCase();
        if (seenNames.has(key)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `Duplicate zone name "${z.name}"`,
          });
        }
        seenNames.add(key);
        let id = z.id;
        if (id === undefined || usedIds.has(id)) id = nextId++;
        usedIds.add(id);
        return {
          id,
          name: z.name,
          feeKobo: Math.round(z.feeNaira * 100),
          etaMinutes: z.etaMinutes ?? DEFAULT_ZONE_ETA_MINUTES,
          active: z.active,
        };
      });
      const value = JSON.stringify(zones);
      await db
        .insert(settings)
        .values({ key: "ordering_delivery_zones", value, updatedById: ctx.staff.sub })
        .onDuplicateKeyUpdate({ set: { value, updatedById: ctx.staff.sub } });
      void logEvent(db, {
        actor: ctx.staff,
        action: "ordering.zones",
        entityType: "settings",
        detail:
          `Delivery zones saved — ${zones.length} zone(s): ` +
          (zones.length > 0
            ? zones
                .map(
                  (z) =>
                    `${z.name} ${formatNaira(z.feeKobo)}${z.active ? "" : " (off)"}`,
                )
                .join(", ")
            : "none"),
      });
      const rows = await db
        .select({ key: settings.key, value: settings.value })
        .from(settings);
      return toOrderingSettings(rows);
    }),

  /**
   * Online-payment configuration (v43) — SUPERADMIN ONLY. The secret key is
   * write-only: reads return it masked (last 4), and saving an empty/blank
   * secret keeps the stored one so the form can be submitted safely.
   */
  paymentSettings: superadminProcedure.query(async () => {
    const db = getDb();
    const rows = await db
      .select({ key: settings.key, value: settings.value })
      .from(settings);
    const paystack = toPaystackSettings(rows);
    return {
      enabled: paystack.enabled,
      publicKey: paystack.publicKey,
      secretKeyMasked: maskSecret(paystack.secretKey),
      hasSecret: paystack.secretKey.length > 0,
      /** Live = a real sk_ key is stored; otherwise the shop runs dev mode. */
      live: paystackIsLive(paystack),
    };
  }),

  updatePayments: superadminProcedure
    .input(
      z.object({
        enabled: z.boolean(),
        publicKey: z.string().trim().max(120),
        /** Blank = keep the stored secret (masked form round-trip safe). */
        secretKey: z.string().trim().max(120).optional().default(""),
        /** Explicit escape hatch — remove the stored secret (back to dev mode). */
        clearSecret: z.boolean().optional().default(false),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const db = getDb();
      const pairs: [SettingKey, string][] = [
        ["paystack_enabled", input.enabled ? "true" : "false"],
        ["paystack_public_key", input.publicKey],
      ];
      const secretChanged = input.secretKey.length > 0;
      if (input.clearSecret) {
        pairs.push(["paystack_secret_key", ""]);
      } else if (secretChanged) {
        pairs.push(["paystack_secret_key", input.secretKey]);
      }
      for (const [key, value] of pairs) {
        await db
          .insert(settings)
          .values({ key, value, updatedById: ctx.staff.sub })
          .onDuplicateKeyUpdate({ set: { value, updatedById: ctx.staff.sub } });
      }
      void logEvent(db, {
        actor: ctx.staff,
        action: "ordering.payments",
        entityType: "settings",
        detail:
          `Online payments ${input.enabled ? "ENABLED" : "disabled"}` +
          `${secretChanged ? ", secret key updated" : ""}` +
          `${input.clearSecret ? ", secret key REMOVED" : ""}`,
      });
      const rows = await db
        .select({ key: settings.key, value: settings.value })
        .from(settings);
      const paystack = toPaystackSettings(rows);
      return {
        enabled: paystack.enabled,
        publicKey: paystack.publicKey,
        secretKeyMasked: maskSecret(paystack.secretKey),
        hasSecret: paystack.secretKey.length > 0,
        live: paystackIsLive(paystack),
      };
    }),

  /**
   * Manual bank-transfer details (v49) — SUPERADMIN ONLY. These are shown to
   * customers at checkout, so they're plain text (not secrets).
   */
  bankTransferSettings: superadminProcedure.query(async () => {
    const db = getDb();
    const rows = await db
      .select({ key: settings.key, value: settings.value })
      .from(settings);
    const transfer = toBankTransferSettings(rows);
    return { ...transfer, ready: bankTransferIsReady(transfer) };
  }),

  updateBankTransfer: superadminProcedure
    .input(
      z.object({
        enabled: z.boolean(),
        bankName: z.string().trim().max(80),
        accountNumber: z.string().trim().max(20),
        accountName: z.string().trim().max(120),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (
        input.enabled &&
        (input.bankName.length < 2 ||
          input.accountNumber.length < 8 ||
          input.accountName.length < 2)
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Fill in the bank name, account number and account name to enable transfers",
        });
      }
      const db = getDb();
      const pairs: [SettingKey, string][] = [
        ["bank_transfer_enabled", input.enabled ? "true" : "false"],
        ["bank_transfer_bank_name", input.bankName],
        ["bank_transfer_account_number", input.accountNumber.replace(/\s/g, "")],
        ["bank_transfer_account_name", input.accountName],
      ];
      for (const [key, value] of pairs) {
        await db
          .insert(settings)
          .values({ key, value, updatedById: ctx.staff.sub })
          .onDuplicateKeyUpdate({ set: { value, updatedById: ctx.staff.sub } });
      }
      void logEvent(db, {
        actor: ctx.staff,
        action: "ordering.bank_transfer",
        entityType: "settings",
        detail: `Bank transfer ${input.enabled ? "ENABLED" : "disabled"} — ${input.bankName} ${input.accountNumber}`,
      });
      const rows = await db
        .select({ key: settings.key, value: settings.value })
        .from(settings);
      const transfer = toBankTransferSettings(rows);
      return { ...transfer, ready: bankTransferIsReady(transfer) };
    }),

  /**
   * Google sign-in client id (v49) — SUPERADMIN ONLY. The web client id is
   * public by design (it ships in the page); storing it here lets the shop
   * render the Google button only once OAuth is configured.
   */
  googleAuthSettings: superadminProcedure.query(async () => {
    const db = getDb();
    const rows = await db
      .select({ key: settings.key, value: settings.value })
      .from(settings);
    const google = toGoogleAuthSettings(rows);
    return { clientId: google.clientId, live: googleAuthIsLive(google) };
  }),

  updateGoogleAuth: superadminProcedure
    .input(z.object({ clientId: z.string().trim().max(200) }))
    .mutation(async ({ ctx, input }) => {
      if (input.clientId && !input.clientId.includes(".apps.googleusercontent.com")) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "That doesn't look like a Google OAuth client id (…apps.googleusercontent.com)",
        });
      }
      const db = getDb();
      await db
        .insert(settings)
        .values({ key: "google_client_id", value: input.clientId, updatedById: ctx.staff.sub })
        .onDuplicateKeyUpdate({
          set: { value: input.clientId, updatedById: ctx.staff.sub },
        });
      void logEvent(db, {
        actor: ctx.staff,
        action: "ordering.google_auth",
        entityType: "settings",
        detail: input.clientId
          ? "Google sign-in client id saved"
          : "Google sign-in client id removed",
      });
      return { clientId: input.clientId, live: googleAuthIsLive({ clientId: input.clientId }) };
    }),

  /**
   * WhatsApp bot configuration (v44 / Phase 5) — SUPERADMIN ONLY. The access
   * token and app secret are write-only: reads return them masked (last 4),
   * and saving an empty/blank field keeps the stored value so the form can
   * be submitted safely (same pattern as the Paystack keys).
   */
  whatsappSettings: superadminProcedure.query(async () => {
    const db = getDb();
    const rows = await db
      .select({ key: settings.key, value: settings.value })
      .from(settings);
    const wa = toWhatsappSettings(rows);
    return {
      phoneNumberId: wa.phoneNumberId,
      businessNumber: wa.businessNumber,
      verifyToken: wa.verifyToken,
      welcomeText: wa.welcomeText,
      accessTokenMasked: maskSecret(wa.accessToken),
      appSecretMasked: maskSecret(wa.appSecret),
      hasAccessToken: wa.accessToken.length > 0,
      hasAppSecret: wa.appSecret.length > 0,
      /** Live = real Meta credentials stored; otherwise the bot log is the outbox. */
      live: whatsappIsLive(wa),
    };
  }),

  updateWhatsapp: superadminProcedure
    .input(
      z.object({
        phoneNumberId: z.string().trim().max(40),
        businessNumber: z.string().trim().max(40),
        verifyToken: z.string().trim().max(120),
        welcomeText: z.string().trim().min(10).max(500),
        /** Blank = keep the stored secret (masked form round-trip safe). */
        accessToken: z.string().trim().max(300).optional().default(""),
        appSecret: z.string().trim().max(120).optional().default(""),
        clearAccessToken: z.boolean().optional().default(false),
        clearAppSecret: z.boolean().optional().default(false),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const db = getDb();
      const pairs: [SettingKey, string][] = [
        ["whatsapp_phone_number_id", input.phoneNumberId],
        ["whatsapp_business_number", input.businessNumber],
        ["whatsapp_verify_token", input.verifyToken],
        ["whatsapp_welcome_text", input.welcomeText],
      ];
      const notes: string[] = [];
      if (input.clearAccessToken) {
        pairs.push(["whatsapp_access_token", ""]);
        notes.push("access token REMOVED");
      } else if (input.accessToken.length > 0) {
        pairs.push(["whatsapp_access_token", input.accessToken]);
        notes.push("access token updated");
      }
      if (input.clearAppSecret) {
        pairs.push(["whatsapp_app_secret", ""]);
        notes.push("app secret REMOVED");
      } else if (input.appSecret.length > 0) {
        pairs.push(["whatsapp_app_secret", input.appSecret]);
        notes.push("app secret updated");
      }
      for (const [key, value] of pairs) {
        await db
          .insert(settings)
          .values({ key, value, updatedById: ctx.staff.sub })
          .onDuplicateKeyUpdate({ set: { value, updatedById: ctx.staff.sub } });
      }
      void logEvent(db, {
        actor: ctx.staff,
        action: "ordering.whatsapp",
        entityType: "settings",
        detail: `WhatsApp bot settings updated${notes.length ? ` — ${notes.join(", ")}` : ""}`,
      });
      const rows = await db
        .select({ key: settings.key, value: settings.value })
        .from(settings);
      const wa = toWhatsappSettings(rows);
      return {
        phoneNumberId: wa.phoneNumberId,
        businessNumber: wa.businessNumber,
        verifyToken: wa.verifyToken,
        welcomeText: wa.welcomeText,
        accessTokenMasked: maskSecret(wa.accessToken),
        appSecretMasked: maskSecret(wa.appSecret),
        hasAccessToken: wa.accessToken.length > 0,
        hasAppSecret: wa.appSecret.length > 0,
        live: whatsappIsLive(wa),
      };
    }),

  /**
   * WhatsApp conversation log + open "talk to staff" flags — the staff-side
   * window into the bot. In dev mode this log IS the outbox (replies are
   * recorded here instead of going to Meta).
   */
  whatsappLog: permProcedure("ordering", "view")
    .input(
      z
        .object({
          phone: z.string().trim().max(20).nullish(),
          limit: z.number().int().min(1).max(200).nullish(),
        })
        .nullish(),
    )
    .query(async ({ input }) => {
      const db = getDb();
      const limit = input?.limit ?? 60;
      const phone = input?.phone ? input.phone.replace(/\D/g, "") : "";
      const messageRows = await db
        .select()
        .from(whatsappMessages)
        .where(phone ? eq(whatsappMessages.phone, phone) : undefined)
        .orderBy(desc(whatsappMessages.id))
        .limit(limit);
      const helpRows = await db
        .select({
          id: whatsappSessions.id,
          phone: whatsappSessions.phone,
          updatedAt: whatsappSessions.updatedAt,
        })
        .from(whatsappSessions)
        .where(sql`${whatsappSessions.needsStaff}`)
        .orderBy(desc(whatsappSessions.updatedAt))
        .limit(20);
      return {
        messages: messageRows.map((m) => ({
          id: m.id,
          phone: m.phone,
          direction: m.direction,
          kind: m.kind,
          body: m.body,
          createdAt: m.createdAt.toISOString(),
        })),
        helpRequests: helpRows.map((h) => ({
          sessionId: h.id,
          phone: h.phone,
          updatedAt: h.updatedAt.toISOString(),
        })),
      };
    }),

  /** Mark a "talk to staff" flag handled (staff called/messaged back). */
  resolveWhatsappHelp: permProcedure("ordering", "manage")
    .input(z.object({ sessionId: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      const db = getDb();
      await db
        .update(whatsappSessions)
        .set({ needsStaff: false })
        .where(eq(whatsappSessions.id, input.sessionId));
      void logEvent(db, {
        actor: ctx.staff,
        action: "ordering.whatsapp_help",
        entityType: "whatsapp_session",
        entityId: input.sessionId,
        detail: "Talk-to-staff request marked handled",
      });
      return { ok: true as const };
    }),

  /**
   * Instagram bot configuration (v54) — SUPERADMIN ONLY. Same masked-secret
   * pattern as WhatsApp: reads return tokens masked (last 4), and saving an
   * empty/blank field keeps the stored value.
   */
  instagramSettings: superadminProcedure.query(async () => {
    const db = getDb();
    const rows = await db
      .select({ key: settings.key, value: settings.value })
      .from(settings);
    const ig = toInstagramSettings(rows);
    return {
      pageId: ig.pageId,
      username: ig.username,
      verifyToken: ig.verifyToken,
      welcomeText: ig.welcomeText,
      accessTokenMasked: maskSecret(ig.accessToken),
      appSecretMasked: maskSecret(ig.appSecret),
      hasAccessToken: ig.accessToken.length > 0,
      hasAppSecret: ig.appSecret.length > 0,
      /** Live = real Meta credentials stored; otherwise the bot log is the outbox. */
      live: instagramIsLive(ig),
    };
  }),

  updateInstagram: superadminProcedure
    .input(
      z.object({
        pageId: z.string().trim().max(40),
        username: z.string().trim().max(40),
        verifyToken: z.string().trim().max(120),
        welcomeText: z.string().trim().min(10).max(500),
        /** Blank = keep the stored secret (masked form round-trip safe). */
        accessToken: z.string().trim().max(300).optional().default(""),
        appSecret: z.string().trim().max(120).optional().default(""),
        clearAccessToken: z.boolean().optional().default(false),
        clearAppSecret: z.boolean().optional().default(false),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const db = getDb();
      const pairs: [SettingKey, string][] = [
        ["instagram_page_id", input.pageId],
        ["instagram_username", input.username],
        ["instagram_verify_token", input.verifyToken],
        ["instagram_welcome_text", input.welcomeText],
      ];
      const notes: string[] = [];
      if (input.clearAccessToken) {
        pairs.push(["instagram_access_token", ""]);
        notes.push("access token REMOVED");
      } else if (input.accessToken.length > 0) {
        pairs.push(["instagram_access_token", input.accessToken]);
        notes.push("access token updated");
      }
      if (input.clearAppSecret) {
        pairs.push(["instagram_app_secret", ""]);
        notes.push("app secret REMOVED");
      } else if (input.appSecret.length > 0) {
        pairs.push(["instagram_app_secret", input.appSecret]);
        notes.push("app secret updated");
      }
      for (const [key, value] of pairs) {
        await db
          .insert(settings)
          .values({ key, value, updatedById: ctx.staff.sub })
          .onDuplicateKeyUpdate({ set: { value, updatedById: ctx.staff.sub } });
      }
      void logEvent(db, {
        actor: ctx.staff,
        action: "ordering.instagram",
        entityType: "settings",
        detail: `Instagram bot settings updated${notes.length ? ` — ${notes.join(", ")}` : ""}`,
      });
      const rows = await db
        .select({ key: settings.key, value: settings.value })
        .from(settings);
      const ig = toInstagramSettings(rows);
      return {
        pageId: ig.pageId,
        username: ig.username,
        verifyToken: ig.verifyToken,
        welcomeText: ig.welcomeText,
        accessTokenMasked: maskSecret(ig.accessToken),
        appSecretMasked: maskSecret(ig.appSecret),
        hasAccessToken: ig.accessToken.length > 0,
        hasAppSecret: ig.appSecret.length > 0,
        live: instagramIsLive(ig),
      };
    }),

  /**
   * Instagram conversation log + open "talk to staff" flags — the staff-side
   * window into the bot. In dev mode this log IS the outbox (replies are
   * recorded here instead of going to Meta).
   */
  instagramLog: permProcedure("ordering", "view")
    .input(
      z
        .object({
          igSid: z.string().trim().max(40).nullish(),
          limit: z.number().int().min(1).max(200).nullish(),
        })
        .nullish(),
    )
    .query(async ({ input }) => {
      const db = getDb();
      const limit = input?.limit ?? 60;
      const igSid = input?.igSid ? input.igSid.replace(/\D/g, "") : "";
      const messageRows = await db
        .select()
        .from(instagramMessages)
        .where(igSid ? eq(instagramMessages.igSid, igSid) : undefined)
        .orderBy(desc(instagramMessages.id))
        .limit(limit);
      const helpRows = await db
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
      return {
        messages: messageRows.map((m) => ({
          id: m.id,
          igSid: m.igSid,
          direction: m.direction,
          kind: m.kind,
          body: m.body,
          createdAt: m.createdAt.toISOString(),
        })),
        helpRequests: helpRows.map((h) => ({
          sessionId: h.id,
          igSid: h.igSid,
          phone: h.phone,
          updatedAt: h.updatedAt.toISOString(),
        })),
      };
    }),

  /** Mark an Instagram "talk to staff" flag handled. */
  resolveInstagramHelp: permProcedure("ordering", "manage")
    .input(z.object({ sessionId: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      const db = getDb();
      await db
        .update(instagramSessions)
        .set({ needsStaff: false })
        .where(eq(instagramSessions.id, input.sessionId));
      void logEvent(db, {
        actor: ctx.staff,
        action: "ordering.instagram_help",
        entityType: "instagram_session",
        entityId: input.sessionId,
        detail: "Talk-to-staff request marked handled",
      });
      return { ok: true as const };
    }),
});

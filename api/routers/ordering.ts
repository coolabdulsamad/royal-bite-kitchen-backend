import { z } from "zod";
import { createRouter } from "../middleware";
import { permProcedure, superadminProcedure } from "../auth/guards";
import { getDb } from "../queries/connection";
import { settings } from "@db/schema";
import {
  maskSecret,
  paystackIsLive,
  toOrderingSettings,
  toPaystackSettings,
  type SettingKey,
} from "@contracts/settings";
import { formatNaira } from "@contracts/money";
import { logEvent } from "../audit";

const updateInput = z.object({
  enabled: z.boolean(),
  pickupEnabled: z.boolean(),
  deliveryEnabled: z.boolean(),
  whatsappEnabled: z.boolean(),
  /** Free-text service window, e.g. "09:00 – 21:00" (empty = always open). */
  hours: z.string().trim().max(60),
  minOrderNaira: z.number().min(0).max(1_000_000),
  deliveryFeeNaira: z.number().min(0).max(100_000),
  prepNoticeMinutes: z.number().int().min(0).max(240),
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
        ["ordering_hours", input.hours],
        ["ordering_min_order_kobo", String(Math.round(input.minOrderNaira * 100))],
        ["ordering_delivery_fee_kobo", String(Math.round(input.deliveryFeeNaira * 100))],
        ["ordering_prep_notice_minutes", String(input.prepNoticeMinutes)],
      ];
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
          `whatsapp ${input.whatsappEnabled ? "on" : "off"}, min order ${formatNaira(Math.round(input.minOrderNaira * 100))}, ` +
          `hours "${input.hours || "always"}", prep notice ${input.prepNoticeMinutes} min`,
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
});

import { z } from "zod";
import { createRouter } from "../middleware";
import { permProcedure } from "../auth/guards";
import { getDb } from "../queries/connection";
import { settings } from "@db/schema";
import { toOrderingSettings, type SettingKey } from "@contracts/settings";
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
});

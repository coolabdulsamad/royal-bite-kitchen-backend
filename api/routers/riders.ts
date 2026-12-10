import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { createRouter } from "../middleware";
import { permProcedure } from "../auth/guards";
import { getDb } from "../queries/connection";
import { logEvent } from "../audit";
import { roleHas } from "../permissions";
import { postToLedger } from "../ledger";
import {
  expenses,
  orders,
  riderPayouts,
  settings,
  users,
} from "@db/schema";
import { toExpenseApprovalPolicy, toOrderingSettings } from "@contracts/settings";
import { formatNaira } from "@contracts/money";
import type { StaffRole } from "@contracts/roles";

/**
 * Rider management (v57) — the staff-facing home for our own delivery fleet:
 * each rider's live workload, their completed deliveries, what they've earned
 * (per-delivery commission), what we've paid out, and the running balance we
 * still owe. A payout is backed by a wages expense so it lands on the ledger,
 * the drawer expectations and the reports exactly like any other spend.
 */
export const ridersRouter = createRouter({
  /**
   * Fleet overview — one card per rider account. Earnings are derived
   * (delivered orders × the configured per-delivery commission), payouts are
   * summed from rider_payouts; balance = earned − paid.
   */
  overview: permProcedure("staff", "view").query(async () => {
    const db = getDb();
    const rows = await db
      .select({ key: settings.key, value: settings.value })
      .from(settings);
    const ordering = toOrderingSettings(rows);
    const commissionKobo = ordering.riderCommissionKobo;

    const riders = await db
      .select({
        id: users.id,
        name: users.name,
        staffCode: users.staffCode,
        phone: users.phone,
        active: users.active,
      })
      .from(users)
      .where(eq(users.role, "rider"))
      .orderBy(users.name);

    const riderIds = riders.map((r) => r.id);
    if (riderIds.length === 0) {
      return { commissionKobo, riders: [] };
    }

    // One grouped scan of deliveries per rider: open work + finished work.
    const deliveryStats = await db
      .select({
        riderId: orders.riderId,
        delivering: sql<number>`coalesce(sum(${orders.status} = 'delivering'), 0)`,
        readyAccepted: sql<number>`coalesce(sum(${orders.status} = 'ready' AND ${orders.riderOfferStatus} IN ('offered','accepted')), 0)`,
        done: sql<number>`coalesce(sum(${orders.status} IN ('delivered','completed')), 0)`,
        feesKobo: sql<number>`coalesce(sum(case when ${orders.status} IN ('delivered','completed') then ${orders.deliveryFeeKobo} else 0 end), 0)`,
      })
      .from(orders)
      .where(
        and(
          inArray(orders.riderId, riderIds),
          eq(orders.fulfillment, "delivery"),
        ),
      )
      .groupBy(orders.riderId);
    const statsMap = new Map(deliveryStats.map((s) => [s.riderId, s]));

    // Latest live fix per rider (only while actually delivering).
    const liveFixes = await db
      .select({
        riderId: orders.riderId,
        orderNo: orders.orderNo,
        riderLat: orders.riderLat,
        riderLng: orders.riderLng,
        riderLocAt: orders.riderLocAt,
      })
      .from(orders)
      .where(
        and(
          inArray(orders.riderId, riderIds),
          eq(orders.status, "delivering"),
          sql`${orders.riderLocAt} IS NOT NULL`,
        ),
      );
    const liveMap = new Map(liveFixes.map((f) => [f.riderId, f]));

    const payoutSums = await db
      .select({
        riderId: riderPayouts.riderId,
        totalKobo: sql<number>`coalesce(sum(${riderPayouts.amountKobo}), 0)`,
        count: sql<number>`count(*)`,
      })
      .from(riderPayouts)
      .where(inArray(riderPayouts.riderId, riderIds))
      .groupBy(riderPayouts.riderId);
    const payoutMap = new Map(payoutSums.map((p) => [p.riderId, p]));

    return {
      commissionKobo,
      riders: riders.map((r) => {
        const s = statsMap.get(r.id);
        const p = payoutMap.get(r.id);
        const done = Number(s?.done ?? 0);
        const earnedKobo = done * commissionKobo;
        const paidOutKobo = Number(p?.totalKobo ?? 0);
        const live = liveMap.get(r.id);
        return {
          ...r,
          deliveringNow: Number(s?.delivering ?? 0),
          offersOpen: Number(s?.readyAccepted ?? 0),
          deliveriesDone: done,
          /** Delivery fees they carried (customer money, not rider pay). */
          carriedFeesKobo: Number(s?.feesKobo ?? 0),
          earnedKobo,
          payoutCount: Number(p?.count ?? 0),
          paidOutKobo,
          balanceKobo: earnedKobo - paidOutKobo,
          liveLocation:
            live && live.riderLat !== null && live.riderLng !== null
              ? {
                  orderNo: live.orderNo,
                  lat: live.riderLat,
                  lng: live.riderLng,
                  at: live.riderLocAt ? live.riderLocAt.toISOString() : null,
                }
              : null,
        };
      }),
    };
  }),

  /** One rider's delivery history — newest first, for their detail drawer. */
  history: permProcedure("staff", "view")
    .input(
      z.object({
        riderId: z.number().int().positive(),
        limit: z.number().int().min(1).max(100).default(30),
      }),
    )
    .query(async ({ input }) => {
      const db = getDb();
      const rows = await db
        .select({
          id: orders.id,
          orderNo: orders.orderNo,
          status: orders.status,
          customerName: orders.customerName,
          deliveryAddress: orders.deliveryAddress,
          deliveryZone: orders.deliveryZone,
          deliveryFeeKobo: orders.deliveryFeeKobo,
          totalKobo: orders.totalKobo,
          updatedAt: orders.updatedAt,
        })
        .from(orders)
        .where(
          and(
            eq(orders.riderId, input.riderId),
            eq(orders.fulfillment, "delivery"),
            inArray(orders.status, ["delivered", "completed"]),
          ),
        )
        .orderBy(desc(orders.updatedAt))
        .limit(input.limit);
      return rows.map((r) => ({ ...r, updatedAt: r.updatedAt.toISOString() }));
    }),

  /** One rider's payout history — newest first. */
  payouts: permProcedure("staff", "view")
    .input(
      z.object({
        riderId: z.number().int().positive(),
        limit: z.number().int().min(1).max(100).default(30),
      }),
    )
    .query(async ({ input }) => {
      const db = getDb();
      const rows = await db
        .select({
          id: riderPayouts.id,
          amountKobo: riderPayouts.amountKobo,
          note: riderPayouts.note,
          expenseId: riderPayouts.expenseId,
          createdAt: riderPayouts.createdAt,
          createdByName: sql<string | null>`(
            SELECT u.name FROM users u WHERE u.id = ${riderPayouts.createdById} LIMIT 1
          )`.as("payout_creator"),
        })
        .from(riderPayouts)
        .where(eq(riderPayouts.riderId, input.riderId))
        .orderBy(desc(riderPayouts.createdAt))
        .limit(input.limit);
      return rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }));
    }),

  /**
   * Pay a rider (v57): creates a wages expense (respecting the same approval
   * policy as the money page), posts it to the ledger through the chosen
   * method, and records the payout against the rider so their balance drops.
   */
  recordPayout: permProcedure("staff", "manage")
    .input(
      z.object({
        riderId: z.number().int().positive(),
        /** Naira — converted to kobo server-side. */
        amount: z.number().positive().max(2_000_000),
        method: z.enum(["cash", "bank_pos", "transfer"]),
        note: z.string().trim().min(3).max(255),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const db = getDb();
      const amountKobo = Math.round(input.amount * 100);
      if (amountKobo <= 0) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Amount must be at least ₦0.01" });
      }
      const [rider] = await db
        .select({ id: users.id, name: users.name, role: users.role, active: users.active })
        .from(users)
        .where(eq(users.id, input.riderId))
        .limit(1);
      if (!rider || rider.role !== "rider") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Pick a rider account" });
      }
      if (!rider.active) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "That rider account is deactivated",
        });
      }

      // Same approval policy as money.expenses.create — a manager who can
      // approve expenses pays out immediately, otherwise it queues up.
      const rows = await db
        .select({ key: settings.key, value: settings.value })
        .from(settings)
        .where(
          inArray(settings.key, [
            "expense_approval_required",
            "expense_approval_threshold_kobo",
          ]),
        );
      const policy = toExpenseApprovalPolicy(rows);
      const canApprove = await roleHas(
        db,
        ctx.staff.role as StaffRole,
        "expenseApprovals",
        "manage",
      );
      const autoApproved =
        !policy.required || amountKobo < policy.thresholdKobo || canApprove;
      const status = autoApproved ? ("approved" as const) : ("pending" as const);

      const expenseNote = `Rider payout — ${rider.name}: ${input.note}`;
      return db.transaction(async (tx) => {
        const [expenseResult] = await tx.insert(expenses).values({
          category: "wages",
          amountKobo,
          note: expenseNote.slice(0, 500),
          method: input.method,
          staffId: ctx.staff.sub,
          status,
        });
        const expenseId = Number(expenseResult.insertId);
        if (status === "approved") {
          await postToLedger(tx, [
            {
              method: input.method,
              direction: "out",
              amountKobo,
              kind: "expense",
              refType: "expense",
              refId: String(expenseId),
              note: `wages — ${expenseNote.slice(0, 90)}`,
              staffId: ctx.staff.sub,
            },
          ]);
        }
        const [payoutResult] = await tx.insert(riderPayouts).values({
          riderId: input.riderId,
          amountKobo,
          expenseId,
          note: input.note,
          createdById: ctx.staff.sub,
        });
        void logEvent(db, {
          actor: ctx.staff,
          action: "rider.payout",
          entityType: "rider_payout",
          entityId: Number(payoutResult.insertId),
          detail: `${rider.name} paid ${formatNaira(amountKobo)} · ${input.method}${status === "pending" ? " · PENDING approval" : ""} — ${input.note.slice(0, 100)}`,
        });
        return {
          ok: true as const,
          payoutId: Number(payoutResult.insertId),
          expenseId,
          amountKobo,
          status,
        };
      });
    }),
});

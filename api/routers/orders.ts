import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, inArray, notInArray, isNull, sql } from "drizzle-orm";
import { createRouter } from "../middleware";
import { permProcedure } from "../auth/guards";
import { getDb } from "../queries/connection";
import { orderItems, orders, paymentReceipts, riderRequests, sales, users } from "@db/schema";
import {
  ACTIVE_ORDER_STATUSES,
  ORDER_STATUSES,
  type OrderStatus,
} from "@contracts/orders";
import { priceOrderLines, type ModifierSnapshot } from "../pricing";
import { notifyWhatsAppOrderStatus } from "../lib/whatsappBot";
import { notifyInstagramOrderStatus } from "../lib/instagramBot";
import { recordOrderPayment } from "../lib/payments";
import { notifyReceiptRejected, notifyTransferConfirmed } from "../lib/paymentNotify";
import { logEvent } from "../audit";

const lineSchema = z.object({
  itemId: z.number().int().positive(),
  quantity: z.number().int().min(1).max(99),
  optionIds: z.array(z.number().int().positive()).max(20).default([]),
});

const statusRank = (s: OrderStatus) => ORDER_STATUSES.indexOf(s);

export const ordersRouter = createRouter({
  /**
   * Place a kitchen order. Any staff role can take an order; the server
   * re-prices every line against the live menu (shared with completeSale).
   */
  create: permProcedure("pos", "manage")
    .input(
      z.object({
        /** Table number / customer name — shown big on the kitchen ticket. */
        label: z.string().trim().min(1).max(64),
        notes: z.string().trim().max(500).optional(),
        items: z.array(lineSchema).min(1).max(100),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const db = getDb();
      const { pricedLines, subtotalKobo } = await priceOrderLines(db, input.items);

      const created = await db.transaction(async (tx) => {
        const [row] = await tx
          .insert(orders)
          .values({
            orderNo: "PENDING",
            label: input.label,
            notes: input.notes || null,
            staffId: ctx.staff.sub,
            totalKobo: subtotalKobo,
          })
          .$returningId();
        const orderNo = `ORD-${String(row.id).padStart(6, "0")}`;
        await tx
          .update(orders)
          .set({ orderNo })
          .where(eq(orders.id, row.id));
        for (const line of pricedLines) {
          await tx.insert(orderItems).values({
            orderId: row.id,
            itemId: line.itemId,
            itemName: line.itemName,
            unitPriceKobo: line.unitPriceKobo,
            modifiersJson:
              line.modifiers.length > 0 ? JSON.stringify(line.modifiers) : null,
            quantity: line.quantity,
            lineTotalKobo: line.lineTotalKobo,
          });
        }
        return { orderId: row.id, orderNo };
      });

      return {
        ok: true as const,
        orderId: created.orderId,
        orderNo: created.orderNo,
        status: "placed" as const,
        label: input.label,
        notes: input.notes || null,
        staffName: ctx.staff.name,
        totalKobo: subtotalKobo,
        lines: pricedLines,
        createdAt: new Date().toISOString(),
      };
    }),

  /**
   * Orders board feed. "active" (default) = the kitchen pipeline, oldest
   * first; a specific status or "all" lists newest first. Every staff role
   * can read the board — the kitchen screen runs on a staff login.
   */
  list: permProcedure("orders", "view")
    .input(
      z.object({
        status: z
          .enum(["active", "all", ...ORDER_STATUSES])
          .default("active"),
        /** "delivery" = any partner source; omitted = everything. */
        source: z.enum(["pos", "delivery"]).optional(),
        limit: z.number().int().min(1).max(200).default(100),
      }),
    )
    .query(async ({ ctx, input }) => {
      const db = getDb();
      const active = input.status === "active";
      const conditions = [];
      // Rider logins only ever see their own assigned deliveries — the board
      // never leaks other riders' addresses or customer phones.
      if (ctx.staff.role === "rider") {
        conditions.push(eq(orders.riderId, ctx.staff.sub));
      }
      if (input.status !== "all") {
        conditions.push(
          active
            ? inArray(orders.status, [...ACTIVE_ORDER_STATUSES])
            : eq(orders.status, input.status as OrderStatus),
        );
      }
      if (input.source === "pos") conditions.push(eq(orders.source, "pos"));
      if (input.source === "delivery") {
        conditions.push(notInArray(orders.source, ["pos"]));
      }
      const where = conditions.length > 0 ? and(...conditions) : undefined;

      const rows = await db
        .select({
          id: orders.id,
          orderNo: orders.orderNo,
          status: orders.status,
          label: orders.label,
          notes: orders.notes,
          staffId: orders.staffId,
          staffName: users.name,
          saleId: orders.saleId,
          receiptNo: sales.receiptNo,
          totalKobo: orders.totalKobo,
          createdAt: orders.createdAt,
          updatedAt: orders.updatedAt,
          cancelledAt: orders.cancelledAt,
          cancelReason: orders.cancelReason,
          source: orders.source,
          externalId: orders.externalId,
          customerName: orders.customerName,
          customerPhone: orders.customerPhone,
          deliveryAddress: orders.deliveryAddress,
          fulfillment: orders.fulfillment,
          deliveryZone: orders.deliveryZone,
          deliveryFeeKobo: orders.deliveryFeeKobo,
          deliveryAddressId: orders.deliveryAddressId,
          riderId: orders.riderId,
          riderOfferStatus: orders.riderOfferStatus,
          paymentMethod: orders.paymentMethod,
          riderName: sql<string | null>`(
            SELECT ru.name FROM users ru WHERE ru.id = ${orders.riderId} LIMIT 1
          )`.as("rider_name"),
          etaMinutes: orders.etaMinutes,
          kitchenPrintedAt: orders.kitchenPrintedAt,
          /** Live invoice state for partner orders (scalar subqueries keep
           *  one row per order even after cancel + re-invoice). */
          liveInvoiceStatus: sql<"open" | "paid" | null>`(
            SELECT si.status FROM settlement_invoice_orders sio
            INNER JOIN settlement_invoices si ON si.id = sio.invoice_id
            WHERE sio.order_id = ${orders.id} AND si.status IN ('open','paid')
            LIMIT 1
          )`.as("live_inv_status"),
          liveInvoiceNo: sql<string | null>`(
            SELECT si.invoice_no FROM settlement_invoice_orders sio
            INNER JOIN settlement_invoices si ON si.id = sio.invoice_id
            WHERE sio.order_id = ${orders.id} AND si.status IN ('open','paid')
            LIMIT 1
          )`.as("live_inv_no"),
        })
        .from(orders)
        .leftJoin(users, eq(users.id, orders.staffId))
        .leftJoin(sales, eq(sales.id, orders.saleId))
        .where(where)
        .orderBy(
          // Kitchen urgency: active board oldest first; history newest first.
          ...(active ? [asc(orders.createdAt)] : [desc(orders.createdAt)]),
        )
        .limit(input.limit);

      const ids = rows.map((r) => r.id);
      const lines = ids.length
        ? await db
            .select()
            .from(orderItems)
            .where(inArray(orderItems.orderId, ids))
        : [];
      // Pending rider take-requests so staff can approve from the board (v57).
      const pendingReqs = ids.length
        ? await db
            .select({
              id: riderRequests.id,
              orderId: riderRequests.orderId,
              riderId: riderRequests.riderId,
              riderName: sql<string | null>`(
                SELECT u.name FROM users u WHERE u.id = ${riderRequests.riderId} LIMIT 1
              )`.as("req_rider_name"),
            })
            .from(riderRequests)
            .where(
              and(
                inArray(riderRequests.orderId, ids),
                eq(riderRequests.status, "pending"),
              ),
            )
        : [];

      // Pending transfer receipts so staff can confirm from the board (v58).
      const pendingRcpts = ids.length
        ? await db
            .select({
              id: paymentReceipts.id,
              orderId: paymentReceipts.orderId,
              createdAt: paymentReceipts.createdAt,
            })
            .from(paymentReceipts)
            .where(
              and(
                inArray(paymentReceipts.orderId, ids),
                eq(paymentReceipts.status, "pending"),
              ),
            )
            .orderBy(desc(paymentReceipts.id))
        : [];

      return rows.map((r) => ({
        ...r,
        /** Partner-order receivable state: unsettled → invoiced → settled. */
        settlementState:
          r.source === "glovo" || r.source === "chowdeck"
            ? r.liveInvoiceStatus === "paid"
              ? ("settled" as const)
              : r.liveInvoiceStatus === "open"
                ? ("invoiced" as const)
                : ("unsettled" as const)
            : null,
        settlementInvoiceNo:
          r.source === "glovo" || r.source === "chowdeck" ? r.liveInvoiceNo : null,
        pendingRequests: pendingReqs
          .filter((q) => q.orderId === r.id)
          .map((q) => ({
            requestId: q.id,
            riderId: q.riderId,
            riderName: q.riderName ?? "Rider",
          })),
        /** Unread transfer-receipt images waiting for confirmation (v58). */
        pendingReceipts: pendingRcpts
          .filter((rc) => rc.orderId === r.id)
          .map((rc) => ({ receiptId: rc.id, at: rc.createdAt.toISOString() })),
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
        cancelledAt: r.cancelledAt ? r.cancelledAt.toISOString() : null,
        kitchenPrintedAt: r.kitchenPrintedAt ? r.kitchenPrintedAt.toISOString() : null,
        lines: lines
          .filter((l) => l.orderId === r.id)
          .map((l) => ({
            itemId: l.itemId,
            itemName: l.itemName,
            unitPriceKobo: l.unitPriceKobo,
            quantity: l.quantity,
            modifiers: l.modifiersJson
              ? (JSON.parse(l.modifiersJson) as ModifierSnapshot[])
              : [],
            lineTotalKobo: l.lineTotalKobo,
          })),
      }));
    }),

  /**
   * Advance a ticket through the kitchen workflow. Pickup tickets end at
   * served; own-delivery tickets (web/WhatsApp) go ready → delivering →
   * delivered with a rider. Forward-only, enforced conditionally so two taps
   * on two screens can't skip or double-advance.
   */
  advance: permProcedure("orders", "manage")
    .input(
      z.object({
        orderId: z.number().int().positive(),
        to: z.enum(["preparing", "ready", "served", "delivering", "delivered"]),
      }),
    )
    .mutation(async ({ input }) => {
      const db = getDb();
      const allowedFrom: Record<string, OrderStatus[]> = {
        preparing: ["placed"],
        ready: ["placed", "preparing"],
        served: ["placed", "preparing", "ready"],
        delivering: ["ready"],
        delivered: ["delivering"],
      };
      const [ord] = await db
        .select({
          id: orders.id,
          status: orders.status,
          source: orders.source,
          fulfillment: orders.fulfillment,
          riderId: orders.riderId,
          riderOfferStatus: orders.riderOfferStatus,
        })
        .from(orders)
        .where(eq(orders.id, input.orderId))
        .limit(1);
      if (!ord) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Order not found" });
      }
      const ownDelivery =
        ord.fulfillment === "delivery" &&
        (ord.source === "web" || ord.source === "whatsapp" || ord.source === "instagram");
      const partnerDelivery = ord.source === "glovo" || ord.source === "chowdeck";
      if (input.to === "served" && ord.fulfillment === "delivery" && !partnerDelivery) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Delivery orders go out with a rider — use Hand to rider",
        });
      }
      if ((input.to === "delivering" || input.to === "delivered") && !ownDelivery) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Rider steps only apply to own web/WhatsApp delivery orders",
        });
      }
      // Dispatch handshake (v57): the food only leaves with a rider who has
      // ACCEPTED the assignment — offered/declined/empty all block the hand-off.
      if (input.to === "delivering" && ownDelivery) {
        if (ord.riderId === null || ord.riderOfferStatus !== "accepted") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              ord.riderId === null
                ? "Assign a rider first — the rider must accept the delivery before it goes out"
                : "The rider hasn't accepted this delivery yet — they must tap Accept first",
          });
        }
      }
      // Serving a ticket the customer ALREADY paid closes it out — the meal
      // is done and the money is in. An unpaid served order on our own
      // channels stays on the board until it's paid at the till; partner
      // delivery orders always close at served because their money is tracked
      // on the settlements page, never at the till. "delivered" works the same
      // way for rider hand-off.
      const target =
        input.to === "served"
          ? sql<OrderStatus>`IF(${orders.saleId} IS NULL AND ${orders.source} IN ('pos','web','whatsapp'), 'served', 'completed')`
          : input.to === "delivered"
            ? sql<OrderStatus>`IF(${orders.saleId} IS NULL, 'delivered', 'completed')`
            : input.to;
      const [result] = await db
        .update(orders)
        .set({ status: target, updatedAt: new Date() })
        .where(
          and(
            eq(orders.id, input.orderId),
            inArray(orders.status, allowedFrom[input.to]),
          ),
        );
      if (result.affectedRows === 0) {
        if (statusRank(ord.status) >= statusRank(input.to)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "This ticket already moved past that step — refresh the board",
          });
        }
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            ord.status === "completed" || ord.status === "cancelled"
              ? `This order is ${ord.status} — it can't move on the board`
              : "This ticket can't move that way",
        });
      }
      // Read back the real status — serving/delivering a paid ticket lands on completed.
      const [after] = await db
        .select({ status: orders.status })
        .from(orders)
        .where(eq(orders.id, input.orderId))
        .limit(1);
      const realStatus = after?.status ?? input.to;
      if (
        realStatus === "preparing" ||
        realStatus === "ready" ||
        realStatus === "delivering" ||
        realStatus === "delivered"
      ) {
        void notifyWhatsAppOrderStatus(db, { orderId: input.orderId, event: realStatus });
        void notifyInstagramOrderStatus(db, { orderId: input.orderId, event: realStatus });
      }
      return { ok: true as const, orderId: input.orderId, status: realStatus };
    }),

  /** Active rider accounts for the dispatch dropdown on the orders board. */
  riders: permProcedure("orders", "view").query(async () => {
    const db = getDb();
    const rows = await db
      .select({ id: users.id, name: users.name, staffCode: users.staffCode })
      .from(users)
      .where(and(eq(users.role, "rider"), eq(users.active, true)))
      .orderBy(asc(users.name));
    return rows;
  }),

  /**
   * Assign (or clear) the rider on an own-delivery order — dispatch power is
   * orders:manage. An assignment is an OFFER (v57): the rider must tap Accept
   * on their board before the food can go out. Clearing resets the handshake.
   */
  assignRider: permProcedure("orders", "manage")
    .input(
      z.object({
        orderId: z.number().int().positive(),
        riderId: z.number().int().positive().nullable(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const db = getDb();
      const [ord] = await db
        .select({
          id: orders.id,
          orderNo: orders.orderNo,
          status: orders.status,
          source: orders.source,
          fulfillment: orders.fulfillment,
        })
        .from(orders)
        .where(eq(orders.id, input.orderId))
        .limit(1);
      if (!ord) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Order not found" });
      }
      if (
        ord.fulfillment !== "delivery" ||
        (ord.source !== "web" && ord.source !== "whatsapp" && ord.source !== "instagram")
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Only own web/WhatsApp delivery orders can be assigned a rider",
        });
      }
      if (ord.status === "completed" || ord.status === "cancelled") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Order ${ord.orderNo} is ${ord.status} — rider can't be changed`,
        });
      }
      let riderName: string | null = null;
      if (input.riderId !== null) {
        const [rider] = await db
          .select({ id: users.id, name: users.name, role: users.role, active: users.active })
          .from(users)
          .where(eq(users.id, input.riderId))
          .limit(1);
        if (!rider || rider.role !== "rider" || !rider.active) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Pick an active rider account",
          });
        }
        riderName = rider.name;
      }
      await db
        .update(orders)
        .set({
          riderId: input.riderId,
          riderOfferStatus: input.riderId === null ? "none" : "offered",
          updatedAt: new Date(),
        })
        .where(eq(orders.id, input.orderId));
      void logEvent(db, {
        actor: ctx.staff,
        action: "orders.rider",
        entityType: "order",
        entityId: input.orderId,
        detail: input.riderId
          ? `${ord.orderNo} offered to rider ${riderName} — waiting for them to accept`
          : `${ord.orderNo} rider unassigned`,
      });
      return {
        ok: true as const,
        orderId: input.orderId,
        riderId: input.riderId,
        riderName,
        offerStatus: input.riderId === null ? ("none" as const) : ("offered" as const),
      };
    }),

  /**
   * Rider self-service: a rider moves ONLY their own assigned deliveries
   * ready → delivering → delivered. Role is checked in code (the rider role
   * has orders:view but never orders:manage in the permission matrix).
   */
  riderAdvance: permProcedure("orders", "view")
    .input(
      z.object({
        orderId: z.number().int().positive(),
        to: z.enum(["delivering", "delivered"]),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (ctx.staff.role !== "rider") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Only rider accounts use the rider buttons",
        });
      }
      const db = getDb();
      const [ord] = await db
        .select({
          id: orders.id,
          orderNo: orders.orderNo,
          status: orders.status,
          source: orders.source,
          fulfillment: orders.fulfillment,
          riderId: orders.riderId,
          riderOfferStatus: orders.riderOfferStatus,
        })
        .from(orders)
        .where(eq(orders.id, input.orderId))
        .limit(1);
      if (!ord) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Order not found" });
      }
      if (ord.riderId !== ctx.staff.sub) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "That delivery is assigned to another rider",
        });
      }
      if (
        ord.fulfillment !== "delivery" ||
        (ord.source !== "web" && ord.source !== "whatsapp" && ord.source !== "instagram")
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Rider steps only apply to own delivery orders",
        });
      }
      // The rider must have ACCEPTED the assignment before the food moves —
      // an offer they haven't answered yet can't start (v57 handshake).
      if (ord.riderOfferStatus !== "accepted") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Accept the delivery first — tap Accept on the assignment",
        });
      }
      const from = input.to === "delivering" ? "ready" : "delivering";
      const target =
        input.to === "delivered"
          ? sql<OrderStatus>`IF(${orders.saleId} IS NULL, 'delivered', 'completed')`
          : sql<OrderStatus>`'delivering'`;
      const [result] = await db
        .update(orders)
        .set({ status: target, updatedAt: new Date() })
        .where(and(eq(orders.id, input.orderId), eq(orders.status, from)));
      if (result.affectedRows === 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Order ${ord.orderNo} already moved — refresh your list`,
        });
      }
      const [after] = await db
        .select({ status: orders.status })
        .from(orders)
        .where(eq(orders.id, input.orderId))
        .limit(1);
      const realStatus = after?.status ?? input.to;
      if (realStatus === "delivering" || realStatus === "delivered") {
        void notifyWhatsAppOrderStatus(db, { orderId: input.orderId, event: realStatus });
        void notifyInstagramOrderStatus(db, { orderId: input.orderId, event: realStatus });
      }
      return { ok: true as const, orderId: input.orderId, status: realStatus };
    }),

  /**
   * The rider's "open pool" (v57): ready own-delivery orders with no rider
   * yet — riders see these and tap "Take this order" to send a REQUEST to
   * dispatch. They can never self-assign; staff approves from the board.
   */
  availableDeliveries: permProcedure("orders", "view").query(async ({ ctx }) => {
    if (ctx.staff.role !== "rider") return [];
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
        etaMinutes: orders.etaMinutes,
        createdAt: orders.createdAt,
        myRequest: sql<string | null>`(
          SELECT rr.status FROM rider_requests rr
          WHERE rr.order_id = ${orders.id} AND rr.rider_id = ${ctx.staff.sub}
            AND rr.status = 'pending' LIMIT 1
        )`.as("my_request"),
      })
      .from(orders)
      .where(
        and(
          eq(orders.status, "ready"),
          eq(orders.fulfillment, "delivery"),
          inArray(orders.source, ["web", "whatsapp", "instagram"]),
          isNull(orders.riderId),
        ),
      )
      .orderBy(asc(orders.createdAt))
      .limit(50);
    return rows.map((r) => ({
      ...r,
      requested: r.myRequest === "pending",
      createdAt: r.createdAt.toISOString(),
    }));
  }),

  /** Rider → dispatch: "I'd like to take this order" — a request, NOT an assignment. */
  requestDelivery: permProcedure("orders", "view")
    .input(z.object({ orderId: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      if (ctx.staff.role !== "rider") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Only rider accounts can request deliveries",
        });
      }
      const db = getDb();
      const [ord] = await db
        .select({
          id: orders.id,
          orderNo: orders.orderNo,
          status: orders.status,
          source: orders.source,
          fulfillment: orders.fulfillment,
          riderId: orders.riderId,
        })
        .from(orders)
        .where(eq(orders.id, input.orderId))
        .limit(1);
      if (!ord) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Order not found" });
      }
      if (
        ord.fulfillment !== "delivery" ||
        (ord.source !== "web" && ord.source !== "whatsapp" && ord.source !== "instagram")
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Requests only apply to own delivery orders",
        });
      }
      if (ord.status !== "ready") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Order ${ord.orderNo} is ${ord.status} — it must be ready before you can take it`,
        });
      }
      if (ord.riderId !== null) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "That order is already assigned — refresh your list",
        });
      }
      const [existing] = await db
        .select({ id: riderRequests.id })
        .from(riderRequests)
        .where(
          and(
            eq(riderRequests.orderId, input.orderId),
            eq(riderRequests.riderId, ctx.staff.sub),
            eq(riderRequests.status, "pending"),
          ),
        )
        .limit(1);
      if (existing) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "You already requested this delivery — wait for dispatch to approve",
        });
      }
      await db.insert(riderRequests).values({
        orderId: input.orderId,
        riderId: ctx.staff.sub,
      });
      void logEvent(db, {
        actor: ctx.staff,
        action: "orders.rider_request",
        entityType: "order",
        entityId: input.orderId,
        detail: `${ctx.staff.name} requested to take ${ord.orderNo}`,
      });
      return { ok: true as const, orderId: input.orderId };
    }),

  /** Dispatch inbox (v57): pending rider requests, newest first. */
  deliveryRequests: permProcedure("orders", "manage").query(async () => {
    const db = getDb();
    const rows = await db
      .select({
        id: riderRequests.id,
        orderId: riderRequests.orderId,
        riderId: riderRequests.riderId,
        riderName: sql<string | null>`(
          SELECT u.name FROM users u WHERE u.id = ${riderRequests.riderId} LIMIT 1
        )`.as("req_rider_name"),
        orderNo: orders.orderNo,
        deliveryZone: orders.deliveryZone,
        createdAt: riderRequests.createdAt,
      })
      .from(riderRequests)
      .innerJoin(orders, eq(orders.id, riderRequests.orderId))
      .where(eq(riderRequests.status, "pending"))
      .orderBy(desc(riderRequests.createdAt))
      .limit(100);
    return rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }));
  }),

  /**
   * Dispatch approves a rider's request (or one clicked from the board): the
   * order is OFFERED to that rider and every other pending request on it
   * auto-declines. The rider still has to Accept on their board.
   */
  approveRequest: permProcedure("orders", "manage")
    .input(z.object({ requestId: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      const db = getDb();
      const [req] = await db
        .select()
        .from(riderRequests)
        .where(eq(riderRequests.id, input.requestId))
        .limit(1);
      if (!req) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Request not found" });
      }
      if (req.status !== "pending") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "That request was already decided — refresh the board",
        });
      }
      const [ord] = await db
        .select({
          id: orders.id,
          orderNo: orders.orderNo,
          status: orders.status,
          riderId: orders.riderId,
        })
        .from(orders)
        .where(eq(orders.id, req.orderId))
        .limit(1);
      if (!ord) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Order not found" });
      }
      if (ord.riderId !== null) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `${ord.orderNo} already has a rider — clear the assignment first`,
        });
      }
      const [rider] = await db
        .select({ id: users.id, name: users.name, role: users.role, active: users.active })
        .from(users)
        .where(eq(users.id, req.riderId))
        .limit(1);
      if (!rider || rider.role !== "rider" || !rider.active) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "That rider account is no longer active",
        });
      }
      const now = new Date();
      await db.transaction(async (tx) => {
        // Conditional assign — another screen approving the same order loses.
        const [result] = await tx
          .update(orders)
          .set({ riderId: req.riderId, riderOfferStatus: "offered", updatedAt: now })
          .where(and(eq(orders.id, req.orderId), isNull(orders.riderId)));
        if (result.affectedRows === 0) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Another rider was assigned while you were approving — refresh",
          });
        }
        await tx
          .update(riderRequests)
          .set({ status: "approved", decidedAt: now, decidedById: ctx.staff.sub })
          .where(eq(riderRequests.id, req.id));
        // Everyone else who asked politely loses this round.
        await tx
          .update(riderRequests)
          .set({ status: "declined", decidedAt: now, decidedById: ctx.staff.sub })
          .where(
            and(
              eq(riderRequests.orderId, req.orderId),
              eq(riderRequests.status, "pending"),
            ),
          );
      });
      void logEvent(db, {
        actor: ctx.staff,
        action: "orders.rider_request",
        entityType: "order",
        entityId: req.orderId,
        detail: `${ord.orderNo} offered to ${rider.name} (their request approved)`,
      });
      return {
        ok: true as const,
        orderId: req.orderId,
        riderId: req.riderId,
        riderName: rider.name,
      };
    }),

  /** Dispatch declines a single rider request without approving anyone. */
  declineRequest: permProcedure("orders", "manage")
    .input(z.object({ requestId: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      const db = getDb();
      const [result] = await db
        .update(riderRequests)
        .set({ status: "declined", decidedAt: new Date(), decidedById: ctx.staff.sub })
        .where(
          and(eq(riderRequests.id, input.requestId), eq(riderRequests.status, "pending")),
        );
      if (result.affectedRows === 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "That request was already decided — refresh the board",
        });
      }
      return { ok: true as const, requestId: input.requestId };
    }),

  /**
   * The rider answers their assignment offer (v57): Accept locks them in and
   * unlocks the delivery buttons; Decline releases the order back to the
   * dispatch pool so another rider can take it.
   */
  respondToOffer: permProcedure("orders", "view")
    .input(
      z.object({
        orderId: z.number().int().positive(),
        accept: z.boolean(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (ctx.staff.role !== "rider") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Only rider accounts answer delivery offers",
        });
      }
      const db = getDb();
      const [ord] = await db
        .select({
          id: orders.id,
          orderNo: orders.orderNo,
          status: orders.status,
          riderId: orders.riderId,
          riderOfferStatus: orders.riderOfferStatus,
        })
        .from(orders)
        .where(eq(orders.id, input.orderId))
        .limit(1);
      if (!ord || ord.riderId !== ctx.staff.sub || ord.riderOfferStatus !== "offered") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "That offer is no longer yours — refresh your list",
        });
      }
      if (ord.status !== "ready") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `${ord.orderNo} is ${ord.status} — the offer has expired`,
        });
      }
      if (input.accept) {
        await db
          .update(orders)
          .set({ riderOfferStatus: "accepted", updatedAt: new Date() })
          .where(
            and(
              eq(orders.id, input.orderId),
              eq(orders.riderOfferStatus, "offered"),
            ),
          );
      } else {
        await db
          .update(orders)
          .set({ riderId: null, riderOfferStatus: "none", updatedAt: new Date() })
          .where(
            and(
              eq(orders.id, input.orderId),
              eq(orders.riderOfferStatus, "offered"),
            ),
          );
      }
      void logEvent(db, {
        actor: ctx.staff,
        action: "orders.rider_offer",
        entityType: "order",
        entityId: input.orderId,
        detail: input.accept
          ? `${ctx.staff.name} accepted ${ord.orderNo}`
          : `${ctx.staff.name} declined ${ord.orderNo} — back to the pool`,
      });
      return { ok: true as const, orderId: input.orderId, accepted: input.accept };
    }),

  /**
   * Live GPS share (v57): the rider's device posts its position while the
   * delivery is on the road; the customer tracking map polls it. Only the
   * assigned rider, only for their accepted delivery, coordinates are
   * rounded to ~10 m so the record stays a delivery trail, not a tracker.
   */
  updateLocation: permProcedure("orders", "view")
    .input(
      z.object({
        orderId: z.number().int().positive(),
        lat: z.number().min(-90).max(90),
        lng: z.number().min(-180).max(180),
        /** Device-reported speed in m/s (Geolocation coords.speed) — powers
         *  the live countdown on the tracking page (v58). Null = unknown. */
        speed: z.number().min(0).max(120).nullish(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (ctx.staff.role !== "rider") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Only rider accounts share delivery location",
        });
      }
      const db = getDb();
      const [result] = await db
        .update(orders)
        .set({
          riderLat: Math.round(input.lat * 10000) / 10000,
          riderLng: Math.round(input.lng * 10000) / 10000,
          riderLocAt: new Date(),
          riderSpeed:
            input.speed === null || input.speed === undefined
              ? null
              : Math.round(input.speed * 100) / 100,
        })
        .where(
          and(
            eq(orders.id, input.orderId),
            eq(orders.riderId, ctx.staff.sub),
            eq(orders.riderOfferStatus, "accepted"),
            inArray(orders.status, ["ready", "delivering"]),
          ),
        );
      if (result.affectedRows === 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Location only updates on your active accepted deliveries",
        });
      }
      return { ok: true as const };
    }),

  /**
   * Cancel an unpaid order — manager and above, with a reason. A paid order
   * is money: it must be returned through Sales History instead.
   */
  cancel: permProcedure("orders", "manage")
    .input(
      z.object({
        orderId: z.number().int().positive(),
        reason: z.string().trim().min(3).max(255),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const db = getDb();
      const [order] = await db
        .select()
        .from(orders)
        .where(eq(orders.id, input.orderId))
        .limit(1);
      if (!order) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Order not found" });
      }
      if (order.status === "cancelled") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "This order was already cancelled",
        });
      }
      if (order.status === "completed" || order.saleId !== null) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "This order is already paid — return the sale from Sales History instead",
        });
      }
      const [result] = await db
        .update(orders)
        .set({
          status: "cancelled",
          cancelledAt: new Date(),
          cancelledById: ctx.staff.sub,
          cancelReason: input.reason,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(orders.id, order.id),
            notInArray(orders.status, ["completed", "cancelled"]),
            isNull(orders.saleId),
          ),
        );
      if (result.affectedRows === 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "This order changed while you were cancelling — refresh the board",
        });
      }
      // Let a WhatsApp customer know their order was cancelled (best-effort).
      void notifyWhatsAppOrderStatus(db, {
        orderId: order.id,
        event: "cancelled",
        reason: input.reason,
      });
      void notifyInstagramOrderStatus(db, {
        orderId: order.id,
        event: "cancelled",
        reason: input.reason,
      });
      return { ok: true as const, orderId: order.id, orderNo: order.orderNo };
    }),

  // ──────────────────────────────────────────────────────────────────
  // v58 — bank-transfer receipts: the customer sends the proof photo into
  // the WhatsApp/Instagram chat; staff review it here and confirm (creates
  // the sale + ledger rows, marks the order paid, notifies the customer)
  // or reject (the customer is asked to re-send).
  // ──────────────────────────────────────────────────────────────────

  /** Receipt metadata for one order (images load separately, on tap). */
  orderReceipts: permProcedure("orders", "view")
    .input(z.object({ orderId: z.number().int().positive() }))
    .query(async ({ input }) => {
      const db = getDb();
      const rows = await db
        .select({
          id: paymentReceipts.id,
          channel: paymentReceipts.channel,
          mime: paymentReceipts.mime,
          bytes: paymentReceipts.bytes,
          status: paymentReceipts.status,
          createdAt: paymentReceipts.createdAt,
          reviewerName: sql<string | null>`(
            SELECT u.name FROM users u WHERE u.id = ${paymentReceipts.reviewedById} LIMIT 1
          )`.as("reviewer_name"),
        })
        .from(paymentReceipts)
        .where(eq(paymentReceipts.orderId, input.orderId))
        .orderBy(desc(paymentReceipts.id))
        .limit(20);
      return rows.map((r) => ({
        ...r,
        createdAt: r.createdAt.toISOString(),
      }));
    }),

  /** One receipt image as a data URL — loaded on demand ("View receipt"). */
  receiptImage: permProcedure("orders", "view")
    .input(z.object({ receiptId: z.number().int().positive() }))
    .query(async ({ input }) => {
      const db = getDb();
      const [row] = await db
        .select({ mime: paymentReceipts.mime, dataBase64: paymentReceipts.dataBase64 })
        .from(paymentReceipts)
        .where(eq(paymentReceipts.id, input.receiptId))
        .limit(1);
      if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Receipt not found" });
      return { mime: row.mime, dataUrl: `data:${row.mime};base64,${row.dataBase64}` };
    }),

  /**
   * "Confirm payment" on the order card: the receipt checked out, so the
   * order's bill is settled as a transfer sale (items snapshotted from the
   * order, ledger in-row, order.saleId linked, pending receipts confirmed)
   * and the customer is told in their chat. Idempotent — a second tap (or
   * two managers at once) returns the existing sale, never a duplicate.
   */
  confirmTransferPayment: permProcedure("orders", "manage")
    .input(z.object({ orderId: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      const db = getDb();
      const [order] = await db
        .select({
          id: orders.id,
          orderNo: orders.orderNo,
          paymentMethod: orders.paymentMethod,
          saleId: orders.saleId,
        })
        .from(orders)
        .where(eq(orders.id, input.orderId))
        .limit(1);
      if (!order) throw new TRPCError({ code: "NOT_FOUND", message: "Order not found" });
      if (order.paymentMethod !== "transfer") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Only bank-transfer orders are confirmed here",
        });
      }
      const result = await recordOrderPayment(db, {
        orderId: order.id,
        actorStaffId: ctx.staff.sub,
      });
      void logEvent(db, {
        actor: { sub: ctx.staff.sub, name: ctx.staff.name },
        action: "payment.transfer_confirmed",
        entityType: "order",
        entityId: order.id,
        detail: `${order.orderNo} marked paid by transfer — receipt ${result.receiptNo}${result.duplicate ? " (already confirmed)" : ""}`,
      });
      if (!result.duplicate) {
        void notifyTransferConfirmed(db, { orderId: order.id, receiptNo: result.receiptNo });
      }
      return {
        ok: true as const,
        orderId: order.id,
        orderNo: order.orderNo,
        saleId: result.saleId,
        receiptNo: result.receiptNo,
        duplicate: result.duplicate,
      };
    }),

  /** Receipt didn't check out — flag it and ask the customer to re-send. */
  rejectReceipt: permProcedure("orders", "manage")
    .input(
      z.object({
        receiptId: z.number().int().positive(),
        reason: z.string().trim().max(255).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const db = getDb();
      const [result] = await db
        .update(paymentReceipts)
        .set({ status: "rejected", reviewedById: ctx.staff.sub, reviewedAt: new Date() })
        .where(and(eq(paymentReceipts.id, input.receiptId), eq(paymentReceipts.status, "pending")));
      if (result.affectedRows === 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "That receipt was already reviewed — refresh the board",
        });
      }
      void logEvent(db, {
        actor: { sub: ctx.staff.sub, name: ctx.staff.name },
        action: "payment.receipt_rejected",
        entityType: "payment_receipt",
        entityId: input.receiptId,
        detail: input.reason ?? "Receipt rejected",
      });
      void notifyReceiptRejected(db, { receiptId: input.receiptId, reason: input.reason });
      return { ok: true as const, receiptId: input.receiptId };
    }),

  /**
   * Claim partner tickets for kitchen printing. Each id is claimed with a
   * conditional UPDATE (kitchen_printed_at IS NULL, partner sources only) so
   * when several board screens poll at once, exactly one prints each ticket.
   * Returns the ids THIS caller claimed — print only those.
   */
  markTicketsPrinted: permProcedure("orders", "manage")
    .input(z.object({ orderIds: z.array(z.number().int().positive()).min(1).max(20) }))
    .mutation(async ({ input }) => {
      const db = getDb();
      const claimed: number[] = [];
      for (const id of input.orderIds) {
        const [result] = await db
          .update(orders)
          .set({ kitchenPrintedAt: new Date() })
          .where(
            and(
              eq(orders.id, id),
              isNull(orders.kitchenPrintedAt),
              notInArray(orders.source, ["pos"]),
            ),
          );
        if (result.affectedRows === 1) claimed.push(id);
      }
      return { ok: true as const, claimed };
    }),
});

/** Shared so sales.ts can mark an order paid inside the same transaction. */
export const orderPaidGuard = and(
  isNull(orders.saleId),
  notInArray(orders.status, ["completed", "cancelled"]),
);

import { relations } from "drizzle-orm";
import {
  bigint,
  boolean,
  date,
  double,
  index,
  int,
  mediumtext,
  mysqlEnum,
  mysqlTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from "drizzle-orm/mysql-core";
import { STAFF_ROLES } from "../contracts/roles";

// ---------------------------------------------------------------------------
// Staff
// ---------------------------------------------------------------------------

export const users = mysqlTable("users", {
  id: serial("id").primaryKey(),
  staffCode: varchar("staff_code", { length: 20 }).notNull().unique(),
  name: varchar("name", { length: 120 }).notNull(),
  username: varchar("username", { length: 60 }).notNull().unique(),
  secretHash: varchar("secret_hash", { length: 120 }).notNull(),
  role: mysqlEnum("role", STAFF_ROLES).notNull().default("sales"),
  active: boolean("active").notNull().default(true),
  // ── Full staff profile (all optional — filled in by management) ──
  phone: varchar("phone", { length: 40 }),
  email: varchar("email", { length: 120 }),
  /** "male" | "female" | "other" (plain varchar — no enum migration pain) */
  gender: varchar("gender", { length: 10 }),
  /** YYYY-MM-DD */
  dateOfBirth: date("date_of_birth", { mode: "string" }),
  address: varchar("address", { length: 255 }),
  stateOfOrigin: varchar("state_of_origin", { length: 60 }),
  /** YYYY-MM-DD — first day on the job */
  employmentDate: date("employment_date", { mode: "string" }),
  guarantorName: varchar("guarantor_name", { length: 120 }),
  guarantorPhone: varchar("guarantor_phone", { length: 40 }),
  guarantorAddress: varchar("guarantor_address", { length: 255 }),
  nextOfKinName: varchar("next_of_kin_name", { length: 120 }),
  nextOfKinPhone: varchar("next_of_kin_phone", { length: 40 }),
  bankName: varchar("bank_name", { length: 80 }),
  bankAccountNumber: varchar("bank_account_number", { length: 20 }),
  /** Monthly gross salary in kobo — the salary structure payroll runs start from. */
  salaryKobo: int("salary_kobo"),
  salaryNote: varchar("salary_note", { length: 255 }),
  /** National Identification Number (v58) — 11-digit NIMC identity number. */
  nin: varchar("nin", { length: 20 }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
});

export type User = typeof users.$inferSelect;

// ---------------------------------------------------------------------------
// Menu
// Money is stored as integer KOBO (₦1 = 100 kobo) so totals are always exact.
// ---------------------------------------------------------------------------

export const categories = mysqlTable("categories", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 80 }).notNull(),
  sortOrder: int("sort_order").notNull().default(0),
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const menuItems = mysqlTable("menu_items", {
  id: serial("id").primaryKey(),
  categoryId: bigint("category_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => categories.id),
  name: varchar("name", { length: 120 }).notNull(),
  description: varchar("description", { length: 500 }),
  priceKobo: int("price_kobo").notNull(),
  available: boolean("available").notNull().default(true),
  sortOrder: int("sort_order").notNull().default(0),
  imageUrl: varchar("image_url", { length: 500 }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
});

export const modifierGroups = mysqlTable("modifier_groups", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 80 }).notNull(),
  selectionType: mysqlEnum("selection_type", ["single", "multi"])
    .notNull()
    .default("single"),
  required: boolean("required").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const modifierOptions = mysqlTable("modifier_options", {
  id: serial("id").primaryKey(),
  groupId: bigint("group_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => modifierGroups.id),
  name: varchar("name", { length: 80 }).notNull(),
  priceDeltaKobo: int("price_delta_kobo").notNull().default(0),
  active: boolean("active").notNull().default(true),
});

export const itemModifierGroups = mysqlTable("item_modifier_groups", {
  id: serial("id").primaryKey(),
  itemId: bigint("item_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => menuItems.id),
  groupId: bigint("group_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => modifierGroups.id),
  sortOrder: int("sort_order").notNull().default(0),
});

// ---------------------------------------------------------------------------
// Relations (powers the db.query.* relational API)
// ---------------------------------------------------------------------------

export const categoriesRelations = relations(categories, ({ many }) => ({
  items: many(menuItems),
}));

export const menuItemsRelations = relations(menuItems, ({ one, many }) => ({
  category: one(categories, {
    fields: [menuItems.categoryId],
    references: [categories.id],
  }),
  modifierLinks: many(itemModifierGroups),
}));

export const modifierGroupsRelations = relations(
  modifierGroups,
  ({ many }) => ({
    options: many(modifierOptions),
    itemLinks: many(itemModifierGroups),
  }),
);

export const modifierOptionsRelations = relations(
  modifierOptions,
  ({ one }) => ({
    group: one(modifierGroups, {
      fields: [modifierOptions.groupId],
      references: [modifierGroups.id],
    }),
  }),
);

export const itemModifierGroupsRelations = relations(
  itemModifierGroups,
  ({ one }) => ({
    item: one(menuItems, {
      fields: [itemModifierGroups.itemId],
      references: [menuItems.id],
    }),
    group: one(modifierGroups, {
      fields: [itemModifierGroups.groupId],
      references: [modifierGroups.id],
    }),
  }),
);

export type Category = typeof categories.$inferSelect;
export type MenuItem = typeof menuItems.$inferSelect;
export type ModifierGroup = typeof modifierGroups.$inferSelect;
export type ModifierOption = typeof modifierOptions.$inferSelect;

// ---------------------------------------------------------------------------
// Customers — regulars + credit tabs. The balance is maintained
// transactionally: credit sales raise it, repayments lower it, and
// conditional UPDATEs keep it from ever going negative.
// ---------------------------------------------------------------------------

export const customers = mysqlTable("customers", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 120 }).notNull(),
  /** Optional but unique when present — MySQL allows multiple NULLs. */
  phone: varchar("phone", { length: 40 }).unique(),
  notes: varchar("notes", { length: 255 }),
  // ── Full customer profile (all optional) ──
  email: varchar("email", { length: 120 }),
  /** "male" | "female" | "other" */
  gender: varchar("gender", { length: 10 }),
  /** YYYY-MM-DD */
  dateOfBirth: date("date_of_birth", { mode: "string" }),
  address: varchar("address", { length: 255 }),
  city: varchar("city", { length: 60 }),
  state: varchar("state", { length: 60 }),
  alternatePhone: varchar("alternate_phone", { length: 40 }),
  occupation: varchar("occupation", { length: 80 }),
  guarantorName: varchar("guarantor_name", { length: 120 }),
  guarantorPhone: varchar("guarantor_phone", { length: 40 }),
  /** How they found us — walk-in, referral, social media, … */
  referralSource: varchar("referral_source", { length: 80 }),
  /** Outstanding credit in kobo (goods taken, not yet paid for). */
  creditBalanceKobo: int("credit_balance_kobo").notNull().default(0),
  // ── Self-service account credentials (v49) — phone OTP stays available ──
  /** scrypt hash for email+password sign-in; null = password never set. */
  passwordHash: varchar("password_hash", { length: 255 }),
  /** Google account subject — stable id from the ID token (unique). */
  googleSub: varchar("google_sub", { length: 64 }).unique(),
  active: boolean("active").notNull().default(true),
  createdById: bigint("created_by_id", { mode: "number", unsigned: true }).references(
    () => users.id,
  ),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

/** A repayment against a customer's credit balance. */
export const customerPayments = mysqlTable("customer_payments", {
  id: serial("id").primaryKey(),
  customerId: bigint("customer_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => customers.id),
  amountKobo: int("amount_kobo").notNull(),
  method: mysqlEnum("method", ["cash", "bank_pos", "transfer"]).notNull(),
  reference: varchar("reference", { length: 120 }),
  note: varchar("note", { length: 255 }),
  receivedById: bigint("received_by_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => users.id),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export type Customer = typeof customers.$inferSelect;
export type CustomerPayment = typeof customerPayments.$inferSelect;

/**
 * Saved delivery addresses (v45 / Phase 6) — a signed-in customer's address
 * book. `area` is the free-text part of town used to pre-select a delivery
 * zone; the full address goes on the order and the kitchen ticket.
 */
export const customerAddresses = mysqlTable(
  "customer_addresses",
  {
    id: serial("id").primaryKey(),
    customerId: bigint("customer_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => customers.id),
    /** "Home", "Office" — customer's own short label. */
    label: varchar("label", { length: 40 }).notNull().default("Home"),
    address: varchar("address", { length: 255 }).notNull(),
    area: varchar("area", { length: 80 }),
    /** Map pin picked by the customer (v49) — helps the rider find the door. */
    lat: double("lat"),
    lng: double("lng"),
    /** Rider notes — "call when you arrive", gate code, landmark… */
    notes: varchar("notes", { length: 255 }),
    /** The customer's preferred address — preselected at checkout. */
    isDefault: boolean("is_default").notNull().default(false),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [index("customer_addresses_customer_idx").on(table.customerId)],
);

export type CustomerAddress = typeof customerAddresses.$inferSelect;

// ---------------------------------------------------------------------------
// Stock — ingredients & supplies. Quantities are integer MILLI-UNITS
// (1 unit = 1000) so 2.5 kg stays exact without float errors. Every change
// is a movement row with the staff member who recorded it.
// ---------------------------------------------------------------------------

export const stockItems = mysqlTable("stock_items", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 120 }).notNull(),
  /** Display unit: kg, L, pack, bottle, pcs, crate… */
  unit: varchar("unit", { length: 20 }).notNull(),
  /** Current quantity × 1000. */
  quantityMilli: int("quantity_milli").notNull().default(0),
  /** Low-stock warning threshold × 1000 (null = no warning). */
  lowStockAtMilli: int("low_stock_at_milli"),
  /** Last known cost per unit, informational (kobo). */
  costPerUnitKobo: int("cost_per_unit_kobo"),
  active: boolean("active").notNull().default(true),
  createdById: bigint("created_by_id", { mode: "number", unsigned: true }).references(
    () => users.id,
  ),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const stockMovements = mysqlTable("stock_movements", {
  id: serial("id").primaryKey(),
  itemId: bigint("item_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => stockItems.id),
  /** restock +, usage −, waste −, adjustment ± (manager only). */
  type: mysqlEnum("type", ["restock", "usage", "waste", "adjustment"]).notNull(),
  /** Signed quantity change × 1000. */
  deltaMilli: int("delta_milli").notNull(),
  /** Quantity after this movement × 1000 (audit snapshot). */
  balanceAfterMilli: int("balance_after_milli").notNull(),
  /** Restock cost, informational for now — feeds expenses in a later step. */
  totalCostKobo: int("total_cost_kobo"),
  /** Unit cost (kobo per unit) snapshot at movement time — powers COGS. */
  unitCostKobo: int("unit_cost_kobo"),
  note: varchar("note", { length: 255 }),
  staffId: bigint("staff_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => users.id),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export type StockItem = typeof stockItems.$inferSelect;
export type StockMovement = typeof stockMovements.$inferSelect;

// ---------------------------------------------------------------------------
// Sales — line prices/modifiers are SNAPSHOTS: editing the menu later never
// rewrites history. Money stays in integer kobo.
// ---------------------------------------------------------------------------

export const sales = mysqlTable("sales", {
  id: serial("id").primaryKey(),
  receiptNo: varchar("receipt_no", { length: 20 }).notNull().unique(),
  staffId: bigint("staff_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => users.id),
  subtotalKobo: int("subtotal_kobo").notNull(),
  discountKobo: int("discount_kobo").notNull().default(0),
  /** Delivery fee on own-delivery order payments (v45) — revenue, not an item. */
  deliveryFeeKobo: int("delivery_fee_kobo").notNull().default(0),
  totalKobo: int("total_kobo").notNull(),
  status: mysqlEnum("status", ["completed", "held", "returned"])
    .notNull()
    .default("completed"),
  /**
   * Idempotency key from the selling device (offline outbox). A retried sync
   * carries the same ref, so the server returns the existing sale instead of
   * recording a duplicate.
   */
  clientRef: varchar("client_ref", { length: 64 }).unique(),
  /** Business date of the sale — usually now, but manager+ can backdate. */
  soldAt: timestamp("sold_at").notNull().defaultNow(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  /** Return metadata — set together when a finished sale is returned (manager+). */
  returnedAt: timestamp("returned_at"),
  returnedById: bigint("returned_by_id", { mode: "number", unsigned: true }).references(
    () => users.id,
  ),
  returnReason: varchar("return_reason", { length: 255 }),
  /** Customer attached to this sale (regulars + credit tabs). */
  customerId: bigint("customer_id", { mode: "number", unsigned: true }).references(
    () => customers.id,
  ),
  /** Part of the total left unpaid on the customer's credit tab. Requires
   *  customerId; 0 for fully-paid sales. */
  creditKobo: int("credit_kobo").notNull().default(0),
});

export const saleItems = mysqlTable("sale_items", {
  id: serial("id").primaryKey(),
  saleId: bigint("sale_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => sales.id),
  /** Kept for analytics; nullable so deleting a menu item keeps history. */
  itemId: bigint("item_id", { mode: "number", unsigned: true }).references(
    () => menuItems.id,
  ),
  itemName: varchar("item_name", { length: 120 }).notNull(),
  unitPriceKobo: int("unit_price_kobo").notNull(),
  /** JSON snapshot: [{group, option, priceDeltaKobo}] */
  modifiersJson: varchar("modifiers_json", { length: 2000 }),
  quantity: int("quantity").notNull(),
  lineTotalKobo: int("line_total_kobo").notNull(),
});

/**
 * Physical bank POS terminals (card machines) registered by a manager.
 * Cashiers pick one on every bank_pos payment so card money can be
 * reconciled per terminal at the end of the day.
 */
export const bankPosTerminals = mysqlTable("bank_pos_terminals", {
  id: serial("id").primaryKey(),
  /** Staff-facing name, e.g. "Counter 1 — Moniepoint". */
  name: varchar("name", { length: 64 }).notNull(),
  /** Bank / fintech provider (GTB, Moniepoint, OPay, …), informational. */
  provider: varchar("provider", { length: 64 }),
  /** The bank's own terminal ID (TID), informational. */
  terminalCode: varchar("terminal_code", { length: 64 }),
  active: boolean("active").notNull().default(true),
  notes: varchar("notes", { length: 255 }),
  createdById: bigint("created_by_id", { mode: "number", unsigned: true }).references(
    () => users.id,
  ),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export type BankPosTerminal = typeof bankPosTerminals.$inferSelect;

export const salePayments = mysqlTable("sale_payments", {
  id: serial("id").primaryKey(),
  saleId: bigint("sale_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => sales.id),
  method: mysqlEnum("method", ["cash", "bank_pos", "transfer"]).notNull(),
  amountKobo: int("amount_kobo").notNull(),
  reference: varchar("reference", { length: 120 }),
  /** Which physical terminal took a bank_pos payment (optional). */
  terminalId: bigint("terminal_id", { mode: "number", unsigned: true }).references(
    () => bankPosTerminals.id,
  ),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const salesRelations = relations(sales, ({ one, many }) => ({
  staff: one(users, { fields: [sales.staffId], references: [users.id] }),
  customer: one(customers, {
    fields: [sales.customerId],
    references: [customers.id],
  }),
  items: many(saleItems),
  payments: many(salePayments),
}));

export const customersRelations = relations(customers, ({ many }) => ({
  payments: many(customerPayments),
  sales: many(sales),
}));

export const customerPaymentsRelations = relations(customerPayments, ({ one }) => ({
  customer: one(customers, {
    fields: [customerPayments.customerId],
    references: [customers.id],
  }),
  receivedBy: one(users, {
    fields: [customerPayments.receivedById],
    references: [users.id],
  }),
}));

export const stockItemsRelations = relations(stockItems, ({ many }) => ({
  movements: many(stockMovements),
}));

export const stockMovementsRelations = relations(stockMovements, ({ one }) => ({
  item: one(stockItems, {
    fields: [stockMovements.itemId],
    references: [stockItems.id],
  }),
  staff: one(users, {
    fields: [stockMovements.staffId],
    references: [users.id],
  }),
}));

export const saleItemsRelations = relations(saleItems, ({ one }) => ({
  sale: one(sales, { fields: [saleItems.saleId], references: [sales.id] }),
  item: one(menuItems, {
    fields: [saleItems.itemId],
    references: [menuItems.id],
  }),
}));

export const salePaymentsRelations = relations(salePayments, ({ one }) => ({
  sale: one(sales, { fields: [salePayments.saleId], references: [sales.id] }),
  terminal: one(bankPosTerminals, {
    fields: [salePayments.terminalId],
    references: [bankPosTerminals.id],
  }),
}));

export type Sale = typeof sales.$inferSelect;
export type SaleItem = typeof saleItems.$inferSelect;
export type SalePayment = typeof salePayments.$inferSelect;

/**
 * Delivery-partner webhook connections (Glovo / Chowdeck). Each connection
 * owns a secret token the partner sends as x-rbk-webhook-token; the token is
 * generated on create/rotate and shown to staff exactly once. Manager+ only.
 */
export const partnerConnections = mysqlTable("partner_connections", {
  id: serial("id").primaryKey(),
  provider: mysqlEnum("provider", ["glovo", "chowdeck"]).notNull(),
  /** Staff-facing name, e.g. "Glovo — Lekki store". */
  name: varchar("name", { length: 64 }).notNull(),
  /** Bearer-style secret compared on every webhook call. */
  token: varchar("token", { length: 80 }).notNull().unique(),
  /** Partner-side store/branch reference (optional, informational). */
  storeRef: varchar("store_ref", { length: 64 }),
  /**
   * Commission the partner deducts before settling us, in BASIS POINTS
   * (2000 = 20.00%). Settlement invoices snapshot it at creation time.
   */
  commissionBps: int("commission_bps").notNull().default(0),
  active: boolean("active").notNull().default(true),
  createdById: bigint("created_by_id", { mode: "number", unsigned: true }).references(
    () => users.id,
  ),
  lastOrderAt: timestamp("last_order_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export type PartnerConnection = typeof partnerConnections.$inferSelect;

// ---------------------------------------------------------------------------
// Delivery-partner settlements
//
// Partner orders (Glovo / Chowdeck) are RECEIVABLES: the partner collects the
// customer's money and pays us in batches, minus commission. A settlement
// invoice accumulates completed partner orders; marking the invoice paid
// posts each order as a dated sale (transfer method, reference = invoice no),
// books the commission as an expense, and marks every order settled.
// ---------------------------------------------------------------------------

export const settlementInvoices = mysqlTable("settlement_invoices", {
  id: serial("id").primaryKey(),
  invoiceNo: varchar("invoice_no", { length: 20 }).notNull().unique(),
  partnerConnectionId: bigint("partner_connection_id", {
    mode: "number",
    unsigned: true,
  })
    .notNull()
    .references(() => partnerConnections.id),
  /** Snapshots — the printed invoice stays true even if the connection is
   *  renamed or its commission rate changes later. */
  partnerName: varchar("partner_name", { length: 64 }).notNull(),
  provider: mysqlEnum("provider", ["glovo", "chowdeck"]).notNull(),
  status: mysqlEnum("status", ["open", "paid", "cancelled"])
    .notNull()
    .default("open"),
  orderCount: int("order_count").notNull(),
  grossKobo: int("gross_kobo").notNull(),
  /** Commission rate applied, basis points (2000 = 20.00%). */
  commissionBps: int("commission_bps").notNull().default(0),
  commissionKobo: int("commission_kobo").notNull().default(0),
  /** What the partner actually owes us: gross − commission. */
  netKobo: int("net_kobo").notNull(),
  /** Oldest / newest order covered by the invoice. */
  periodFrom: timestamp("period_from").notNull(),
  periodTo: timestamp("period_to").notNull(),
  note: varchar("note", { length: 255 }),
  createdById: bigint("created_by_id", { mode: "number", unsigned: true }).references(
    () => users.id,
  ),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  // ------------------------------------------------------ payment metadata
  paidAt: timestamp("paid_at"),
  paidById: bigint("paid_by_id", { mode: "number", unsigned: true }).references(
    () => users.id,
  ),
  paymentMethod: mysqlEnum("payment_method", ["cash", "bank_pos", "transfer"]),
  paymentReference: varchar("payment_reference", { length: 120 }),
  /** Sale id of the commission expense booked on payment (traceability). */
  commissionExpenseId: bigint("commission_expense_id", {
    mode: "number",
    unsigned: true,
  }),
  // ------------------------------------------------------ cancel metadata
  cancelledAt: timestamp("cancelled_at"),
  cancelledById: bigint("cancelled_by_id", {
    mode: "number",
    unsigned: true,
  }).references(() => users.id),
  cancelReason: varchar("cancel_reason", { length: 255 }),
});

/**
 * Invoice ↔ order join. An order may sit on at most one OPEN or PAID invoice
 * (enforced inside the creation transaction); cancelled invoices keep their
 * rows for history but release the orders for re-invoicing.
 */
export const settlementInvoiceOrders = mysqlTable(
  "settlement_invoice_orders",
  {
    id: serial("id").primaryKey(),
    invoiceId: bigint("invoice_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => settlementInvoices.id),
    orderId: bigint("order_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => orders.id),
  },
  (table) => [
    uniqueIndex("sio_invoice_order_unique").on(table.invoiceId, table.orderId),
    // The settlement register probes "is this order on a live invoice?" by
    // order id — the unique index above leads with invoice_id and can't help.
    index("sio_order_idx").on(table.orderId),
  ],
);

export const settlementInvoicesRelations = relations(
  settlementInvoices,
  ({ one, many }) => ({
    partnerConnection: one(partnerConnections, {
      fields: [settlementInvoices.partnerConnectionId],
      references: [partnerConnections.id],
    }),
    createdBy: one(users, {
      fields: [settlementInvoices.createdById],
      references: [users.id],
    }),
    orders: many(settlementInvoiceOrders),
  }),
);

export const settlementInvoiceOrdersRelations = relations(
  settlementInvoiceOrders,
  ({ one }) => ({
    invoice: one(settlementInvoices, {
      fields: [settlementInvoiceOrders.invoiceId],
      references: [settlementInvoices.id],
    }),
    order: one(orders, {
      fields: [settlementInvoiceOrders.orderId],
      references: [orders.id],
    }),
  }),
);

export type SettlementInvoice = typeof settlementInvoices.$inferSelect;

/**
 * Kitchen orders — taken by waiters/cashiers before payment, or ingested from
 * a delivery partner (Glovo / Chowdeck webhook). The kitchen works the ticket
 * (placed → preparing → ready → served); paying links the order to a sale
 * (status completed). Paying an order always charges the STORED order lines —
 * the board total and the receipt total can never diverge, and partner prices
 * (what the customer already paid) are preserved exactly.
 */
export const orders = mysqlTable(
  "orders",
  {
    id: serial("id").primaryKey(),
    orderNo: varchar("order_no", { length: 20 }).notNull().unique(),
    status: mysqlEnum("status", [
      "placed",
      "preparing",
      "ready",
      "delivering",
      "delivered",
      "served",
      "completed",
      "cancelled",
    ])
      .notNull()
      .default("placed"),
    /** Table number, customer name or pickup tag — kitchen needs to know. */
    label: varchar("label", { length: 64 }).notNull(),
    notes: varchar("notes", { length: 500 }),
    /** Null for partner-ingested orders (no staff member took them). */
    staffId: bigint("staff_id", { mode: "number", unsigned: true }).references(
      () => users.id,
    ),
    /** Set when the order is paid — one order, at most one sale. */
    saleId: bigint("sale_id", { mode: "number", unsigned: true }).references(
      () => sales.id,
    ),
    totalKobo: int("total_kobo").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
    /** Cancel metadata — set together (manager+ only). */
    cancelledAt: timestamp("cancelled_at"),
    cancelledById: bigint("cancelled_by_id", {
      mode: "number",
      unsigned: true,
    }).references(() => users.id),
    cancelReason: varchar("cancel_reason", { length: 255 }),
    // --------------------------------------------------- delivery partner
    /** Where this order came from. "pos" = taken on a till. */
    source: mysqlEnum("source", [
      "pos",
      "glovo",
      "chowdeck",
      "web",
      "whatsapp",
      "instagram",
    ])
      .notNull()
      .default("pos"),
    /** Partner's own order id — unique per source, makes webhooks idempotent.
     *  Web orders store the client idempotency key here (same guarantee). */
    externalId: varchar("external_id", { length: 64 }),
    partnerConnectionId: bigint("partner_connection_id", {
      mode: "number",
      unsigned: true,
    }).references(() => partnerConnections.id),
    customerName: varchar("customer_name", { length: 120 }),
    customerPhone: varchar("customer_phone", { length: 40 }),
    /** Instagram-scoped sender id for bot orders — lets us message the
     *  customer back long after their chat session expired (v54). */
    customerInstagramSid: varchar("customer_instagram_sid", { length: 40 }),
    deliveryAddress: varchar("delivery_address", { length: 255 }),
    // ------------------------------------- own delivery (v45 / Phase 6)
    /** How the food reaches the customer (partner orders backfilled to delivery). */
    fulfillment: mysqlEnum("fulfillment", ["pickup", "delivery"])
      .notNull()
      .default("pickup"),
    /** Zone name snapshot at order time (zones are editable in settings). */
    deliveryZone: varchar("delivery_zone", { length: 60 }),
    /** Fee baked into total_kobo — reconciliation lives in reports. */
    deliveryFeeKobo: int("delivery_fee_kobo").notNull().default(0),
    /** Link to the saved address the customer picked, when logged in. */
    deliveryAddressId: bigint("delivery_address_id", {
      mode: "number",
      unsigned: true,
    }).references(() => customerAddresses.id),
    /** Assigned rider (role 'rider') — null until dispatch assigns one. */
    riderId: bigint("rider_id", { mode: "number", unsigned: true }).references(
      () => users.id,
    ),
    /**
     * Rider dispatch handshake (v57): an assigned rider only counts once they
     * ACCEPT — "offered" waits for their tap, "declined" sends the order back
     * to the pool. Pickup/partner orders stay "none".
     */
    riderOfferStatus: mysqlEnum("rider_offer_status", [
      "none",
      "offered",
      "accepted",
      "declined",
    ])
      .notNull()
      .default("none"),
    /** Rider's live GPS fix while delivering — the tracking page map polls this. */
    riderLat: double("rider_lat"),
    riderLng: double("rider_lng"),
    riderLocAt: timestamp("rider_loc_at"),
    /** Device-reported speed (m/s) from the rider's last GPS fix (v58) —
     *  powers the live speed-based countdown on the tracking page. */
    riderSpeed: double("rider_speed"),
    /** Point estimate (prep + zone travel) snapshotted at order time (v57). */
    etaMinutes: int("eta_minutes"),
    /**
     * How the customer settles the bill (v58): "handover" = pay the rider /
     * at pickup, "transfer" = manual bank transfer confirmed by staff against
     * a receipt image, "online" = Paystack auto-settled. Informational — the
     * truth is sale_id (set = paid).
     */
    paymentMethod: mysqlEnum("payment_method", ["handover", "transfer", "online"])
      .notNull()
      .default("handover"),
    /** Claimed by the first board screen that printed the kitchen ticket. */
    kitchenPrintedAt: timestamp("kitchen_printed_at"),
  },
  (table) => [
    // NULL external_id rows (counter orders) never collide in MySQL uniques.
    uniqueIndex("orders_source_external_unique").on(table.source, table.externalId),
    index("orders_rider_idx").on(table.riderId),
  ],
);

export const orderItems = mysqlTable("order_items", {
  id: serial("id").primaryKey(),
  orderId: bigint("order_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => orders.id),
  /** Kept for analytics; nullable so deleting a menu item keeps history. */
  itemId: bigint("item_id", { mode: "number", unsigned: true }).references(
    () => menuItems.id,
  ),
  itemName: varchar("item_name", { length: 120 }).notNull(),
  unitPriceKobo: int("unit_price_kobo").notNull(),
  /** JSON snapshot: [{group, option, priceDeltaKobo}] */
  modifiersJson: varchar("modifiers_json", { length: 2000 }),
  quantity: int("quantity").notNull(),
  lineTotalKobo: int("line_total_kobo").notNull(),
});

export const ordersRelations = relations(orders, ({ one, many }) => ({
  staff: one(users, { fields: [orders.staffId], references: [users.id] }),
  sale: one(sales, { fields: [orders.saleId], references: [sales.id] }),
  partnerConnection: one(partnerConnections, {
    fields: [orders.partnerConnectionId],
    references: [partnerConnections.id],
  }),
  items: many(orderItems),
  riderRequests: many(riderRequests),
}));

// ---------------------------------------------------------------------------
// Rider dispatch requests (v57) — a rider taps "Take this order" on a ready
// delivery; staff approves one (the rest auto-decline) or assigns directly.
// The rider then accepts the offer before the food leaves the kitchen.
// ---------------------------------------------------------------------------
export const riderRequests = mysqlTable(
  "rider_requests",
  {
    id: serial("id").primaryKey(),
    orderId: bigint("order_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => orders.id),
    riderId: bigint("rider_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => users.id),
    status: mysqlEnum("status", ["pending", "approved", "declined", "withdrawn"])
      .notNull()
      .default("pending"),
    decidedById: bigint("decided_by_id", { mode: "number", unsigned: true }).references(
      () => users.id,
    ),
    decidedAt: timestamp("decided_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [
    index("rr_order_status_idx").on(table.orderId, table.status),
    index("rr_rider_idx").on(table.riderId, table.status),
  ],
);

export const riderRequestsRelations = relations(riderRequests, ({ one }) => ({
  order: one(orders, { fields: [riderRequests.orderId], references: [orders.id] }),
  rider: one(users, { fields: [riderRequests.riderId], references: [users.id] }),
  decidedBy: one(users, {
    fields: [riderRequests.decidedById],
    references: [users.id],
  }),
}));

export type RiderRequest = typeof riderRequests.$inferSelect;

export const orderItemsRelations = relations(orderItems, ({ one }) => ({
  order: one(orders, { fields: [orderItems.orderId], references: [orders.id] }),
  item: one(menuItems, {
    fields: [orderItems.itemId],
    references: [menuItems.id],
  }),
}));

export type Order = typeof orders.$inferSelect;
export type OrderItem = typeof orderItems.$inferSelect;

// ---------------------------------------------------------------------------
// Attendance — one open shift per staff member (enforced in a transaction
// that locks the user row; MySQL has no partial unique indexes).
// ---------------------------------------------------------------------------

export const attendanceRecords = mysqlTable("attendance_records", {
  id: serial("id").primaryKey(),
  userId: bigint("user_id", { mode: "number", unsigned: true })
    .notNull()
    .references(() => users.id),
  clockInAt: timestamp("clock_in_at").notNull(),
  clockOutAt: timestamp("clock_out_at"),
  clockInNote: varchar("clock_in_note", { length: 255 }),
  clockOutNote: varchar("clock_out_note", { length: 255 }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const attendanceRecordsRelations = relations(attendanceRecords, ({ one }) => ({
  user: one(users, { fields: [attendanceRecords.userId], references: [users.id] }),
}));

export type AttendanceRecord = typeof attendanceRecords.$inferSelect;

// ---- Step 17: expenses & cash drawer ----
export const expenses = mysqlTable("expenses", {
  id: serial("id").primaryKey(),
  category: mysqlEnum("category", ["supplies", "utilities", "wages", "rent", "transport", "equipment", "other"]).notNull(),
  amountKobo: int("amount_kobo").notNull(),
  note: varchar("note", { length: 500 }).notNull(),
  method: mysqlEnum("method", ["cash", "bank_pos", "transfer"]).notNull(),
  staffId: bigint("staff_id", { mode: "number", unsigned: true }).notNull().references(() => users.id),
  expenseAt: timestamp("expense_at").notNull().defaultNow(),
  /** Approval workflow: only "approved" expenses hit the drawer/reports. */
  status: mysqlEnum("status", ["pending", "approved", "rejected"]).notNull().default("approved"),
  decidedById: bigint("decided_by_id", { mode: "number", unsigned: true }).references(() => users.id),
  decidedAt: timestamp("decided_at"),
  rejectReason: varchar("reject_reason", { length: 255 }),
  voidedAt: timestamp("voided_at"),
  voidedById: bigint("voided_by_id", { mode: "number", unsigned: true }).references(() => users.id),
  voidReason: varchar("void_reason", { length: 255 }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const drawerCounts = mysqlTable("drawer_counts", {
  id: serial("id").primaryKey(),
  countedKobo: int("counted_kobo").notNull(),
  expectedKobo: int("expected_kobo").notNull(),
  note: varchar("note", { length: 255 }),
  countedById: bigint("counted_by_id", { mode: "number", unsigned: true }).notNull().references(() => users.id),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const expensesRelations = relations(expenses, ({ one }) => ({
  staff: one(users, { fields: [expenses.staffId], references: [users.id] }),
}));

// ---------------------------------------------------------------------------
// Rider payouts (v57) — riders earn a per-delivery commission; managers record
// payouts here, each one backed by a wages expense so it hits the ledger and
// the money reports like any other spend.
// ---------------------------------------------------------------------------
export const riderPayouts = mysqlTable(
  "rider_payouts",
  {
    id: serial("id").primaryKey(),
    riderId: bigint("rider_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => users.id),
    amountKobo: int("amount_kobo").notNull(),
    /** Linked expense that moves the money out of an account. */
    expenseId: bigint("expense_id", { mode: "number", unsigned: true }).references(
      () => expenses.id,
    ),
    note: varchar("note", { length: 255 }),
    createdById: bigint("created_by_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [index("rp_rider_idx").on(table.riderId, table.createdAt)],
);

export const riderPayoutsRelations = relations(riderPayouts, ({ one }) => ({
  rider: one(users, { fields: [riderPayouts.riderId], references: [users.id] }),
  expense: one(expenses, {
    fields: [riderPayouts.expenseId],
    references: [expenses.id],
  }),
  createdBy: one(users, {
    fields: [riderPayouts.createdById],
    references: [users.id],
  }),
}));

export type RiderPayout = typeof riderPayouts.$inferSelect;
export const drawerCountsRelations = relations(drawerCounts, ({ one }) => ({
  countedBy: one(users, { fields: [drawerCounts.countedById], references: [users.id] }),
}));

// ---- Step 20: audit log ----
export const auditEvents = mysqlTable("audit_events", {
  id: serial("id").primaryKey(),
  /** Null for system actors (e.g. partner webhooks). */
  actorId: bigint("actor_id", { mode: "number", unsigned: true }).references(() => users.id),
  /** Denormalized snapshot so the feed reads without a join. */
  actorName: varchar("actor_name", { length: 120 }),
  /** Dot-namespaced action, e.g. "sale.complete", "expense.void". */
  action: varchar("action", { length: 64 }).notNull(),
  entityType: varchar("entity_type", { length: 40 }).notNull(),
  entityId: bigint("entity_id", { mode: "number", unsigned: true }),
  /** Human-readable summary, e.g. "Receipt RB-000123 · ₦4,000 · cash". */
  detail: varchar("detail", { length: 500 }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const auditEventsRelations = relations(auditEvents, ({ one }) => ({
  actor: one(users, { fields: [auditEvents.actorId], references: [users.id] }),
}));

/** Key-value store for restaurant-wide configuration (profile, receipt layout). */
export const settings = mysqlTable("settings", {
  key: varchar("key", { length: 64 }).primaryKey(),
  value: varchar("value", { length: 500 }).notNull(),
  updatedById: bigint("updated_by_id", { mode: "number", unsigned: true }).references(() => users.id),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
});

export const settingsRelations = relations(settings, ({ one }) => ({
  updatedBy: one(users, { fields: [settings.updatedById], references: [users.id] }),
}));

/**
 * Permission matrix overrides. A row = the ABSOLUTE level for one
 * role × domain cell ("none" revokes a factory default); no row = factory
 * default from contracts/permissions.ts. The "permissions" domain and the
 * superadmin role are never stored here — they are hardcoded full so the
 * matrix can never lock the admins out.
 */
export const rolePermissions = mysqlTable(
  "role_permissions",
  {
    id: serial("id").primaryKey(),
    role: mysqlEnum("role", STAFF_ROLES).notNull(),
    domain: varchar("domain", { length: 32 }).notNull(),
    level: mysqlEnum("level", ["none", "view", "manage"]).notNull(),
    updatedById: bigint("updated_by_id", { mode: "number", unsigned: true })
      .references(() => users.id),
    updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
  },
  (table) => [
    uniqueIndex("rp_role_domain_unique").on(table.role, table.domain),
  ],
);

// ---------------------------------------------------------------------------
// Step 35: Financial accounts & ledger (v36) — every naira the business holds
// lives in an ACCOUNT (cash on hand, bank, POS settlements). Every movement
// of money writes an immutable ledger row; balances are always derived by
// SUM, never stored — so the books can never drift from the history.
// ---------------------------------------------------------------------------
export const accounts = mysqlTable("accounts", {
  id: serial("id").primaryKey(),
  /** Stable machine code — CASH, BANK, POS. */
  code: varchar("code", { length: 20 }).notNull(),
  name: varchar("name", { length: 80 }).notNull(),
  type: mysqlEnum("type", ["cash", "bank", "pos"]).notNull(),
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => [
  uniqueIndex("accounts_code_unique").on(table.code),
]);

export const accountTransactions = mysqlTable(
  "account_transactions",
  {
    id: serial("id").primaryKey(),
    accountId: bigint("account_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => accounts.id),
    direction: mysqlEnum("direction", ["in", "out"]).notNull(),
    amountKobo: int("amount_kobo").notNull(),
    kind: mysqlEnum("kind", [
      "sale_payment",
      "expense",
      "transfer",
      "money_in",
      "money_out",
      "adjustment",
      "credit_repayment",
      "payroll",
    ]).notNull(),
    /** What business record caused this row, e.g. ("sale", "RB-000123"). */
    refType: varchar("ref_type", { length: 30 }),
    refId: varchar("ref_id", { length: 40 }),
    /** Links the two legs of an internal transfer (TRF-…). */
    transferGroup: varchar("transfer_group", { length: 40 }),
    counterAccountId: bigint("counter_account_id", { mode: "number", unsigned: true })
      .references(() => accounts.id),
    note: varchar("note", { length: 255 }),
    staffId: bigint("staff_id", { mode: "number", unsigned: true }).references(
      () => users.id,
    ),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [
    index("at_account_idx").on(table.accountId, table.createdAt),
    index("at_kind_idx").on(table.kind),
    index("at_staff_idx").on(table.staffId),
    index("at_group_idx").on(table.transferGroup),
  ],
);

export type Account = typeof accounts.$inferSelect;
export type AccountTransaction = typeof accountTransactions.$inferSelect;

export const accountTransactionsRelations = relations(accountTransactions, ({ one }) => ({
  account: one(accounts, {
    fields: [accountTransactions.accountId],
    references: [accounts.id],
  }),
  staff: one(users, {
    fields: [accountTransactions.staffId],
    references: [users.id],
  }),
}));

// ---------------------------------------------------------------------------
// Payroll (v37) — a run = one month of salaries. Draft runs can be adjusted
// per staff (bonus/deduction); paying a run posts one ledger out-row per staff
// member from the chosen account, so salaries reduce real balances.
// ---------------------------------------------------------------------------
export const payrollRuns = mysqlTable(
  "payroll_runs",
  {
    id: serial("id").primaryKey(),
    /** "YYYY-MM" — the month this run pays for. */
    period: varchar("period", { length: 7 }).notNull(),
    status: mysqlEnum("status", ["draft", "paid", "cancelled"]).notNull().default("draft"),
    totalKobo: int("total_kobo").notNull().default(0),
    /** Account the salaries were paid from (set when paid). */
    accountId: bigint("account_id", { mode: "number", unsigned: true }).references(() => accounts.id),
    note: varchar("note", { length: 255 }),
    createdById: bigint("created_by_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    paidAt: timestamp("paid_at"),
    cancelledAt: timestamp("cancelled_at"),
  },
  (table) => [
    index("pr_period_idx").on(table.period),
    index("pr_status_idx").on(table.status),
  ],
);

export const payrollItems = mysqlTable(
  "payroll_items",
  {
    id: serial("id").primaryKey(),
    runId: bigint("run_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => payrollRuns.id),
    staffId: bigint("staff_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => users.id),
    baseKobo: int("base_kobo").notNull(),
    bonusKobo: int("bonus_kobo").notNull().default(0),
    deductionKobo: int("deduction_kobo").notNull().default(0),
    /** base + bonus − deduction, recomputed on every edit. */
    netKobo: int("net_kobo").notNull(),
    note: varchar("note", { length: 255 }),
  },
  (table) => [
    uniqueIndex("pi_run_staff_unique").on(table.runId, table.staffId),
  ],
);

export type PayrollRun = typeof payrollRuns.$inferSelect;
export type PayrollItem = typeof payrollItems.$inferSelect;

export const payrollItemsRelations = relations(payrollItems, ({ one }) => ({
  run: one(payrollRuns, {
    fields: [payrollItems.runId],
    references: [payrollRuns.id],
  }),
  staff: one(users, {
    fields: [payrollItems.staffId],
    references: [users.id],
  }),
}));

// ---------------------------------------------------------------------------
// Customer OTP login (v42) — phone-number sign-in for the public web shop.
// The raw 6-digit code is NEVER stored: only sha256(`${code}:${phone}:${APP_SECRET}`).
// Codes expire in 10 minutes and lock after 5 failed verify attempts.
// ---------------------------------------------------------------------------

export const customerOtps = mysqlTable(
  "customer_otps",
  {
    id: serial("id").primaryKey(),
    /** Normalized digits-only phone (7–15 digits, last-10 is the match key). */
    phone: varchar("phone", { length: 20 }).notNull(),
    codeHash: varchar("code_hash", { length: 64 }).notNull(),
    attempts: int("attempts").notNull().default(0),
    expiresAt: timestamp("expires_at").notNull(),
    consumedAt: timestamp("consumed_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [
    index("customer_otps_phone_idx").on(table.phone),
    index("customer_otps_expires_idx").on(table.expiresAt),
  ],
);

export type CustomerOtp = typeof customerOtps.$inferSelect;

// ---------------------------------------------------------------------------
// Online payments (v43) — a payment intent is created BEFORE the customer is
// sent to Paystack and holds the server-priced, frozen cart. The kitchen
// order + sale are only created once the payment is confirmed (webhook or
// return-page verify), so the board never sees an unpaid online order.
// reference == Paystack reference == orders.external_id == sales.client_ref —
// one id threads the whole flow and makes every retry idempotent.
// ---------------------------------------------------------------------------

export const paymentIntents = mysqlTable(
  "payment_intents",
  {
    id: serial("id").primaryKey(),
    /** Our reference, sent to Paystack (e.g. RBKPAY-0000000042). */
    reference: varchar("reference", { length: 64 }).notNull().unique(),
    /** Checkout-session key — re-init with the same key reuses this row. */
    idempotencyKey: varchar("idempotency_key", { length: 64 }).notNull().unique(),
    /** Normalized digits-only phone (same rule as webshop.normalizePhone). */
    phone: varchar("phone", { length: 20 }).notNull(),
    customerName: varchar("customer_name", { length: 120 }).notNull(),
    notes: varchar("notes", { length: 500 }),
    /** Frozen priced lines (PricedLine[] JSON) — paid amount must match. */
    linesJson: text("lines_json").notNull(),
    /**
     * Frozen delivery choice (v45): {fulfillment, address, zoneId, zoneName,
     * feeKobo, addressId} — null for pickup. Settles into the order row.
     */
    deliveryJson: text("delivery_json"),
    amountKobo: int("amount_kobo").notNull(),
    /** Paystack redirect URL — kept so a retried init reuses the session. */
    authorizationUrl: varchar("authorization_url", { length: 255 }),
    status: mysqlEnum("status", ["pending", "paid", "failed", "refunded"])
      .notNull()
      .default("pending"),
    /** Set when the confirmed payment created the kitchen order / sale. */
    orderId: bigint("order_id", { mode: "number", unsigned: true }).references(
      () => orders.id,
    ),
    saleId: bigint("sale_id", { mode: "number", unsigned: true }).references(
      () => sales.id,
    ),
    paidAt: timestamp("paid_at"),
    /**
     * Which storefront started this payment (v58): "web" checkout or a bot
     * chat ("whatsapp" / "instagram"). Settle stamps it onto order.source so
     * bot-paid orders notify the customer in the right chat.
     */
    channel: varchar("channel", { length: 16 }).notNull().default("web"),
    /** Instagram-scoped sender id for bot payments — settles onto the order. */
    instagramSid: varchar("instagram_sid", { length: 40 }),
    /** Unpaid intents die after 30 minutes — a stale quote is never payable. */
    expiresAt: timestamp("expires_at").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [
    index("payment_intents_status_idx").on(table.status),
    index("payment_intents_phone_idx").on(table.phone),
  ],
);

export type PaymentIntent = typeof paymentIntents.$inferSelect;

// ---------------------------------------------------------------------------
// Payment receipts (v58) — bank-transfer proof photos a customer sends into
// the WhatsApp / Instagram chat. The bot ties each image to their latest
// unpaid transfer order; staff review it on the order card ("View receipt")
// and confirm (creates the sale + ledger rows) or reject (customer re-sends).
// Image bytes live IN the database (base64) because the deploy filesystem is
// ephemeral — a redeploy must never lose payment evidence.
// ---------------------------------------------------------------------------

export const paymentReceipts = mysqlTable(
  "payment_receipts",
  {
    id: serial("id").primaryKey(),
    orderId: bigint("order_id", { mode: "number", unsigned: true })
      .notNull()
      .references(() => orders.id),
    /** Chat the image arrived on — "whatsapp" | "instagram". */
    channel: varchar("channel", { length: 16 }).notNull().default("whatsapp"),
    /** Sender phone (WhatsApp) or null (Instagram, matched by ig_sid). */
    senderPhone: varchar("sender_phone", { length: 20 }),
    mime: varchar("mime", { length: 40 }).notNull().default("image/jpeg"),
    /** Base64 image bytes — mediumtext holds ~16 MB, phone photos fit easily. */
    dataBase64: mediumtext("data_base64").notNull(),
    /** Original byte length (pre-base64), for sanity display. */
    bytes: int("bytes").notNull().default(0),
    status: mysqlEnum("status", ["pending", "confirmed", "rejected"])
      .notNull()
      .default("pending"),
    reviewedById: bigint("reviewed_by_id", { mode: "number", unsigned: true }).references(
      () => users.id,
    ),
    reviewedAt: timestamp("reviewed_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [
    index("payment_receipts_order_idx").on(table.orderId),
    index("payment_receipts_status_idx").on(table.status),
  ],
);

export const paymentReceiptsRelations = relations(paymentReceipts, ({ one }) => ({
  order: one(orders, { fields: [paymentReceipts.orderId], references: [orders.id] }),
  reviewedBy: one(users, {
    fields: [paymentReceipts.reviewedById],
    references: [users.id],
  }),
}));

export type PaymentReceipt = typeof paymentReceipts.$inferSelect;

// ---------------------------------------------------------------------------
// WhatsApp ordering bot (v44 / Phase 5) — one active session per phone holds
// the bot state machine position + cart snapshot (30-min sliding expiry);
// whatsapp_messages logs BOTH directions of every conversation (inbound rows
// carry Meta's wamid so webhook retries dedupe on the unique index) and
// doubles as the dev-mode outbox when no live Meta credentials are stored;
// whatsapp_optouts honors STOP — opted-out phones get no bot replies and no
// order notifications until they message START again.
// ---------------------------------------------------------------------------

export const whatsappSessions = mysqlTable(
  "whatsapp_sessions",
  {
    id: serial("id").primaryKey(),
    /** Canonical digits-only phone (Meta sends full international format). */
    phone: varchar("phone", { length: 20 }).notNull().unique(),
    /** State machine position: start | menu | items | item | qty | cart | checkout_name | confirm. */
    state: varchar("state", { length: 40 }).notNull().default("start"),
    /** Cart lines JSON — OrderLineInput[] {itemId, quantity, optionIds}. */
    cartJson: text("cart_json").notNull(),
    /** Flow context JSON — current category/item, modifier picks, name… */
    contextJson: text("context_json").notNull(),
    /** "Talk to staff" flag — surfaces in the staff notification feed. */
    needsStaff: boolean("needs_staff").notNull().default(false),
    expiresAt: timestamp("expires_at").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
  },
  (table) => [
    index("whatsapp_sessions_expires_idx").on(table.expiresAt),
    index("whatsapp_sessions_needs_staff_idx").on(table.needsStaff),
  ],
);

export const whatsappMessages = mysqlTable(
  "whatsapp_messages",
  {
    id: serial("id").primaryKey(),
    phone: varchar("phone", { length: 20 }).notNull(),
    direction: mysqlEnum("direction", ["in", "out"]).notNull(),
    /** text | list | buttons | notification */
    kind: varchar("kind", { length: 20 }).notNull().default("text"),
    /** Meta's wamid on inbound messages — unique so retries dedupe. */
    waMessageId: varchar("wa_message_id", { length: 80 }),
    /** Human-readable body (what the customer said / what the bot sent). */
    body: text("body").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("whatsapp_messages_wa_id_unique").on(table.waMessageId),
    index("whatsapp_messages_phone_idx").on(table.phone),
    index("whatsapp_messages_created_idx").on(table.createdAt),
  ],
);

export const whatsappOptouts = mysqlTable("whatsapp_optouts", {
  phone: varchar("phone", { length: 20 }).primaryKey(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export type WhatsappSession = typeof whatsappSessions.$inferSelect;
export type WhatsappMessage = typeof whatsappMessages.$inferSelect;

// ---------------------------------------------------------------------------
// Instagram ordering bot (v54) — same design as the WhatsApp bot, but keyed
// by Instagram-scoped sender id (ig_sid) instead of phone: Meta never shares
// the customer's phone on Instagram, so the bot collects it at checkout and
// stores it on the session + the order. instagram_messages doubles as the
// dev-mode outbox when no live credentials are stored; instagram_optouts
// honors STOP.
// ---------------------------------------------------------------------------

export const instagramSessions = mysqlTable(
  "instagram_sessions",
  {
    id: serial("id").primaryKey(),
    /** Instagram-scoped sender id (digits only, assigned by Meta). */
    igSid: varchar("ig_sid", { length: 40 }).notNull().unique(),
    /** Phone the customer typed at checkout — null until then. */
    phone: varchar("phone", { length: 20 }),
    /** State machine position: start | menu | items | item | qty | cart |
     *  checkout_name | checkout_phone | fulfillment | zone |
     *  checkout_address | confirm. */
    state: varchar("state", { length: 40 }).notNull().default("start"),
    /** Cart lines JSON — OrderLineInput[] {itemId, quantity, optionIds}. */
    cartJson: text("cart_json").notNull(),
    /** Flow context JSON — current category/item, modifier picks, name… */
    contextJson: text("context_json").notNull(),
    /** "Talk to staff" flag — surfaces in the staff notification feed. */
    needsStaff: boolean("needs_staff").notNull().default(false),
    expiresAt: timestamp("expires_at").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
  },
  (table) => [
    index("instagram_sessions_expires_idx").on(table.expiresAt),
    index("instagram_sessions_needs_staff_idx").on(table.needsStaff),
    index("instagram_sessions_phone_idx").on(table.phone),
  ],
);

export const instagramMessages = mysqlTable(
  "instagram_messages",
  {
    id: serial("id").primaryKey(),
    igSid: varchar("ig_sid", { length: 40 }).notNull(),
    direction: mysqlEnum("direction", ["in", "out"]).notNull(),
    /** text | quick | notification */
    kind: varchar("kind", { length: 20 }).notNull().default("text"),
    /** Meta's mid on inbound messages — unique so retries dedupe. */
    igMessageId: varchar("ig_message_id", { length: 80 }),
    /** Human-readable body (what the customer said / what the bot sent). */
    body: text("body").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("instagram_messages_ig_id_unique").on(table.igMessageId),
    index("instagram_messages_ig_sid_idx").on(table.igSid),
    index("instagram_messages_created_idx").on(table.createdAt),
  ],
);

export const instagramOptouts = mysqlTable("instagram_optouts", {
  igSid: varchar("ig_sid", { length: 40 }).primaryKey(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export type InstagramSession = typeof instagramSessions.$inferSelect;
export type InstagramMessage = typeof instagramMessages.$inferSelect;

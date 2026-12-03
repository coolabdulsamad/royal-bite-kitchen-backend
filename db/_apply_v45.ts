// THROWAWAY (v45): apply migration 0025 — own delivery (zones, fees, rider):
// customer_addresses, orders fulfillment/fee/rider columns + status enum,
// sales.delivery_fee_kobo, payment_intents.delivery_json.
// Run once: npx tsx db/_apply_v45.ts
import { readFileSync } from "node:fs";
import mysql from "mysql2/promise";
import "dotenv/config";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL missing");

const sql = readFileSync("db/migrations/0025_delivery.sql", "utf8")
  .split("--> statement-breakpoint")
  .map((s) => s.trim())
  .filter(Boolean);

const conn = await mysql.createConnection({ uri: url, multipleStatements: false });

for (const stmt of sql) {
  try {
    const [res] = await conn.query(stmt);
    console.log("OK:", stmt.slice(0, 70).replace(/\n/g, " "), (res as any)?.affectedRows ?? "");
  } catch (e: any) {
    const m = String(e.message);
    if (
      m.includes("already exists") ||
      m.includes("Duplicate") ||
      m.includes("Duplicate column") ||
      m.includes("Duplicate key")
    )
      console.log("SKIP (exists):", stmt.slice(0, 50));
    else throw e;
  }
}

const [cols] = await conn.query("SHOW COLUMNS FROM orders");
console.log(
  "orders new columns present:",
  (cols as any[]).map((c) => c.Field).filter((f) =>
    ["fulfillment", "delivery_zone", "delivery_fee_kobo", "delivery_address_id", "rider_id"].includes(f),
  ),
);
const [statusCol] = await conn.query(
  "SELECT COLUMN_TYPE FROM information_schema.COLUMNS WHERE TABLE_NAME='orders' AND COLUMN_NAME='status'",
);
console.log("orders.status enum:", (statusCol as any[])[0]?.COLUMN_TYPE);
const [addr] = await conn.query("SHOW COLUMNS FROM customer_addresses");
console.log("customer_addresses columns:", (addr as any[]).map((c) => c.Field).join(", "));
const [saleCols] = await conn.query("SHOW COLUMNS FROM sales LIKE 'delivery_fee_kobo'");
console.log("sales.delivery_fee_kobo:", (saleCols as any[]).length === 1);
const [piCols] = await conn.query("SHOW COLUMNS FROM payment_intents LIKE 'delivery_json'");
console.log("payment_intents.delivery_json:", (piCols as any[]).length === 1);

await conn.end();
console.log("DONE v45 migration");

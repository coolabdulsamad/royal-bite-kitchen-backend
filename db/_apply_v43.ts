// THROWAWAY (v43): apply migration 0023 — payment_intents table for Paystack
// online payments, plus the "Online Store" system user that owns online
// sales (sales.staff_id is NOT NULL, so web payments need a staff identity).
// Run once: npx tsx db/_apply_v43.ts
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import mysql from "mysql2/promise";
import bcrypt from "bcryptjs";
import "dotenv/config";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL missing");

const sql = readFileSync("db/migrations/0023_paystack_payments.sql", "utf8")
  .split("--> statement-breakpoint")
  .map((s) => s.trim())
  .filter(Boolean);

const conn = await mysql.createConnection({ uri: url, multipleStatements: false });

for (const stmt of sql) {
  try {
    const [res] = await conn.query(stmt);
    console.log("OK:", stmt.slice(0, 70).replace(/\n/g, " "), (res as any)?.affectedRows ?? "");
  } catch (e: any) {
    if (String(e.message).includes("already exists") || String(e.message).includes("Duplicate"))
      console.log("SKIP (exists):", stmt.slice(0, 50));
    else throw e;
  }
}

const [cols] = await conn.query("SHOW COLUMNS FROM payment_intents");
console.log("payment_intents columns:", (cols as any[]).map((c) => c.Field).join(", "));

// "Online Store" system user — owns sales created by online payments.
// Inactive AND an unguessable random secret: nobody can ever sign in as it,
// but sales/reports join to it like any staff row. Idempotent by username.
const [existing] = await conn.query(
  "SELECT id FROM users WHERE username = 'online-store' LIMIT 1",
);
if ((existing as any[]).length > 0) {
  console.log("SKIP (exists): online-store user id", (existing as any[])[0].id);
} else {
  const hash = bcrypt.hashSync(randomBytes(32).toString("hex"), 10);
  const [res] = await conn.query(
    "INSERT INTO users (staff_code, name, username, secret_hash, role, active) VALUES (?, ?, ?, ?, 'ordering-sales', false)",
    ["RB-WEB", "Online Store", "online-store", hash],
  );
  console.log("OK: online-store system user id", (res as any).insertId);
}

await conn.end();
console.log("DONE v43 migration");

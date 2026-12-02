// THROWAWAY (v44): apply migration 0024 — WhatsApp bot tables
// (whatsapp_sessions, whatsapp_messages, whatsapp_optouts).
// Run once: npx tsx db/_apply_v44.ts
import { readFileSync } from "node:fs";
import mysql from "mysql2/promise";
import "dotenv/config";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL missing");

const sql = readFileSync("db/migrations/0024_whatsapp_bot.sql", "utf8")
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

for (const table of ["whatsapp_sessions", "whatsapp_messages", "whatsapp_optouts"]) {
  const [cols] = await conn.query(`SHOW COLUMNS FROM ${table}`);
  console.log(`${table} columns:`, (cols as any[]).map((c) => c.Field).join(", "));
}

await conn.end();
console.log("DONE v44 migration");

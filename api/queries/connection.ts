import { drizzle } from "drizzle-orm/mysql2";
import { env } from "../lib/env";
import * as schema from "@db/schema";
import * as relations from "@db/relations";

const fullSchema = { ...schema, ...relations };

let instance: ReturnType<typeof drizzle<typeof fullSchema>>;

export function getDb() {
  if (!instance) {
    // MySQL 8 (Railway) uses caching_sha2_password, which mysql2 can only do
    // over TLS — and Railway's cert is self-signed, so verification is off.
    // Dev TiDB has no TLS at all, so enable it only when asked (DB_SSL=true).
    instance = drizzle({
      connection: {
        uri: env.databaseUrl,
        ...(process.env.DB_SSL === "true" ? { ssl: { rejectUnauthorized: false } } : {}),
      },
      mode: "planetscale",
      schema: fullSchema,
    });
  }
  return instance;
}

import { createHash } from "node:crypto";
import { env } from "./env";
import { log } from "./logger";

/**
 * OTP codes are never stored or logged in clear text — only this HMAC-style
 * hash. Salting with the app secret makes rainbow tables useless even if the
 * database leaks.
 */
export function hashOtpCode(code: string, phone: string): string {
  return createHash("sha256").update(`${code}:${phone}:${env.appSecret}`).digest("hex");
}

/** Uniform 6-digit code (100000–999999, no leading zeros to fumble). */
export function generateOtpCode(): string {
  return String(Math.floor(100000 + Math.random() * 900000));
}

/** Nigeria-first international format: 0803… → 234803…, +234… stays digits. */
export function toIntlPhone(digits: string): string {
  if (digits.startsWith("0")) return `234${digits.slice(1)}`;
  return digits;
}

export interface SmsResult {
  sent: boolean;
  error?: string;
}

/**
 * Termii SMS send (https://developers.termii.com). 10 s timeout — an SMS
 * provider hang must never wedge a login request. Errors are logged but the
 * provider's raw response is not surfaced to the client.
 */
export async function sendTermiiSms(
  apiKey: string,
  senderId: string,
  phone: string,
  message: string,
): Promise<SmsResult> {
  try {
    const res = await fetch("https://v3.api.ng.termii.com/api/sms/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        to: toIntlPhone(phone),
        from: senderId || "RoyalBite",
        sms: message,
        type: "plain",
        channel: "generic",
        api_key: apiKey,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const data = (await res.json().catch(() => ({}))) as {
      code?: string;
      message?: string;
    };
    if (res.ok && data.code === "ok") return { sent: true };
    log.warn("termii send failed", { status: res.status, code: data.code, message: data.message });
    return { sent: false, error: data.message ?? `HTTP ${res.status}` };
  } catch (err) {
    log.error("termii send error", { error: String(err) });
    return { sent: false, error: "SMS provider unreachable" };
  }
}

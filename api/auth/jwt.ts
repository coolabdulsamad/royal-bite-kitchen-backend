import jwt from "jsonwebtoken";
import { env } from "../lib/env";
import type { StaffRole } from "@contracts/roles";

export interface StaffTokenPayload {
  sub: number;
  username: string;
  staffCode: string;
  name: string;
  role: StaffRole;
}

export function signStaffToken(payload: StaffTokenPayload): string {
  return jwt.sign(payload, env.appSecret, { expiresIn: "7d" });
}

export function verifyStaffToken(token: string): StaffTokenPayload {
  const decoded = jwt.verify(token, env.appSecret) as unknown as StaffTokenPayload & {
    kind?: string;
  };
  // Customer tokens must never pass the staff gate — they carry no role, and
  // an undefined role would slip past the ROLE_LEVEL comparisons.
  if (decoded.kind === "customer") throw new Error("customer token used as staff");
  return decoded;
}

export interface CustomerTokenPayload {
  kind: "customer";
  /** customers.id */
  sub: number;
  /** Normalized digits-only phone. */
  phone: string;
  name: string;
}

export function signCustomerToken(payload: CustomerTokenPayload): string {
  return jwt.sign(payload, env.appSecret, { expiresIn: "90d" });
}

export function verifyCustomerToken(token: string): CustomerTokenPayload {
  const decoded = jwt.verify(token, env.appSecret) as unknown as CustomerTokenPayload;
  if (decoded.kind !== "customer" || typeof decoded.sub !== "number" || !decoded.phone) {
    throw new Error("not a customer token");
  }
  return decoded;
}

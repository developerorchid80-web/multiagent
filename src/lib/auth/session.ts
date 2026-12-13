import { jwtVerify, SignJWT } from "jose";
import type { RoleValue } from "@/lib/roles";

/**
 * Session token: a short-lived HS256 JWT in an HTTP-only cookie. It names the user AND their organization;
 * the server re-checks both against the database on every request (see guard.ts).
 * Edge-safe (used by middleware) — no Node-only imports here.
 */

/** "__Host-" (https only, this host only, path /): the browser refuses to let a subdomain or http page set it. */
const PREFIX = process.env.NODE_ENV === "production" ? "__Host-" : "";
export const SESSION_COOKIE = `${PREFIX}mv_session`;
export const SESSION_TTL_SECONDS = 12 * 60 * 60;

/** org = organization id; v = the user's sessionVersion when signed in. */
export type SessionPayload = { sub: string; org: number; role: RoleValue; name: string; v: number };

function key() {
  const secret = process.env.AUTH_SECRET;
  if (!secret || secret.length < 32) throw new Error("AUTH_SECRET must be set (32+ characters)");
  return new TextEncoder().encode(secret);
}

export async function signSession(payload: SessionPayload, ttlSeconds = SESSION_TTL_SECONDS): Promise<string> {
  return new SignJWT({ org: payload.org, role: payload.role, name: payload.name, v: payload.v, typ: "session" })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(payload.sub)
    .setAudience("multivoice-session")
    .setIssuedAt()
    .setExpirationTime(`${ttlSeconds}s`)
    .setIssuer("multivoice")
    .sign(key());
}

/** Returns the payload, or null for missing / expired / tampered / old-format tokens. */
export async function verifySession(token: string | undefined): Promise<SessionPayload | null> {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, key(), {
      issuer: "multivoice",
      audience: "multivoice-session",
      algorithms: ["HS256"],
    });
    if (!payload.sub || typeof payload.role !== "string" || payload.typ !== "session" || typeof payload.org !== "number") return null;
    return { sub: payload.sub, org: payload.org, role: payload.role as RoleValue, name: String(payload.name ?? ""), v: Number(payload.v ?? 0) };
  } catch {
    return null;
  }
}

/**
 * HTTP-only (no JavaScript access), Secure in production, SameSite=Lax: sent on normal navigation from
 * links (so e-mail links work) but not on cross-site form posts or background requests.
 */
export const sessionCookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: "lax" as const,
  path: "/",
  maxAge: SESSION_TTL_SECONDS,
};

/**
 * Expire the session cookie. A "__Host-" cookie can only be overwritten with the same Secure / path
 * attributes — a plain delete is ignored by the browser — so it is set again, empty, with maxAge 0.
 */
export const clearedSessionCookie = { ...sessionCookieOptions, maxAge: 0 };

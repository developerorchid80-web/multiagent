import { NextResponse, type NextRequest } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { signupOpen } from "@/app/actions";
import { audit } from "@/lib/audit";
import { GOOGLE_STATE_COOKIE, GoogleAuthError, finishGoogleAuth, readGoogleState } from "@/lib/auth/google";
import { safeNext, sessionToken } from "@/lib/auth/issue";
import { SESSION_COOKIE, sessionCookieOptions } from "@/lib/auth/session";
import { randomToken } from "@/lib/crypto";
import { prisma } from "@/lib/db";
import { INDUSTRY_IDS } from "@/lib/industries";
import { hit, requestIp } from "@/lib/rate-limit";
import { createOrganization } from "@/lib/signup";

export const dynamic = "force-dynamic";

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * Google sends the person back here. Existing account (same verified e-mail) → signed in.
 * No account yet → a new workspace with a 14-day trial (when sign-ups are open) → the welcome step.
 */
export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  const st = await readGoogleState(req.cookies.get(GOOGLE_STATE_COOKIE)?.value);
  const fail = (code: string) => {
    const url = new URL(st?.intent === "signup" ? "/signup" : "/login", req.nextUrl.origin);
    url.searchParams.set("error", code);
    const res = NextResponse.redirect(url);
    res.cookies.set(GOOGLE_STATE_COOKIE, "", { path: "/api/auth/google", maxAge: 0 });
    return res;
  };

  if (q.get("error")) return fail("google_cancelled");
  const code = q.get("code");
  const state = q.get("state") ?? "";
  if (!st || !code || !same(state, st.state)) return fail("google_expired");

  const ip = requestIp(req.headers);
  let profile;
  try {
    profile = await finishGoogleAuth(code, st);
  } catch (e) {
    if (!(e instanceof GoogleAuthError)) console.error("[google auth]", e instanceof Error ? e.message : e);
    return fail("google_failed");
  }

  let user = await prisma.user.findUnique({ where: { email: profile.email }, include: { organization: { select: { active: true } } } });
  let target = safeNext(st.next);
  if (user) {
    if (!user.active || !user.organization.active) return fail("google_inactive");
    await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
    await audit(user.organizationId, user.id, "login", undefined, undefined, { ip, method: "google" });
  } else {
    if (!(await signupOpen())) return fail("google_no_account");
    // Same anti-abuse limit as the sign-up form: 5 new accounts per IP per hour.
    const recent = await prisma.auditLog.count({ where: { action: "signup", at: { gte: new Date(Date.now() - 3_600_000) }, detail: { path: ["ip"], equals: ip } } });
    if (recent >= 5 || !hit(`signup:${ip}`, 5, 3_600_000).ok) return fail("google_busy");
    const industry = (INDUSTRY_IDS as readonly string[]).includes(st.industry) ? st.industry : undefined;
    // No password is set (a random one nobody knows); "Forgot password" can add one later.
    const { org, user: created } = await createOrganization({ company: `${profile.name}'s workspace`.slice(0, 120), industry, name: profile.name, email: profile.email, password: randomToken(24) });
    await audit(org.id, created.id, "signup", "Organization", org.id, { ip, industry, method: "google" });
    user = { ...created, organization: { active: true } };
    target = "/app/welcome";
  }

  const res = NextResponse.redirect(new URL(target, req.nextUrl.origin));
  res.cookies.set(SESSION_COOKIE, await sessionToken(user), sessionCookieOptions);
  res.cookies.set(GOOGLE_STATE_COOKIE, "", { path: "/api/auth/google", maxAge: 0 });
  res.headers.set("Cache-Control", "no-store");
  return res;
}

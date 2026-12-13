"use server";

import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import { audit } from "@/lib/audit";
import { getUser } from "@/lib/auth/guard";
import { getDummyHash, hashPassword, passwordProblem, verifyPassword } from "@/lib/auth/password";
import { issueSession, safeNext } from "@/lib/auth/issue";
import { SESSION_COOKIE, clearedSessionCookie } from "@/lib/auth/session";
import { randomToken, sha256 } from "@/lib/crypto";
import { prisma } from "@/lib/db";
import { emailConfigured, sendEmail } from "@/lib/email";
import { INDUSTRY_IDS } from "@/lib/industries";
import { hit, requestIp } from "@/lib/rate-limit";
import { createOrganization } from "@/lib/signup";
import { siteUrl } from "@/lib/site";

export type FormState = { error?: string; ok?: string; email?: string; created?: boolean } | undefined;

const WINDOW_MS = 15 * 60_000;
const RESET_WINDOW_MS = 3_600_000;
const emailKey = (email: string) => sha256(email).slice(0, 40);
/** Every failed attempt costs 0.4–0.8 s extra. */
const failureDelay = () => new Promise((r) => setTimeout(r, 400 + Math.random() * 400));

async function clientIp() {
  return requestIp(await headers());
}

/**
 * Failed sign-ins are kept in the audit log, so the limit holds across server instances
 * (Vercel runs many): 5 failures per account or 20 per IP address in 15 minutes.
 */
async function tooManyFailures(email: string, ip: string) {
  const since = new Date(Date.now() - WINDOW_MS);
  const [byEmail, byIp] = await Promise.all([
    prisma.auditLog.count({ where: { action: "login.failed", entityId: emailKey(email), at: { gte: since } } }),
    prisma.auditLog.count({ where: { action: "login.failed", at: { gte: since }, detail: { path: ["ip"], equals: ip } } }),
  ]);
  return byEmail >= 5 || byIp >= 20;
}

async function tooManyResetRequests(email: string, ip: string) {
  const since = new Date(Date.now() - RESET_WINDOW_MS);
  const [byEmail, byIp] = await Promise.all([
    prisma.auditLog.count({ where: { action: "password_reset.requested", entityId: emailKey(email), at: { gte: since } } }),
    prisma.auditLog.count({ where: { action: "password_reset.requested", at: { gte: since }, detail: { path: ["ip"], equals: ip } } }),
  ]);
  return byEmail >= 5 || byIp >= 10;
}

// ---------------------------------------------------------------- sign in / out

export async function login(_prev: FormState, formData: FormData): Promise<FormState> {
  const email = String(formData.get("email") ?? "").trim().toLowerCase().slice(0, 160);
  const password = String(formData.get("password") ?? "");
  if (!email || !password) return { error: "Enter your email and password.", email };

  const ip = await clientIp();
  const limit = hit(`${ip}:${email}`);
  if (!limit.ok || (await tooManyFailures(email, ip))) {
    await failureDelay();
    return { error: "Too many attempts. Try again in 15 minutes.", email };
  }

  const user = await prisma.user.findUnique({ where: { email }, include: { organization: { select: { active: true } } } });
  // Always run bcrypt so timing doesn't reveal which emails exist.
  const valid = await verifyPassword(password, user?.passwordHash ?? (await getDummyHash()));
  if (!user || !user.active || !user.organization.active || !valid) {
    await audit(user?.organizationId ?? null, user?.id ?? null, "login.failed", "User", emailKey(email), { ip });
    await failureDelay();
    return { error: "Incorrect email or password.", email };
  }

  await issueSession(user);
  await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
  await audit(user.organizationId, user.id, "login", undefined, undefined, { ip });
  redirect(safeNext(formData.get("next")));
}

export async function logout(formData?: FormData) {
  const user = await getUser();
  if (user) {
    await prisma.user.update({ where: { id: user.id }, data: { sessionVersion: { increment: 1 } } });
  }
  (await cookies()).set(SESSION_COOKIE, "", clearedSessionCookie);
  // Signing out lands on the public website. "Sign out and use another account" on the sign-in / sign-up
  // pages returns to that form instead.
  const to = formData?.get("to");
  redirect(to === "signup" ? "/signup" : to === "login" ? "/login" : "/");
}

// ---------------------------------------------------------------- create an account

const SignupInput = z.object({
  company: z.string().trim().min(2, "Enter your company name.").max(120),
  industry: z.enum(INDUSTRY_IDS).optional().catch(undefined),
  name: z.string().trim().min(2, "Enter your name.").max(120),
  email: z.string().trim().toLowerCase().email("Enter a valid email.").max(160),
  password: z.string(),
  timezone: z.string().max(40).optional(),
});

export const signupOpen = async () => (process.env.SIGNUP_MODE ?? "open").toLowerCase() !== "closed";

export async function signup(_prev: FormState, formData: FormData): Promise<FormState> {
  if (!(await signupOpen())) return { error: "New sign-ups are closed. Ask an administrator for an invitation." };
  const ip = await clientIp();
  const parsed = SignupInput.safeParse(Object.fromEntries(["company", "industry", "name", "email", "password", "timezone"].map((k) => [k, String(formData.get(k) ?? "")])));
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Check the form.", email: String(formData.get("email") ?? "") };
  const d = parsed.data;
  const problem = passwordProblem(d.password);
  if (problem) return { error: problem, email: d.email };
  if (String(formData.get("terms") ?? "") !== "on") return { error: "Please accept the terms to continue.", email: d.email };
  // Anti-abuse: 5 new accounts per IP per hour (counted across server instances).
  const recent = await prisma.auditLog.count({ where: { action: "signup", at: { gte: new Date(Date.now() - 3_600_000) }, detail: { path: ["ip"], equals: ip } } });
  if (recent >= 5 || !hit(`signup:${ip}`, 5, 3_600_000).ok) return { error: "Too many sign-ups from this network. Try again later.", email: d.email };
  if (await prisma.user.findUnique({ where: { email: d.email } })) {
    await failureDelay();
    return { error: "An account with this email already exists. Sign in instead.", email: d.email };
  }
  let tz: string | undefined;
  try {
    if (d.timezone) {
      new Intl.DateTimeFormat("en", { timeZone: d.timezone });
      tz = d.timezone;
    }
  } catch {
    tz = undefined;
  }
  const { org, user } = await createOrganization({ company: d.company, industry: d.industry, name: d.name, email: d.email, password: d.password, timezone: tz });
  await audit(org.id, user.id, "signup", "Organization", org.id, { ip, industry: d.industry });
  // No automatic sign-in: the form flips to "Sign in" with the e-mail filled in, and the person signs in
  // with the password they just chose (the welcome step opens after the first sign-in).
  return { created: true, ok: "Your workspace is ready. Sign in with your new password to train your first agent.", email: d.email };
}

// ---------------------------------------------------------------- forgot / reset password

export async function requestPasswordReset(_prev: FormState, formData: FormData): Promise<FormState> {
  const email = String(formData.get("email") ?? "").trim().toLowerCase().slice(0, 160);
  const done: FormState = { ok: "If an account exists for this email, a reset link is on its way. It works for 30 minutes." };
  if (!z.string().email().safeParse(email).success) return { error: "Enter a valid email.", email };
  const ip = await clientIp();
  const ipLimit = hit(`reset:${ip}`, 10, RESET_WINDOW_MS);
  const emailLimit = hit(`reset:email:${emailKey(email)}`, 5, RESET_WINDOW_MS);
  if (!ipLimit.ok || !emailLimit.ok || (await tooManyResetRequests(email, ip))) return done;
  if (!emailConfigured()) return { error: "E-mail is not set up on this server. Ask your account owner to set a new password for you in Users." };
  const user = await prisma.user.findUnique({ where: { email } });
  await audit(user?.organizationId ?? null, user?.id ?? null, "password_reset.requested", "User", emailKey(email), { ip });
  if (user?.active) {
    const token = randomToken(32);
    await prisma.passwordResetToken.create({ data: { userId: user.id, tokenHash: sha256(token), expiresAt: new Date(Date.now() + 30 * 60_000) } });
    await sendEmail(email, "Reset your MultiVoice password", `Hello ${user.name},\n\nOpen this link to choose a new password (valid for 30 minutes):\n${siteUrl()}/reset-password?token=${token}\n\nIf you did not ask for this, ignore this email.`);
  } else await failureDelay();
  return done;
}

export async function resetPassword(_prev: FormState, formData: FormData): Promise<FormState> {
  const token = String(formData.get("token") ?? "");
  const password = String(formData.get("password") ?? "");
  const confirm = String(formData.get("confirm") ?? "");
  const problem = passwordProblem(password);
  if (problem) return { error: problem };
  if (password !== confirm) return { error: "The passwords do not match." };
  const row = token ? await prisma.passwordResetToken.findUnique({ where: { tokenHash: sha256(token) }, include: { user: true } }) : null;
  if (!row || row.usedAt || row.expiresAt < new Date() || !row.user.active) return { error: "This link is invalid or has expired. Ask for a new one." };
  // Single use, and every existing session of this user is signed out.
  const claimed = await prisma.passwordResetToken.updateMany({ where: { id: row.id, usedAt: null }, data: { usedAt: new Date() } });
  if (claimed.count !== 1) return { error: "This link was already used." };
  await prisma.user.update({ where: { id: row.userId }, data: { passwordHash: await hashPassword(password), sessionVersion: { increment: 1 } } });
  await audit(row.user.organizationId, row.userId, "password.reset", "User", row.userId);
  return { ok: "Password changed. You can sign in now." };
}

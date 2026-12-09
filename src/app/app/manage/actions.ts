"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { audit } from "@/lib/audit";
import { passwordProblem } from "@/lib/auth/password";
import { BillingError, assignPackage, cancelPackageAssignment } from "@/lib/billing/engine";
import { prisma } from "@/lib/db";
import { AccessError, currentActor, managedOrg, type ActorUser } from "@/lib/hierarchy";
import { canAssignPackage, canCreateSubMerchants, canOwnPackages, levelOf } from "@/lib/hierarchy-rules";
import { hit } from "@/lib/rate-limit";
import { createOrganization } from "@/lib/signup";
import { creditWallet } from "@/lib/wallet";
import { formatPaise, rupeesToPaise } from "@/lib/wallet-math";
import type { ActionState } from "../actions";

/**
 * Merchant / Super Admin management of OTHER workspaces (sub-merchants, merchants): details, status, billing
 * mode, prices, balance, packages. Every action re-reads the signed-in user and the target workspace on the
 * server (managedOrg) — ids, prices and amounts from the browser are validated, never trusted. Each change
 * is audited in BOTH workspaces' logs with the acting admin.
 */

const ok = (msg: string): ActionState => ({ ok: msg, at: Date.now() });
const fail = (msg: string): ActionState => ({ error: msg, at: Date.now() });
const issues = (e: z.ZodError) => e.issues.map((i) => i.message).join(" · ");

/** Rupees typed by a person → paise (whole number), within 0 … ₹1 crore. */
const money = (label: string, opts: { min?: number } = {}) =>
  z.string().trim().transform((v, ctx): number => {
    const p = rupeesToPaise(v);
    if (v === "" || p === null || !Number.isSafeInteger(p) || p < (opts.min ?? 0) || p > 10_000_000_00) {
      ctx.addIssue({ code: "custom", message: `${label}: enter an amount in rupees` });
      return z.NEVER;
    }
    return p;
  });
/** Same, but an empty field means "not set" (null). */
const optionalMoney = (label: string) =>
  z.string().trim().transform((v, ctx): number | null => {
    if (v === "") return null;
    const p = rupeesToPaise(v);
    if (p === null || !Number.isSafeInteger(p) || p < 0 || p > 10_000_000_00) {
      ctx.addIssue({ code: "custom", message: `${label}: enter an amount in rupees` });
      return z.NEVER;
    }
    return p;
  });

async function target(fd: FormData): Promise<{ me: ActorUser; t: Awaited<ReturnType<typeof managedOrg>> } | { error: string }> {
  const me = await currentActor();
  try {
    const t = await managedOrg(me.actor, fd.get("orgId"));
    return { me, t };
  } catch (e) {
    return { error: e instanceof AccessError ? e.message : "Workspace not found." };
  }
}

async function auditBoth(me: ActorUser, targetId: number, action: string, detail: Record<string, unknown>) {
  await Promise.all([
    audit(me.orgId, me.id, action, "Organization", targetId, detail as never),
    audit(targetId, null, action, "Organization", targetId, { ...detail, byOrgId: me.orgId, byUserId: me.id } as never),
  ]);
}

const refresh = (id?: number) => {
  revalidatePath("/app/manage");
  revalidatePath("/app/admin");
  if (id) {
    revalidatePath(`/app/manage/${id}`);
    revalidatePath(`/app/admin/workspaces/${id}`);
  }
};

// ---------------------------------------------------------------- create sub-merchant

const SubMerchant = z.object({
  company: z.string().trim().min(2, "Business name is required").max(120),
  name: z.string().trim().min(2, "Owner name is required").max(120),
  email: z.string().trim().toLowerCase().email("Enter a valid e-mail").max(160),
  password: z.string().min(1, "Set a first password"),
  rate: optionalMoney("Per-minute price"),
  billingMode: z.enum(["per_minute", "package"]),
  openingBalance: optionalMoney("Opening balance"),
});

/** A merchant admin creates a sub-merchant under its own workspace; the Super Admin creates a merchant. */
export async function createSubMerchant(_p: ActionState, fd: FormData): Promise<ActionState> {
  const me = await currentActor();
  const asSuper = levelOf(me.actor) === "super_admin";
  if (!asSuper && !canCreateSubMerchants(me.actor)) return fail("Only a merchant admin can create sub-merchants.");
  if (!hit(`create-sub:${me.orgId}`, 20, 60 * 60_000).ok) return fail("Too many new sub-merchants in a short time. Try again later.");
  const parsed = SubMerchant.safeParse(Object.fromEntries(fd));
  if (!parsed.success) return fail(issues(parsed.error));
  const d = parsed.data;
  const pw = passwordProblem(d.password);
  if (pw) return fail(pw);
  if (await prisma.user.findUnique({ where: { email: d.email }, select: { id: true } })) return fail("An account with this e-mail already exists.");
  try {
    const { org } = await createOrganization({
      company: d.company, name: d.name, email: d.email, password: d.password,
      ...(asSuper ? { kind: "merchant" as const, parentId: null } : { kind: "sub_merchant" as const, parentId: me.orgId }),
      ratePaisePerMin: d.rate, billingMode: d.billingMode, skipWelcomeCredit: true,
    });
    if (d.openingBalance && d.openingBalance > 0) {
      await creditWallet(org.id, { kind: "adjustment", amountPaise: d.openingBalance, note: "Opening balance", createdById: me.id, reference: `opening:${org.id}` });
    }
    await auditBoth(me, org.id, "merchant.sub_create", { company: d.company, ratePaise: d.rate, billingMode: d.billingMode, openingBalancePaise: d.openingBalance ?? 0 });
    refresh();
    return ok(`Created ${d.company}. The owner signs in with ${d.email}.`);
  } catch (e) {
    return fail(e instanceof Error ? e.message.slice(0, 200) : "Could not create the sub-merchant.");
  }
}

// ---------------------------------------------------------------- details, status, pricing

const Details = z.object({
  name: z.string().trim().min(2, "Name is required").max(120),
  billingMode: z.enum(["per_minute", "package"]),
  packageOverage: z.string().optional().transform((v) => v === "on" || v === "true"),
  rate: optionalMoney("Per-minute price"),
  childRate: optionalMoney("Default price for sub-merchants").optional(),
  creditLimit: optionalMoney("Credit limit").optional(),
  maxConcurrentCalls: z.string().trim().optional().transform((v, ctx) => {
    if (!v) return null;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1 || n > 500) { ctx.addIssue({ code: "custom", message: "Concurrent calls: 1–500" }); return z.NEVER; }
    return n;
  }),
  billingNotes: z.string().trim().max(2000).optional(),
});

export async function saveManagedOrg(_p: ActionState, fd: FormData): Promise<ActionState> {
  const r = await target(fd);
  if ("error" in r) return fail(r.error);
  const { me, t } = r;
  const parsed = Details.safeParse(Object.fromEntries(fd));
  if (!parsed.success) return fail(issues(parsed.error));
  const d = parsed.data;
  const superAdmin = levelOf(me.actor) === "super_admin";
  // Only the Super Admin may let a workspace go below zero, or set a merchant's resale default.
  const data = {
    name: d.name,
    billingMode: d.billingMode,
    packageOverage: d.packageOverage,
    ratePaisePerMin: d.rate,
    maxConcurrentCalls: d.maxConcurrentCalls,
    billingNotes: d.billingNotes || null,
    ...(superAdmin && d.creditLimit !== undefined ? { creditLimitPaise: d.creditLimit ?? 0 } : {}),
    ...(superAdmin && t.kind === "merchant" && d.childRate !== undefined ? { childRatePaisePerMin: d.childRate } : {}),
  };
  await prisma.organization.update({ where: { id: t.id }, data });
  await auditBoth(me, t.id, "manage.org_update", { ...data, billingNotes: undefined });
  refresh(t.id);
  return ok(`Saved. Price: ${d.rate === null ? "default rate" : `${formatPaise(d.rate)}/min`} · ${d.billingMode === "package" ? "package billing" : "per-minute billing"}.`);
}

export async function setManagedOrgActive(_p: ActionState, fd: FormData): Promise<ActionState> {
  const r = await target(fd);
  if ("error" in r) return fail(r.error);
  const { me, t } = r;
  const active = fd.get("active") === "true";
  await prisma.organization.update({ where: { id: t.id }, data: { active, suspendedAt: active ? null : new Date() } });
  await auditBoth(me, t.id, active ? "manage.org_activate" : "manage.org_suspend", {});
  refresh(t.id);
  return ok(active ? "Activated." : "Suspended: its members are signed out and calls stop.");
}

/** Permanently delete a sub-merchant / merchant with all its data. Refused while it still has sub-merchants. */
export async function deleteManagedOrg(_p: ActionState, fd: FormData): Promise<ActionState> {
  const r = await target(fd);
  if ("error" in r) return fail(r.error);
  const { me, t } = r;
  if (String(fd.get("confirm") ?? "").trim() !== t.name) return fail(`Type the exact name "${t.name}" to confirm.`);
  if (t.active) return fail("Suspend the workspace first, then delete it.");
  const children = await prisma.organization.count({ where: { parentId: t.id } });
  if (children > 0) return fail(`It still has ${children} sub-merchant${children === 1 ? "" : "s"}. Move or delete them first.`);
  await audit(me.orgId, me.id, "manage.org_delete", "Organization", t.id, { name: t.name });
  await prisma.organization.delete({ where: { id: t.id } });
  refresh();
  return ok(`Deleted ${t.name}.`);
}

// ---------------------------------------------------------------- balance

const Adjust = z.object({
  direction: z.enum(["add", "deduct"]),
  kind: z.enum(["adjustment", "recharge", "promo", "refund"]),
  amount: money("Amount", { min: 1 }),
  reason: z.string().trim().min(3, "Give a reason (kept in the ledger)").max(300),
  requestId: z.string().trim().max(80).optional(),
});

export async function adjustManagedBalance(_p: ActionState, fd: FormData): Promise<ActionState> {
  const r = await target(fd);
  if ("error" in r) return fail(r.error);
  const { me, t } = r;
  if (!hit(`adjust:${me.id}`, 60, 60 * 60_000).ok) return fail("Too many changes in a short time.");
  const parsed = Adjust.safeParse(Object.fromEntries(fd));
  if (!parsed.success) return fail(issues(parsed.error));
  const d = parsed.data;
  if (d.direction === "deduct" && d.kind !== "adjustment") return fail("Only an adjustment can deduct money.");
  const signed = d.direction === "add" ? d.amount : -d.amount;
  try {
    // requestId (a random id the form sends once) makes a double-click or retry apply only once.
    const res = await creditWallet(t.id, { kind: d.kind, amountPaise: signed, note: d.reason, createdById: me.id, reference: d.requestId ? `adj:${me.id}:${d.requestId}` : null });
    if (res.duplicate) return ok("Already applied.");
    await auditBoth(me, t.id, "manage.balance_adjust", { amountPaise: signed, kind: d.kind, reason: d.reason, balanceAfterPaise: res.balancePaise });
    refresh(t.id);
    return ok(`${signed > 0 ? "Added" : "Deducted"} ${formatPaise(Math.abs(signed))}. New balance ${formatPaise(res.balancePaise)}.`);
  } catch (e) {
    return fail(e instanceof Error ? e.message : "Could not change the balance.");
  }
}

// ---------------------------------------------------------------- packages for a workspace

export async function assignManagedPackage(_p: ActionState, fd: FormData): Promise<ActionState> {
  const r = await target(fd);
  if ("error" in r) return fail(r.error);
  const { me, t } = r;
  const packageId = z.string().uuid().safeParse(fd.get("packageId"));
  const paidFrom = z.enum(["wallet", "manual", "promo"]).safeParse(fd.get("paidFrom"));
  if (!packageId.success || !paidFrom.success) return fail("Choose a package and how it is paid.");
  const pkg = await prisma.package.findUnique({ where: { id: packageId.data }, select: { ownerOrgId: true, name: true } });
  if (!pkg || !canAssignPackage(me.actor, pkg.ownerOrgId, { id: t.id, kind: t.kind, parentId: t.parentId })) return fail("This package cannot be given to that workspace.");
  try {
    const res = await assignPackage({
      orgId: t.id, packageId: packageId.data, paidFrom: paidFrom.data, actorUserId: me.id, autoRenew: fd.get("autoRenew") === "on",
      reference: (() => { const rid = String(fd.get("requestId") ?? "").trim(); return rid ? `assign:${me.id}:${rid}`.slice(0, 120) : null; })(),
      note: String(fd.get("note") ?? "").slice(0, 300) || null,
    });
    if (res.duplicate) return ok("Already assigned.");
    await auditBoth(me, t.id, "manage.package_assign", { packageId: packageId.data, name: pkg.name, paidFrom: paidFrom.data, assignmentId: res.assignment.id });
    refresh(t.id);
    return ok(`${pkg.name} assigned: ${Math.floor(res.assignment.secondsTotal / 60)} min until ${res.assignment.expiresAt.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" })}.`);
  } catch (e) {
    return fail(e instanceof BillingError ? e.message : e instanceof Error ? e.message.slice(0, 200) : "Could not assign the package.");
  }
}

export async function cancelManagedPackage(_p: ActionState, fd: FormData): Promise<ActionState> {
  const r = await target(fd);
  if ("error" in r) return fail(r.error);
  const { me, t } = r;
  const id = z.string().uuid().safeParse(fd.get("assignmentId"));
  if (!id.success) return fail("Package not found.");
  if (!(await cancelPackageAssignment(t.id, id.data))) return fail("That package is not active.");
  await auditBoth(me, t.id, "manage.package_cancel", { assignmentId: id.data });
  refresh(t.id);
  return ok("Package cancelled.");
}

// ---------------------------------------------------------------- the actor's own packages (catalogue)

const PackageForm = z.object({
  id: z.string().uuid().optional().or(z.literal("").transform(() => undefined)),
  name: z.string().trim().min(2, "Name is required").max(80),
  description: z.string().trim().max(300).optional(),
  minutes: z.coerce.number().int("Minutes must be a whole number").min(1, "At least 1 minute").max(10_000_000),
  price: money("Price"),
  validityDays: z.coerce.number().int().min(1, "At least 1 day").max(3650),
  active: z.string().optional().transform((v) => v === "on" || v === "true"),
});

export async function savePackage(_p: ActionState, fd: FormData): Promise<ActionState> {
  const me = await currentActor();
  if (!canOwnPackages(me.actor)) return fail("Only the Super Admin and merchant admins sell packages.");
  const parsed = PackageForm.safeParse(Object.fromEntries(fd));
  if (!parsed.success) return fail(issues(parsed.error));
  const d = parsed.data;
  const data = { name: d.name, description: d.description || null, minutes: d.minutes, pricePaise: d.price, validityDays: d.validityDays, active: d.active };
  if (d.id) {
    // Only the owner can edit; sold assignments keep their own copy of minutes and price.
    const r = await prisma.package.updateMany({ where: { id: d.id, ownerOrgId: me.orgId, deletedAt: null }, data });
    if (r.count !== 1) return fail("Package not found.");
  } else {
    await prisma.package.create({ data: { ...data, ownerOrgId: me.orgId } });
  }
  await audit(me.orgId, me.id, d.id ? "package.update" : "package.create", "Package", d.id ?? d.name, data);
  revalidatePath("/app/manage/packages");
  return ok(`Saved ${d.name}: ${d.minutes.toLocaleString("en-IN")} min for ${formatPaise(d.price)}, valid ${d.validityDays} days.`);
}

export async function archivePackage(_p: ActionState, fd: FormData): Promise<ActionState> {
  const me = await currentActor();
  if (!canOwnPackages(me.actor)) return fail("Only the Super Admin and merchant admins sell packages.");
  const id = z.string().uuid().safeParse(fd.get("id"));
  if (!id.success) return fail("Package not found.");
  const r = await prisma.package.updateMany({ where: { id: id.data, ownerOrgId: me.orgId, deletedAt: null }, data: { deletedAt: new Date(), active: false } });
  if (r.count !== 1) return fail("Package not found.");
  await audit(me.orgId, me.id, "package.delete", "Package", id.data);
  revalidatePath("/app/manage/packages");
  return ok("Package deleted. Workspaces that already have it keep their minutes until it expires.");
}

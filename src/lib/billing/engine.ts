import "server-only";
import { Prisma } from "@prisma/client";
import { prisma } from "../db";
import { chargePaise, formatPaise } from "../wallet-math";
import {
  chainMaxSeconds, effectiveRate, legMaxSeconds, legReservation, packageExpiry, packageLive, settleLeg, sumReservations,
  type BillingMode, type LegAccount, type LegReservation, type PackageBalance,
} from "./engine-math";

/**
 * Billing engine (database side). Every money movement happens inside one transaction that first locks the
 * Organization rows involved (always in ascending id order, so two transactions can never deadlock), then
 * re-reads balances, then writes the change and its immutable ledger row. See engine-math.ts for the model.
 */

type Tx = Prisma.TransactionClient;

export type PlatformCfg = { defaultRatePaise: number; billingStepSeconds: number; billTestCalls: boolean };

export async function loadPlatformCfg(db: Tx | typeof prisma = prisma): Promise<PlatformCfg> {
  const c = (await db.platformConfig.findUnique({ where: { id: 1 } })) ?? (await prisma.platformConfig.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } }));
  return { defaultRatePaise: c.defaultRatePaise, billingStepSeconds: c.billingStepSeconds, billTestCalls: c.billTestCalls };
}

const ORG_SELECT = {
  id: true, kind: true, parentId: true, usePlatformKeys: true, walletPaise: true, creditLimitPaise: true, ratePaisePerMin: true,
  childRatePaisePerMin: true, billingMode: true, packageOverage: true, maxConcurrentCalls: true, active: true,
} as const;
type OrgRow = Prisma.OrganizationGetPayload<{ select: typeof ORG_SELECT }>;

/** The workspaces that pay for a call in `orgId`: itself and, for a sub-merchant, its merchant. */
export async function billingChain(db: Tx | typeof prisma, orgId: number): Promise<OrgRow[]> {
  const o = await db.organization.findUnique({ where: { id: orgId }, select: ORG_SELECT });
  if (!o) return [];
  if (o.kind === "sub_merchant" && o.parentId) {
    const p = await db.organization.findUnique({ where: { id: o.parentId }, select: ORG_SELECT });
    if (p) return [o, p];
  }
  return [o];
}

/** Row locks on the chain's Organization rows, lowest id first (deadlock-free ordering). */
async function lockOrgs(tx: Tx, ids: number[]) {
  const sorted = [...new Set(ids)].sort((a, b) => a - b);
  await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id" IN (${Prisma.join(sorted)}) ORDER BY "id" FOR UPDATE`;
}

const RESERVATION_WINDOW_MS = 24 * 3_600_000;

/** Reservations held by running (not yet billed) calls of this workspace and of its sub-merchants. */
async function heldFor(db: Tx | typeof prisma, orgId: number, now: Date, excludeCallId?: number) {
  const rows = await db.call.findMany({
    where: {
      billedPaise: null,
      reservation: { not: Prisma.DbNull },
      startedAt: { gte: new Date(now.getTime() - RESERVATION_WINDOW_MS) },
      OR: [{ organizationId: orgId }, { organization: { parentId: orgId } }],
      ...(excludeCallId ? { id: { not: excludeCallId } } : {}),
    },
    select: { reservation: true },
  });
  return sumReservations(rows, orgId);
}

async function livePackages(db: Tx | typeof prisma, orgId: number, now: Date): Promise<PackageBalance[]> {
  const rows = await db.packageAssignment.findMany({
    where: { organizationId: orgId, status: "active", startsAt: { lte: now }, expiresAt: { gt: now } },
    select: { id: true, secondsTotal: true, secondsUsed: true, expiresAt: true, status: true, startsAt: true },
    orderBy: { expiresAt: "asc" },
  });
  return rows.filter((p) => packageLive(p, now));
}

function rateOf(o: OrgRow, chain: OrgRow[], cfg: PlatformCfg) {
  const parent = chain.find((c) => c.id === o.parentId);
  return effectiveRate(o.ratePaisePerMin, parent?.childRatePaisePerMin, cfg.defaultRatePaise);
}

async function legAccounts(db: Tx | typeof prisma, chain: OrgRow[], cfg: PlatformCfg, now: Date, opts: { free?: boolean; excludeCallId?: number } = {}): Promise<LegAccount[]> {
  return Promise.all(chain.map(async (o) => {
    const unbilled = o.usePlatformKeys || o.kind === "platform" || Boolean(opts.free);
    if (unbilled) {
      return { orgId: o.id, unbilled, walletPaise: o.walletPaise, creditLimitPaise: o.creditLimitPaise, ratePaisePerMin: 0, billingMode: "per_minute" as BillingMode, packageOverage: false, packageSecondsLeft: 0, reservedPaise: 0, reservedPackageSeconds: 0 };
    }
    const [pkgs, held] = await Promise.all([livePackages(db, o.id, now), heldFor(db, o.id, now, opts.excludeCallId)]);
    return {
      orgId: o.id,
      unbilled,
      walletPaise: o.walletPaise,
      creditLimitPaise: o.creditLimitPaise,
      ratePaisePerMin: rateOf(o, chain, cfg),
      billingMode: (o.billingMode === "package" ? "package" : "per_minute") as BillingMode,
      packageOverage: o.packageOverage,
      packageSecondsLeft: pkgs.reduce((s, p) => s + Math.max(0, p.secondsTotal - p.secondsUsed), 0),
      reservedPaise: held.paise,
      reservedPackageSeconds: held.packageSeconds,
    };
  }));
}

export type Allowance = { ok: true; maxSeconds: number } | { ok: false; message: string };

/** Why a call may not start, in the customer's words (the merchant's own balance is never disclosed). */
function refusal(legs: LegAccount[], chain: OrgRow[], stepSeconds: number): string {
  const own = legs[0];
  if (own && legs.length > 1 && legMaxSeconds(own, stepSeconds, 1) > 0) return "Calling is paused for your account. Please contact your provider.";
  if (chain[0]?.billingMode === "package" && !chain[0]?.packageOverage) return "Your call minutes are used up or your package has expired. Renew your package to make calls.";
  return `Your wallet balance is ${formatPaise(own?.walletPaise ?? 0)}. Recharge your wallet to make calls.`;
}

/** Read-only check: may a call start now, and for how long? (No lock; reserveCall re-checks atomically.) */
export async function previewAllowance(orgId: number, capSec: number, opts: { test?: boolean } = {}, now = new Date()): Promise<Allowance> {
  const [chain, cfg] = await Promise.all([billingChain(prisma, orgId), loadPlatformCfg()]);
  if (!chain.length) return { ok: false, message: "Workspace not found." };
  if (chain.some((o) => !o.active)) return { ok: false, message: "This account is suspended." };
  const legs = await legAccounts(prisma, chain, cfg, now, { free: opts.test && !cfg.billTestCalls });
  const max = chainMaxSeconds(legs, cfg.billingStepSeconds, capSec);
  return max > 0 ? { ok: true, maxSeconds: max } : { ok: false, message: refusal(legs, chain, cfg.billingStepSeconds) };
}

const LIVE_STATUSES = ["queued", "ringing", "in-progress", "forwarding"];

/**
 * Atomically hold money / package minutes for one call that is about to start, and fix its maximum length.
 * Locks the paying workspaces so two calls starting at the same moment see each other's holds.
 * Idempotent: a call that already holds a reservation gets the same answer again.
 */
export async function reserveCall(orgId: number, callId: number, capSec: number, opts: { test?: boolean } = {}, now = new Date()): Promise<Allowance> {
  return prisma.$transaction(async (tx) => {
    const chain = await billingChain(tx, orgId);
    if (!chain.length) return { ok: false, message: "Workspace not found." } as const;
    await lockOrgs(tx, chain.map((o) => o.id));
    const locked = await billingChain(tx, orgId); // fresh balances under the lock
    if (locked.some((o) => !o.active)) return { ok: false, message: "This account is suspended." } as const;
    const call = await tx.call.findFirst({ where: { id: callId, organizationId: orgId }, select: { id: true, reservedSeconds: true, billedPaise: true } });
    if (!call) return { ok: false, message: "Call not found." } as const;
    if (call.reservedSeconds !== null) return { ok: true, maxSeconds: call.reservedSeconds } as const;

    // Workspace concurrency limit (on top of the dialer's own Settings.maxConcurrent).
    const limit = locked[0].maxConcurrentCalls;
    if (limit !== null && limit !== undefined) {
      const live = await tx.call.count({ where: { organizationId: orgId, endedAt: null, status: { in: LIVE_STATUSES }, reservedSeconds: { not: null }, id: { not: callId } } });
      if (live >= limit) return { ok: false, message: `Your account allows ${limit} call${limit === 1 ? "" : "s"} at the same time. Wait for a call to finish.` } as const;
    }

    const cfg = await loadPlatformCfg(tx);
    const legs = await legAccounts(tx, locked, cfg, now, { free: opts.test && !cfg.billTestCalls, excludeCallId: callId });
    const max = chainMaxSeconds(legs, cfg.billingStepSeconds, capSec);
    if (max <= 0) return { ok: false, message: refusal(legs, locked, cfg.billingStepSeconds) } as const;
    const reservation: LegReservation[] = legs.map((l) => legReservation(l, max));
    await tx.call.update({ where: { id: callId }, data: { reservedSeconds: max, reservation: reservation as unknown as Prisma.InputJsonValue } });
    return { ok: true, maxSeconds: max } as const;
  });
}

export type SettleResult = { charged: boolean; legs: { orgId: number; amountPaise: number; packageSeconds: number; walletSeconds: number }[] };

/**
 * Bill a finished call exactly once, for every paying workspace. `billedSeconds` comes from the provider's
 * own record (never the browser). The call row is claimed first (billedPaise null → value), so a second
 * attempt (webhook + sync + reconcile running together) bills nothing.
 */
export async function settleCall(orgId: number, callId: number, billedSeconds: number, opts: { free?: boolean; note?: string | null } = {}, now = new Date()): Promise<SettleResult> {
  try {
    return await prisma.$transaction(async (tx) => {
      const chain0 = await billingChain(tx, orgId);
      if (!chain0.length) return { charged: false, legs: [] };
      await lockOrgs(tx, chain0.map((o) => o.id));
      const chain = await billingChain(tx, orgId);
      const cfg = await loadPlatformCfg(tx);

      const results: SettleResult["legs"] = [];
      const writes: (() => Promise<unknown>)[] = [];
      for (const o of chain) {
        const unbilled = o.usePlatformKeys || o.kind === "platform" || Boolean(opts.free);
        const rate = unbilled ? 0 : rateOf(o, chain, cfg);
        const pkgs = unbilled ? [] : await livePackages(tx, o.id, now);
        const billingMode = (o.billingMode === "package" ? "package" : "per_minute") as BillingMode;
        const s = settleLeg(rate, pkgs, billedSeconds, { unbilled, billingMode, packageOverage: o.packageOverage });
        results.push({ orgId: o.id, amountPaise: s.amountPaise, packageSeconds: s.takes.reduce((a, t) => a + t.seconds, 0), walletSeconds: s.walletSeconds });
        if (unbilled) continue;
        writes.push(async () => {
          for (const t of s.takes) {
            // Guarded: never use more seconds than the package has (the CHECK constraint backs this up).
            const done = await tx.$executeRaw`UPDATE "PackageAssignment"
              SET "secondsUsed" = "secondsUsed" + ${t.seconds},
                  "status" = CASE WHEN "secondsUsed" + ${t.seconds} >= "secondsTotal" THEN 'exhausted' ELSE "status" END,
                  "updatedAt" = NOW()
              WHERE "id" = ${t.id}::uuid AND "organizationId" = ${o.id} AND "secondsUsed" + ${t.seconds} <= "secondsTotal"`;
            if (done !== 1) throw new Error("package balance changed during settlement");
          }
          const before = o.walletPaise;
          const after = before - s.amountPaise;
          if (s.amountPaise > 0) await tx.organization.update({ where: { id: o.id }, data: { walletPaise: { decrement: s.amountPaise } } });
          await tx.walletTransaction.create({
            data: {
              organizationId: o.id,
              kind: o.id === orgId ? "call" : "resale",
              amountPaise: -s.amountPaise,
              balanceBeforePaise: before,
              balanceAfterPaise: after,
              callId,
              billedSeconds,
              ratePaisePerMin: rate,
              packageSeconds: s.takes.reduce((a, t) => a + t.seconds, 0) || null,
              packageAssignmentId: s.takes[0]?.id ?? null,
              note: (o.id === orgId ? opts.note : `Sub-merchant call (workspace ${orgId})`)?.slice(0, 300) ?? null,
            },
          });
        });
      }

      const own = results.find((r) => r.orgId === orgId)!;
      const claimed = await tx.call.updateMany({ where: { id: callId, organizationId: orgId, billedPaise: null }, data: { billedPaise: own.amountPaise, billedSeconds } });
      if (claimed.count !== 1) return { charged: false, legs: [] };
      for (const w of writes) await w();
      return { charged: true, legs: results };
    });
  } catch (e) {
    // Unique (organizationId, callId) on the ledger: a parallel settlement already billed this call.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return { charged: false, legs: [] };
    throw e;
  }
}

// ---------------------------------------------------------------- packages

export class BillingError extends Error {}

/**
 * Give a package to a workspace. `paidFrom: "wallet"` takes the price from the workspace's wallet in the same
 * transaction (refused if that would go below the allowed floor). `reference` makes the request idempotent.
 */
export async function assignPackage(input: {
  orgId: number;
  packageId: string;
  paidFrom: "wallet" | "manual" | "promo";
  actorUserId: number | null;
  reference?: string | null;
  autoRenew?: boolean;
  note?: string | null;
  /** Renewal: start when the current one ends instead of now. */
  startsAt?: Date;
  renewedFromId?: string | null;
}, now = new Date()) {
  const pkg = await prisma.package.findUnique({ where: { id: input.packageId } });
  if (!pkg || pkg.deletedAt || !pkg.active) throw new BillingError("This package is not available.");
  const ref = input.reference?.slice(0, 120) || null;
  if (ref) {
    const existing = await prisma.packageAssignment.findUnique({ where: { reference: ref } });
    if (existing) return { assignment: existing, duplicate: true };
  }
  const startsAt = input.startsAt && input.startsAt > now ? input.startsAt : now;
  try {
    return await prisma.$transaction(async (tx) => {
      await lockOrgs(tx, [input.orgId]);
      const o = await tx.organization.findUnique({ where: { id: input.orgId }, select: { id: true, active: true, walletPaise: true, creditLimitPaise: true } });
      if (!o) throw new BillingError("Workspace not found.");
      if (!o.active) throw new BillingError("This account is suspended.");
      if (input.paidFrom === "wallet" && pkg.pricePaise > 0) {
        if (pkg.currency !== "INR") throw new BillingError("Only INR packages can be paid from the wallet.");
        if (o.walletPaise + o.creditLimitPaise < pkg.pricePaise) throw new BillingError(`Not enough balance: the package costs ${formatPaise(pkg.pricePaise)}, the wallet has ${formatPaise(o.walletPaise)}.`);
      }
      const assignment = await tx.packageAssignment.create({
        data: {
          organizationId: o.id, packageId: pkg.id, name: pkg.name, secondsTotal: pkg.minutes * 60, pricePaise: pkg.pricePaise, currency: pkg.currency,
          startsAt, expiresAt: packageExpiry(startsAt, pkg.validityDays), paidFrom: input.paidFrom, autoRenew: Boolean(input.autoRenew),
          reference: ref, assignedById: input.actorUserId, note: input.note?.slice(0, 300) || null, renewedFromId: input.renewedFromId ?? null,
        },
      });
      if (input.paidFrom === "wallet" && pkg.pricePaise > 0) {
        await tx.organization.update({ where: { id: o.id }, data: { walletPaise: { decrement: pkg.pricePaise } } });
        await tx.walletTransaction.create({
          data: { organizationId: o.id, kind: "package", amountPaise: -pkg.pricePaise, balanceBeforePaise: o.walletPaise, balanceAfterPaise: o.walletPaise - pkg.pricePaise, packageAssignmentId: assignment.id, note: `Package: ${pkg.name} (${pkg.minutes} min, ${pkg.validityDays} days)`.slice(0, 300), createdById: input.actorUserId, reference: ref ? `pkg:${ref}`.slice(0, 120) : null },
        });
      }
      return { assignment, duplicate: false };
    });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002" && ref) {
      const existing = await prisma.packageAssignment.findUnique({ where: { reference: ref } });
      if (existing) return { assignment: existing, duplicate: true };
    }
    throw e;
  }
}

/** Cancel a package (unused minutes are forfeited; refunds are a separate, explicit wallet adjustment). */
export async function cancelPackageAssignment(orgId: number, assignmentId: string) {
  const r = await prisma.packageAssignment.updateMany({ where: { id: assignmentId, organizationId: orgId, status: "active" }, data: { status: "cancelled", autoRenew: false } });
  return r.count === 1;
}

/**
 * Background job: expire packages past their date, renew the ones set to auto-renew (paid from the wallet;
 * a renewal that cannot be paid is skipped and the package simply expires). Idempotent per package.
 */
export async function expirePackages(now = new Date()): Promise<{ expired: number; renewed: number; failedRenewals: number }> {
  const due = await prisma.packageAssignment.findMany({ where: { status: { in: ["active", "exhausted"] }, expiresAt: { lte: now } }, orderBy: { expiresAt: "asc" }, take: 500, select: { id: true, organizationId: true, packageId: true, autoRenew: true } });
  let renewed = 0;
  let failedRenewals = 0;
  for (const p of due) {
    if (p.autoRenew && p.packageId) {
      try {
        const r = await assignPackage({ orgId: p.organizationId, packageId: p.packageId, paidFrom: "wallet", actorUserId: null, reference: `renew:${p.id}`, autoRenew: true, renewedFromId: p.id, note: "Automatic renewal" }, now);
        if (!r.duplicate) renewed++;
      } catch {
        failedRenewals++;
      }
    }
  }
  const expired = await prisma.packageAssignment.updateMany({ where: { id: { in: due.map((d) => d.id) }, status: { in: ["active", "exhausted"] } }, data: { status: "expired" } });
  return { expired: expired.count, renewed, failedRenewals };
}

export type PackageSummary = {
  active: { id: string; name: string; minutesTotal: number; minutesUsed: number; minutesLeft: number; expiresAt: Date; autoRenew: boolean; pricePaise: number }[];
  minutesTotal: number;
  minutesUsed: number;
  minutesLeft: number;
  nextExpiry: Date | null;
};

/** Minutes a workspace has in live packages (for dashboards). */
export async function packageSummary(orgId: number, now = new Date()): Promise<PackageSummary> {
  const rows = await prisma.packageAssignment.findMany({ where: { organizationId: orgId, status: "active", startsAt: { lte: now }, expiresAt: { gt: now } }, orderBy: { expiresAt: "asc" } });
  const active = rows.map((r) => ({
    id: r.id, name: r.name, minutesTotal: Math.floor(r.secondsTotal / 60), minutesUsed: Math.ceil(r.secondsUsed / 60),
    minutesLeft: Math.floor(Math.max(0, r.secondsTotal - r.secondsUsed) / 60), expiresAt: r.expiresAt, autoRenew: r.autoRenew, pricePaise: r.pricePaise,
  }));
  return {
    active,
    minutesTotal: active.reduce((s, a) => s + a.minutesTotal, 0),
    minutesUsed: active.reduce((s, a) => s + a.minutesUsed, 0),
    minutesLeft: active.reduce((s, a) => s + a.minutesLeft, 0),
    nextExpiry: active[0]?.expiresAt ?? null,
  };
}

/** Effective per-minute rate a workspace pays (its own, else its merchant's default for sub-merchants, else the platform's). */
export async function effectiveRateFor(orgId: number): Promise<number> {
  const [chain, cfg] = await Promise.all([billingChain(prisma, orgId), loadPlatformCfg()]);
  if (!chain.length) return cfg.defaultRatePaise;
  return rateOf(chain[0], chain, cfg);
}

/** Money a call of `billedSeconds` costs a workspace at `rate` (for previews; settlement uses settleCall). */
export const previewCharge = (billedSeconds: number, rate: number) => chargePaise(billedSeconds, rate);

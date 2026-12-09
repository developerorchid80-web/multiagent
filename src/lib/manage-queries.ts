import "server-only";
import { prisma } from "./db";
import type { Actor } from "./hierarchy-rules";
import { levelOf } from "./hierarchy-rules";
import { packageSummary, effectiveRateFor } from "./billing/engine";

/** Read models for the merchant / Super Admin management pages. All numbers come from the database. */

export type Range = { from: Date; to: Date; label: string; key: string };

/** today | 7d | 30d | custom (from/to as YYYY-MM-DD, India time). Defaults to 30 days. */
export function parseRange(q: { range?: string; from?: string; to?: string }, now = new Date()): Range {
  const day = 86_400_000;
  const istMidnight = (d: Date) => {
    const ist = new Date(d.getTime() + 5.5 * 3_600_000);
    return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - 5.5 * 3_600_000);
  };
  if (q.range === "today") return { from: istMidnight(now), to: now, label: "Today", key: "today" };
  if (q.range === "7d") return { from: new Date(now.getTime() - 7 * day), to: now, label: "Last 7 days", key: "7d" };
  if (q.range === "custom" && q.from && /^\d{4}-\d{2}-\d{2}$/.test(q.from)) {
    const from = new Date(`${q.from}T00:00:00+05:30`);
    const to = q.to && /^\d{4}-\d{2}-\d{2}$/.test(q.to) ? new Date(`${q.to}T23:59:59.999+05:30`) : now;
    if (!Number.isNaN(from.getTime()) && !Number.isNaN(to.getTime()) && from <= to) return { from, to, label: `${q.from} → ${q.to ?? "today"}`, key: "custom" };
  }
  return { from: new Date(now.getTime() - 30 * day), to: now, label: "Last 30 days", key: "30d" };
}

export type OrgUsage = { calls: number; billedMinutes: number; billedPaise: number; failed: number; providerCostCents: number };
const EMPTY: OrgUsage = { calls: 0, billedMinutes: 0, billedPaise: 0, failed: 0, providerCostCents: 0 };

/** Calls, billed minutes, revenue and failures per workspace in a period (excluding browser test calls). */
export async function usageByOrg(orgIds: number[] | "all", range: Pick<Range, "from" | "to">): Promise<Map<number, OrgUsage>> {
  const where = { startedAt: { gte: range.from, lte: range.to }, isTest: false, ...(orgIds === "all" ? {} : { organizationId: { in: orgIds } }) };
  const [all, failed] = await Promise.all([
    prisma.call.groupBy({ by: ["organizationId"], where, _count: { _all: true }, _sum: { billedSeconds: true, billedPaise: true, costCents: true } }),
    prisma.call.groupBy({ by: ["organizationId"], where: { ...where, outcome: "FAILED" }, _count: { _all: true } }),
  ]);
  const m = new Map<number, OrgUsage>();
  for (const r of all) m.set(r.organizationId, { calls: r._count._all, billedMinutes: Math.round((r._sum.billedSeconds ?? 0) / 60), billedPaise: r._sum.billedPaise ?? 0, failed: 0, providerCostCents: r._sum.costCents ?? 0 });
  for (const r of failed) m.set(r.organizationId, { ...(m.get(r.organizationId) ?? EMPTY), failed: r._count._all });
  return m;
}

export type ManagedRow = {
  id: number; name: string; kind: string; parentId: number | null; parentName: string | null; active: boolean;
  walletPaise: number; ratePaisePerMin: number | null; billingMode: string; subCount: number; createdAt: Date; usage: OrgUsage;
};

/** Workspaces the actor manages, with usage in `range`. */
export async function managedList(actor: Actor, range: Range, q?: string): Promise<ManagedRow[]> {
  const level = levelOf(actor);
  if (level !== "super_admin" && level !== "merchant_admin") return [];
  const search = q?.trim() ? { name: { contains: q.trim(), mode: "insensitive" as const } } : {};
  const rows = await prisma.organization.findMany({
    where: level === "super_admin" ? { kind: { not: "platform" }, usePlatformKeys: false, ...search } : { parentId: actor.orgId, kind: "sub_merchant", ...search },
    orderBy: [{ kind: "asc" }, { createdAt: "desc" }],
    take: 300,
    select: { id: true, name: true, kind: true, parentId: true, active: true, walletPaise: true, ratePaisePerMin: true, billingMode: true, createdAt: true, parent: { select: { name: true } }, _count: { select: { children: true } } },
  });
  const usage = await usageByOrg(rows.map((r) => r.id), range);
  return rows.map((r) => ({
    id: r.id, name: r.name, kind: r.kind, parentId: r.parentId, parentName: r.parent?.name ?? null, active: r.active, walletPaise: r.walletPaise,
    ratePaisePerMin: r.ratePaisePerMin, billingMode: r.billingMode, subCount: r._count.children, createdAt: r.createdAt, usage: usage.get(r.id) ?? EMPTY,
  }));
}

/** Everything the billing views show for one workspace. */
export async function billingDetail(orgId: number, range: Range) {
  const [org, pkgs, rate, tx, calls, usage, history] = await Promise.all([
    prisma.organization.findUniqueOrThrow({
      where: { id: orgId },
      select: { id: true, name: true, kind: true, parentId: true, active: true, walletPaise: true, creditLimitPaise: true, ratePaisePerMin: true, childRatePaisePerMin: true, billingMode: true, packageOverage: true, maxConcurrentCalls: true, billingNotes: true, createdAt: true, parent: { select: { id: true, name: true } }, _count: { select: { children: true, agents: true, users: true } } },
    }),
    packageSummary(orgId),
    effectiveRateFor(orgId),
    prisma.walletTransaction.findMany({ where: { organizationId: orgId }, orderBy: { createdAt: "desc" }, take: 25 }),
    prisma.call.findMany({ where: { organizationId: orgId, isTest: false }, orderBy: { startedAt: "desc" }, take: 20, select: { id: true, direction: true, status: true, outcome: true, toNumber: true, fromNumber: true, durationSec: true, billedSeconds: true, billedPaise: true, startedAt: true } }),
    usageByOrg([orgId], range),
    prisma.packageAssignment.findMany({ where: { organizationId: orgId }, orderBy: { createdAt: "desc" }, take: 20 }),
  ]);
  // Lifetime package minutes bought / used (all assignments, including expired ones).
  const lifetime = await prisma.packageAssignment.aggregate({ where: { organizationId: orgId }, _sum: { secondsTotal: true, secondsUsed: true } });
  return {
    org, packages: pkgs, rate, transactions: tx, calls, usage: usage.get(orgId) ?? EMPTY, packageHistory: history,
    purchasedMinutes: Math.floor((lifetime._sum.secondsTotal ?? 0) / 60), packageMinutesUsed: Math.ceil((lifetime._sum.secondsUsed ?? 0) / 60),
  };
}

/** Sub-merchant usage for a merchant's dashboard. */
export async function subMerchantBreakdown(merchantId: number, range: Range) {
  const subs = await prisma.organization.findMany({ where: { parentId: merchantId }, select: { id: true, name: true, walletPaise: true, active: true } });
  const usage = await usageByOrg(subs.map((s) => s.id), range);
  return subs.map((s) => ({ ...s, usage: usage.get(s.id) ?? EMPTY })).sort((a, b) => b.usage.billedPaise - a.usage.billedPaise);
}

/** Platform-wide numbers for the Super Admin dashboard, for one period. */
export async function platformTotals(range: Range) {
  const inRange = { gte: range.from, lte: range.to };
  const [merchants, subs, activeUsers, agents, callAgg, failed, revenue, packageSales, outstanding, activeCampaigns, providerCalls, apiTokensUsed, demoSessions, openOps] = await Promise.all([
    prisma.organization.count({ where: { kind: "merchant", usePlatformKeys: false } }),
    prisma.organization.count({ where: { kind: "sub_merchant" } }),
    prisma.user.count({ where: { active: true, lastLoginAt: inRange } }),
    prisma.agent.count({ where: { active: true, isDemo: false } }),
    prisma.call.aggregate({ where: { startedAt: inRange, isTest: false }, _count: { _all: true }, _sum: { billedSeconds: true, durationSec: true, costCents: true } }),
    prisma.call.count({ where: { startedAt: inRange, isTest: false, outcome: "FAILED" } }),
    // Revenue = what customers were charged for calls + packages bought from the wallet (resale legs are internal).
    prisma.walletTransaction.aggregate({ where: { createdAt: inRange, kind: { in: ["call", "package"] } }, _sum: { amountPaise: true } }),
    prisma.packageAssignment.aggregate({ where: { createdAt: inRange, paidFrom: { in: ["wallet", "manual"] } }, _count: { _all: true }, _sum: { pricePaise: true } }),
    prisma.organization.aggregate({ where: { walletPaise: { lt: 0 } }, _sum: { walletPaise: true }, _count: { _all: true } }),
    prisma.settings.count({ where: { outboundEnabled: true, organization: { active: true } } }),
    prisma.call.count({ where: { startedAt: inRange, providerAccountId: { not: null } } }),
    prisma.apiToken.count({ where: { lastUsedAt: inRange, revokedAt: null } }),
    prisma.liveDemoSession.count({ where: { startedAt: inRange } }),
    prisma.opsEvent.count({ where: { createdAt: inRange, level: "error" } }),
  ]);
  return {
    merchants, subMerchants: subs, activeUsers, agents,
    calls: callAgg._count._all,
    talkMinutes: Math.round((callAgg._sum.durationSec ?? 0) / 60),
    billedMinutes: Math.round((callAgg._sum.billedSeconds ?? 0) / 60),
    providerCostCents: callAgg._sum.costCents ?? 0,
    failedCalls: failed,
    revenuePaise: -(revenue._sum.amountPaise ?? 0),
    packageSales: packageSales._count._all,
    packageSalesPaise: packageSales._sum.pricePaise ?? 0,
    outstandingPaise: -(outstanding._sum.walletPaise ?? 0),
    outstandingAccounts: outstanding._count._all,
    activeCampaigns,
    providerAccountCalls: providerCalls,
    apiTokensUsed,
    demoSessions,
    backendErrors: openOps,
  };
}

/** Calls per day in the range (for the trend chart). */
export async function callsPerDay(range: Range, orgIds?: number[]) {
  const rows = await prisma.call.findMany({
    where: { startedAt: { gte: range.from, lte: range.to }, isTest: false, ...(orgIds ? { organizationId: { in: orgIds } } : {}) },
    select: { startedAt: true, billedSeconds: true },
    take: 50_000,
  });
  const byDay = new Map<string, { calls: number; minutes: number }>();
  for (const r of rows) {
    const k = new Date(r.startedAt.getTime() + 5.5 * 3_600_000).toISOString().slice(0, 10);
    const v = byDay.get(k) ?? { calls: 0, minutes: 0 };
    v.calls++;
    v.minutes += (r.billedSeconds ?? 0) / 60;
    byDay.set(k, v);
  }
  return [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, v]) => ({ day, calls: v.calls, minutes: Math.round(v.minutes) }));
}

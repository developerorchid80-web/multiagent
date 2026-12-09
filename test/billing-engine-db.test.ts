import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/lib/db";
import { loadOrg } from "../src/lib/org";
import { assignPackage, expirePackages, packageSummary, previewAllowance, reserveCall } from "../src/lib/billing/engine";
import { chargeCall, creditWallet } from "../src/lib/wallet";

/**
 * Billing engine on a real Postgres (only when TEST_DATABASE_URL is set; never production).
 * Covers the scenarios in the brief: package (1,000 min / ₹3,000 / 30 days), per-minute (₹5/min),
 * manual adjustments with audit trail, concurrent call settlement, and reseller (merchant ← sub-merchant).
 */
const run = Boolean(process.env.TEST_DATABASE_URL);

describe.skipIf(!run)("billing engine on a real database", () => {
  const orgIds: number[] = [];
  let platformId = 0;

  const key = () => `bill${Date.now()}${Math.random().toString(36).slice(2, 10)}`.padEnd(20, "x").slice(0, 40);
  async function org(data: Record<string, unknown> = {}) {
    const o = await prisma.organization.create({ data: { name: "Billing test", publicKey: key(), ...data } });
    orgIds.unshift(o.id); // children first when cleaning up (parent FK is RESTRICT)
    return o;
  }
  /** An ended call of `sec` seconds that the engine bills from durationSec (provider "dograh": no remote lookup). */
  async function endedCall(orgId: number, sec: number) {
    return prisma.call.create({ data: { organizationId: orgId, direction: "OUTBOUND", provider: "dograh", status: "ended", durationSec: sec, endedAt: new Date() } });
  }

  beforeAll(async () => {
    // Per-minute steps of 60 s so the arithmetic in the scenarios is exact.
    await prisma.platformConfig.upsert({ where: { id: 1 }, update: { billingStepSeconds: 60, defaultRatePaise: 600, billTestCalls: true }, create: { id: 1, billingStepSeconds: 60 } });
    const p = await org({ name: "Platform", kind: "platform", usePlatformKeys: false });
    platformId = p.id;
  });

  afterAll(async () => {
    for (const id of orgIds) await prisma.organization.deleteMany({ where: { id } }).catch(() => undefined);
    await prisma.$disconnect();
  });

  it("Scenario 2 — per-minute: ₹5/min, a 10-minute call costs ₹50, ledger records before/after", async () => {
    const m = await org({ ratePaisePerMin: 500 });
    await creditWallet(m.id, { kind: "recharge", amountPaise: 100_000, reference: `t:${m.id}:r1` });
    const call = await endedCall(m.id, 600);
    expect(await chargeCall((await loadOrg(m.id))!, call.id)).toBe(5_000);
    expect(await chargeCall((await loadOrg(m.id))!, call.id)).toBeNull(); // never twice
    const after = await prisma.organization.findUniqueOrThrow({ where: { id: m.id } });
    expect(after.walletPaise).toBe(95_000);
    const tx = await prisma.walletTransaction.findFirstOrThrow({ where: { organizationId: m.id, callId: call.id } });
    expect(tx).toMatchObject({ kind: "call", amountPaise: -5_000, balanceBeforePaise: 100_000, balanceAfterPaise: 95_000, billedSeconds: 600, ratePaisePerMin: 500 });
  });

  it("Scenario 1 — package: 1,000 min for ₹3,000 valid 30 days; minutes consumed first, then it expires", async () => {
    const m = await org({ ratePaisePerMin: 500, billingMode: "package" });
    const pkg = await prisma.package.create({ data: { ownerOrgId: platformId, name: "Starter", minutes: 1000, pricePaise: 300_000, validityDays: 30 } });
    await creditWallet(m.id, { kind: "recharge", amountPaise: 300_000, reference: `t:${m.id}:r1` });

    // Bought from the wallet, idempotent per reference.
    const a = await assignPackage({ orgId: m.id, packageId: pkg.id, paidFrom: "wallet", actorUserId: null, reference: `buy:${m.id}` });
    const again = await assignPackage({ orgId: m.id, packageId: pkg.id, paidFrom: "wallet", actorUserId: null, reference: `buy:${m.id}` });
    expect(again.duplicate).toBe(true);
    expect((await prisma.organization.findUniqueOrThrow({ where: { id: m.id } })).walletPaise).toBe(0);
    const days = (a.assignment.expiresAt.getTime() - a.assignment.startsAt.getTime()) / 86_400_000;
    expect(days).toBe(30);

    // A 10-minute call uses package minutes, not money.
    const call = await endedCall(m.id, 600);
    expect(await chargeCall((await loadOrg(m.id))!, call.id)).toBe(0);
    const s = await packageSummary(m.id);
    expect(s).toMatchObject({ minutesTotal: 1000, minutesUsed: 10, minutesLeft: 990 });
    const ledger = await prisma.walletTransaction.findMany({ where: { organizationId: m.id }, orderBy: { createdAt: "asc" } });
    expect(ledger.map((t) => [t.kind, t.amountPaise, t.packageSeconds])).toEqual([["recharge", 300_000, null], ["package", -300_000, null], ["call", 0, 600]]);

    // Package-only mode, empty wallet: calls are capped by remaining package minutes.
    expect(await previewAllowance(m.id, 900)).toEqual({ ok: true, maxSeconds: 900 });

    // After expiry no minutes are left and calls stop (no overage allowed).
    await prisma.packageAssignment.update({ where: { id: a.assignment.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const exp = await expirePackages();
    expect(exp.expired).toBeGreaterThanOrEqual(1);
    expect((await prisma.packageAssignment.findUniqueOrThrow({ where: { id: a.assignment.id } })).status).toBe("expired");
    const blocked = await previewAllowance(m.id, 900);
    expect(blocked.ok).toBe(false);
  });

  it("exhausts a package exactly and bills the overflow from the wallet when overage is on", async () => {
    const m = await org({ ratePaisePerMin: 500, billingMode: "package", packageOverage: true });
    const pkg = await prisma.package.create({ data: { ownerOrgId: platformId, name: "Tiny", minutes: 2, pricePaise: 0, validityDays: 30 } });
    await assignPackage({ orgId: m.id, packageId: pkg.id, paidFrom: "promo", actorUserId: null });
    await creditWallet(m.id, { kind: "recharge", amountPaise: 10_000, reference: `t:${m.id}:r1` });
    const call = await endedCall(m.id, 300); // 5 min: 2 from the package, 3 at ₹5
    expect(await chargeCall((await loadOrg(m.id))!, call.id)).toBe(1_500);
    const pa = await prisma.packageAssignment.findFirstOrThrow({ where: { organizationId: m.id } });
    expect(pa).toMatchObject({ secondsUsed: 120, status: "exhausted" });
    expect((await prisma.organization.findUniqueOrThrow({ where: { id: m.id } })).walletPaise).toBe(8_500);
  });

  it("Scenario 3 — manual: admin adds ₹1,000; ledger + previous balance; deductions never overdraw", async () => {
    const m = await org();
    const r = await creditWallet(m.id, { kind: "adjustment", amountPaise: 100_000, note: "Goodwill credit", createdById: 4242 });
    expect(r.balancePaise).toBe(100_000);
    const tx = await prisma.walletTransaction.findFirstOrThrow({ where: { organizationId: m.id } });
    expect(tx).toMatchObject({ kind: "adjustment", amountPaise: 100_000, balanceBeforePaise: 0, balanceAfterPaise: 100_000, note: "Goodwill credit", createdById: 4242 });
    // Deducting more than the balance (credit limit 0) is refused and changes nothing.
    await expect(creditWallet(m.id, { kind: "adjustment", amountPaise: -100_001, note: "too much" })).rejects.toThrow(/Not enough balance/);
    expect((await prisma.organization.findUniqueOrThrow({ where: { id: m.id } })).walletPaise).toBe(100_000);
    // The ledger is append-only: the database refuses edits.
    await expect(prisma.walletTransaction.update({ where: { id: tx.id }, data: { note: "changed" } })).rejects.toThrow();
  });

  it("Scenario 5 — 20 calls finishing at once (each settled twice in parallel): no double billing, exact balance", async () => {
    const m = await org({ ratePaisePerMin: 500 });
    await creditWallet(m.id, { kind: "recharge", amountPaise: 1_000_000, reference: `t:${m.id}:r1` });
    const calls = await Promise.all(Array.from({ length: 20 }, (_, i) => endedCall(m.id, 60 * (i + 1))));
    const o = (await loadOrg(m.id))!;
    await Promise.all(calls.flatMap((c) => [chargeCall(o, c.id), chargeCall(o, c.id)]));
    const expected = calls.reduce((s, _c, i) => s + 500 * (i + 1), 0); // ₹5 × 1..20 minutes
    const after = await prisma.organization.findUniqueOrThrow({ where: { id: m.id } });
    expect(after.walletPaise).toBe(1_000_000 - expected);
    const charges = await prisma.walletTransaction.findMany({ where: { organizationId: m.id, kind: "call" } });
    expect(charges).toHaveLength(20);
    expect(new Set(charges.map((c) => c.callId)).size).toBe(20);
    expect(charges.reduce((s, c) => s + c.amountPaise, 0)).toBe(-expected);
    // Per-call attribution matches the call rows.
    for (const c of await prisma.call.findMany({ where: { organizationId: m.id } })) {
      expect(charges.find((t) => t.callId === c.id)!.amountPaise).toBe(-(c.billedPaise ?? 0));
    }
  });

  it("reservations: parallel call starts can never spend the same balance", async () => {
    const m = await org({ ratePaisePerMin: 600 });
    await creditWallet(m.id, { kind: "recharge", amountPaise: 3_000, reference: `t:${m.id}:r1` }); // pays 5 minutes in total
    const live = await Promise.all(Array.from({ length: 6 }, () => prisma.call.create({ data: { organizationId: m.id, direction: "OUTBOUND", provider: "dograh", status: "queued" } })));
    const held = await Promise.all(live.map((c) => reserveCall(m.id, c.id, 120)));
    const granted = held.filter((h) => h.ok).reduce((s, h) => s + (h.ok ? h.maxSeconds : 0), 0);
    expect(granted).toBeLessThanOrEqual(300);
    expect(held.some((h) => !h.ok)).toBe(true);
    // Re-asking for the same call returns the same hold (idempotent).
    const first = live[held.findIndex((h) => h.ok)];
    expect(await reserveCall(m.id, first.id, 120)).toEqual(held[held.findIndex((h) => h.ok)]);
  });

  it("reseller: a sub-merchant pays its merchant's price and the merchant pays the platform's price", async () => {
    const merchant = await org({ ratePaisePerMin: 300, childRatePaisePerMin: 500 });
    const sub = await org({ kind: "sub_merchant", parentId: merchant.id }); // no own rate → merchant's ₹5 default
    await creditWallet(merchant.id, { kind: "recharge", amountPaise: 10_000, reference: `t:${merchant.id}:r1` });
    await creditWallet(sub.id, { kind: "recharge", amountPaise: 10_000, reference: `t:${sub.id}:r1` });
    const call = await endedCall(sub.id, 120);
    expect(await chargeCall((await loadOrg(sub.id))!, call.id)).toBe(1_000);
    const [m2, s2] = await Promise.all([prisma.organization.findUniqueOrThrow({ where: { id: merchant.id } }), prisma.organization.findUniqueOrThrow({ where: { id: sub.id } })]);
    expect(s2.walletPaise).toBe(9_000); // ₹10 at ₹5/min
    expect(m2.walletPaise).toBe(9_400); // ₹6 at ₹3/min
    expect(await prisma.walletTransaction.findFirst({ where: { organizationId: merchant.id, callId: call.id } })).toMatchObject({ kind: "resale", amountPaise: -600 });

    // An empty merchant wallet pauses its sub-merchants too, without revealing the merchant's balance.
    await creditWallet(merchant.id, { kind: "adjustment", amountPaise: -9_400, note: "drain" });
    const blocked = await previewAllowance(sub.id, 900);
    expect(blocked).toEqual({ ok: false, message: "Calling is paused for your account. Please contact your provider." });
  });
});

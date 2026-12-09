import { describe, expect, it } from "vitest";
import { chainMaxSeconds, effectiveRate, legMaxSeconds, legReservation, settleLeg, sumReservations, takeFromPackages, type LegAccount } from "../src/lib/billing/engine-math";
import { modelIdsFrom } from "../src/lib/ai/registry-parse";

const leg = (o: Partial<LegAccount> = {}): LegAccount => ({
  orgId: 1, unbilled: false, walletPaise: 0, creditLimitPaise: 0, ratePaisePerMin: 500, billingMode: "per_minute", packageOverage: false,
  packageSecondsLeft: 0, reservedPaise: 0, reservedPackageSeconds: 0, ...o,
});

describe("billing engine math", () => {
  it("per-minute: ₹5/min, a 10-minute call costs ₹50", () => {
    expect(settleLeg(500, [], 600, { unbilled: false })).toEqual({ takes: [], walletSeconds: 600, amountPaise: 5_000 });
  });

  it("packages are used earliest-expiry first, the rest from the wallet", () => {
    const soon = { id: "a", secondsTotal: 120, secondsUsed: 60, expiresAt: new Date("2026-12-10") };
    const later = { id: "b", secondsTotal: 600, secondsUsed: 0, expiresAt: new Date("2027-01-10") };
    expect(takeFromPackages([later, soon], 300)).toEqual({ takes: [{ id: "a", seconds: 60, exhausts: true }, { id: "b", seconds: 240, exhausts: false }], remainder: 0 });
    expect(settleLeg(500, [soon], 300, { unbilled: false })).toEqual({ takes: [{ id: "a", seconds: 60, exhausts: true }], walletSeconds: 240, amountPaise: 2_000 });
  });

  it("package-only settlement does not charge the wallet for remainder seconds when packageOverage is false", () => {
    const soon = { id: "a", secondsTotal: 120, secondsUsed: 60, expiresAt: new Date("2026-12-10") };
    expect(settleLeg(500, [soon], 300, { unbilled: false, billingMode: "package", packageOverage: false })).toEqual({
      takes: [{ id: "a", seconds: 60, exhausts: true }],
      walletSeconds: 0,
      amountPaise: 0,
    });
    expect(settleLeg(500, [], 180, { unbilled: false, billingMode: "package", packageOverage: false })).toEqual({
      takes: [],
      walletSeconds: 0,
      amountPaise: 0,
    });
    expect(settleLeg(500, [soon], 300, { unbilled: false, billingMode: "package", packageOverage: true })).toEqual({
      takes: [{ id: "a", seconds: 60, exhausts: true }],
      walletSeconds: 240,
      amountPaise: 2_000,
    });
  });

  it("call length is limited by free money after other calls' holds", () => {
    // ₹30 at ₹6/min = 5 minutes; ₹12 already held by a running call → 3 minutes left.
    expect(legMaxSeconds(leg({ walletPaise: 3_000, ratePaisePerMin: 600, reservedPaise: 1_200 }), 60, 900)).toBe(180);
    expect(legMaxSeconds(leg({ walletPaise: 3_000, ratePaisePerMin: 600, reservedPaise: 3_000 }), 60, 900)).toBe(0);
    // Credit limit lets the balance go below zero only as far as configured.
    expect(legMaxSeconds(leg({ walletPaise: -500, creditLimitPaise: 1_100, ratePaisePerMin: 600 }), 60, 900)).toBe(60);
  });

  it("package-only mode ignores the wallet unless overage is on", () => {
    const pkgOnly = leg({ billingMode: "package", walletPaise: 100_000, packageSecondsLeft: 120 });
    expect(legMaxSeconds(pkgOnly, 60, 900)).toBe(120);
    expect(legMaxSeconds({ ...pkgOnly, packageOverage: true }, 60, 900)).toBe(900);
    expect(legMaxSeconds({ ...pkgOnly, packageSecondsLeft: 0 }, 60, 900)).toBe(0);
  });

  it("a sub-merchant call is limited by its merchant too", () => {
    const sub = leg({ orgId: 2, walletPaise: 100_000 });
    const merchant = leg({ orgId: 1, walletPaise: 600, ratePaisePerMin: 300 }); // 2 minutes at ₹3
    expect(chainMaxSeconds([sub, merchant], 60, 900)).toBe(120);
    expect(chainMaxSeconds([sub, leg({ unbilled: true })], 60, 900)).toBe(900);
  });

  it("reservations hold package seconds first, then money", () => {
    expect(legReservation(leg({ packageSecondsLeft: 90 }), 120)).toEqual({ orgId: 1, packageSeconds: 90, paise: 250 });
    expect(sumReservations([{ reservation: [{ orgId: 1, packageSeconds: 60, paise: 100 }, { orgId: 2, packageSeconds: 0, paise: 50 }] }, { reservation: null }, { reservation: "junk" }], 1)).toEqual({ paise: 100, packageSeconds: 60 });
  });

  it("price: own rate, else the merchant's default for sub-merchants, else the platform's", () => {
    expect(effectiveRate(450, 500, 600)).toBe(450);
    expect(effectiveRate(null, 500, 600)).toBe(500);
    expect(effectiveRate(null, null, 600)).toBe(600);
  });

  it("reads model lists from OpenAI-style and Google-style responses", () => {
    expect(modelIdsFrom({ data: [{ id: "gpt-4.1-mini" }, { id: 3 }] })).toEqual(["gpt-4.1-mini"]);
    expect(modelIdsFrom({ models: [{ name: "models/gemini-2.5-flash" }] })).toEqual(["gemini-2.5-flash"]);
    expect(modelIdsFrom(null)).toEqual([]);
  });
});

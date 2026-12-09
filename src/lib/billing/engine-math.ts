/**
 * Billing engine arithmetic: pure functions (unit-tested), no database. Money is integer paise; time is
 * integer seconds. The database layer (engine.ts) calls these inside row-locked transactions.
 *
 * Model
 *  - A workspace pays for a call from its minute packages first (earliest expiry first), then from its
 *    wallet at its per-minute rate. In "package" billing mode the wallet is only used when overage is on.
 *  - A sub-merchant's call is billed twice, once per "leg": the sub-merchant pays its merchant's selling
 *    price, and the merchant pays the platform's price for the same billed seconds.
 *  - While a call runs, a reservation holds the money / package seconds it may use, so parallel calls can
 *    never spend the same balance twice.
 */

import { chargePaise } from "../wallet-math";

export type BillingMode = "per_minute" | "package";

export type LegAccount = {
  orgId: number;
  /** Platform workspace: never billed. */
  unbilled: boolean;
  walletPaise: number;
  creditLimitPaise: number;
  ratePaisePerMin: number;
  billingMode: BillingMode;
  packageOverage: boolean;
  /** Unused package seconds across active, unexpired packages (before reservations). */
  packageSecondsLeft: number;
  /** Already held by other running calls. */
  reservedPaise: number;
  reservedPackageSeconds: number;
};

export type LegReservation = { orgId: number; packageSeconds: number; paise: number };

const stepOf = (s: number) => Math.max(1, Math.floor(s) || 60);
const floorToStep = (sec: number, step: number) => Math.floor(Math.max(0, sec) / step) * step;

/** May this workspace use the wallet for calls at all? */
export const walletAllowed = (a: Pick<LegAccount, "billingMode" | "packageOverage">) => a.billingMode === "per_minute" || a.packageOverage;

/**
 * The longest a new call may run for one leg (seconds, a whole number of billing steps, at most capSec),
 * after what other running calls already hold. 0 = the call may not start.
 */
export function legMaxSeconds(a: LegAccount, stepSeconds: number, capSec: number): number {
  if (a.unbilled) return capSec;
  const step = stepOf(stepSeconds);
  const pkg = Math.max(0, a.packageSecondsLeft - a.reservedPackageSeconds);
  let walletSec = 0;
  if (walletAllowed(a)) {
    if (a.ratePaisePerMin <= 0) return capSec;
    const money = a.walletPaise + Math.max(0, a.creditLimitPaise) - a.reservedPaise;
    // Whole billing steps the free money pays for.
    walletSec = money > 0 ? Math.floor((money * 60) / (a.ratePaisePerMin * step)) * step : 0;
  }
  const total = floorToStep(pkg, step) + walletSec;
  return Math.min(capSec, total);
}

/** What to hold for a call of `seconds` on one leg: package seconds first, the rest as money. */
export function legReservation(a: LegAccount, seconds: number): LegReservation {
  if (a.unbilled || seconds <= 0) return { orgId: a.orgId, packageSeconds: 0, paise: 0 };
  const pkgFree = Math.max(0, a.packageSecondsLeft - a.reservedPackageSeconds);
  const packageSeconds = Math.min(seconds, pkgFree);
  const rest = seconds - packageSeconds;
  return { orgId: a.orgId, packageSeconds, paise: rest > 0 ? chargePaise(rest, a.ratePaisePerMin) : 0 };
}

/** Longest call every leg pays for: the smallest leg limit. */
export function chainMaxSeconds(legs: LegAccount[], stepSeconds: number, capSec: number): number {
  return legs.reduce((m, a) => Math.min(m, legMaxSeconds(a, stepSeconds, capSec)), capSec);
}

export type PackageBalance = { id: string; secondsTotal: number; secondsUsed: number; expiresAt: Date };
export type PackageTake = { id: string; seconds: number; exhausts: boolean };

/** Take `seconds` from packages, earliest expiry first. Returns what each package gives and the remainder. */
export function takeFromPackages(pkgs: PackageBalance[], seconds: number): { takes: PackageTake[]; remainder: number } {
  let left = Math.max(0, Math.floor(seconds));
  const takes: PackageTake[] = [];
  for (const p of [...pkgs].sort((a, b) => a.expiresAt.getTime() - b.expiresAt.getTime())) {
    if (left <= 0) break;
    const free = Math.max(0, p.secondsTotal - p.secondsUsed);
    if (free <= 0) continue;
    const t = Math.min(free, left);
    takes.push({ id: p.id, seconds: t, exhausts: t === free });
    left -= t;
  }
  return { takes, remainder: left };
}

/** Settlement of one leg: package seconds used, and the wallet charge for the rest. */
export function settleLeg(
  rate: number,
  pkgs: PackageBalance[],
  billedSeconds: number,
  opts: { unbilled: boolean; billingMode?: BillingMode; packageOverage?: boolean },
) {
  if (opts.unbilled || billedSeconds <= 0) return { takes: [] as PackageTake[], walletSeconds: 0, amountPaise: 0 };
  const { takes, remainder } = takeFromPackages(pkgs, billedSeconds);
  const billWallet = walletAllowed({ billingMode: opts.billingMode ?? "per_minute", packageOverage: Boolean(opts.packageOverage) });
  if (!billWallet) return { takes, walletSeconds: 0, amountPaise: 0 };
  return { takes, walletSeconds: remainder, amountPaise: chargePaise(remainder, rate) };
}

/**
 * The per-minute selling price for a workspace: its own rate, else its merchant's default for sub-merchants,
 * else the platform default.
 */
export function effectiveRate(own: number | null | undefined, parentChildRate: number | null | undefined, platformDefault: number): number {
  return own ?? parentChildRate ?? platformDefault;
}

/** Sum what running calls hold for one workspace. Unknown shapes are ignored (never crash billing). */
export function sumReservations(rows: { reservation: unknown }[], orgId: number): { paise: number; packageSeconds: number } {
  let paise = 0;
  let packageSeconds = 0;
  for (const r of rows) {
    if (!Array.isArray(r.reservation)) continue;
    for (const leg of r.reservation as Partial<LegReservation>[]) {
      if (leg?.orgId !== orgId) continue;
      paise += Number.isFinite(leg.paise) ? Number(leg.paise) : 0;
      packageSeconds += Number.isFinite(leg.packageSeconds) ? Number(leg.packageSeconds) : 0;
    }
  }
  return { paise, packageSeconds };
}

/** A package that is valid right now. */
export const packageLive = (p: { status: string; startsAt: Date; expiresAt: Date }, now: Date) =>
  p.status === "active" && p.startsAt.getTime() <= now.getTime() && p.expiresAt.getTime() > now.getTime();

/** Expiry of a package bought now (or renewed from the end of the current one). */
export function packageExpiry(start: Date, validityDays: number): Date {
  return new Date(start.getTime() + Math.max(1, Math.floor(validityDays)) * 86_400_000);
}

import "server-only";
import { cache } from "react";
import { prisma } from "../db";
import { platformConfig } from "../wallet";
import { entitlement, type Entitlement } from "./plans";
import { effectiveRate } from "./engine-math";
import { packageSummary, previewAllowance } from "./engine";

const entitlementOrg = cache((organizationId: number) =>
  prisma.organization.findUnique({
    where: { id: organizationId },
    select: {
      plan: true, subscriptionStatus: true, trialEndsAt: true, currentPeriodEnd: true, usePlatformKeys: true,
      walletPaise: true, creditLimitPaise: true, ratePaisePerMin: true,
      parent: { select: { childRatePaisePerMin: true } },
    },
  }),
);

/**
 * The workspace's current entitlement. Wallet model: every feature is included and the workspace may call
 * while its prepaid balance covers at least one billing step (see lib/wallet.ts).
 */
export const orgEntitlement = cache(async (organizationId: number, now = new Date()): Promise<Entitlement> => {
  const [o, cfg, pkgs] = await Promise.all([entitlementOrg(organizationId), platformConfig(), packageSummary(organizationId, now)]);
  if (!o) return entitlement({ plan: "trial", subscriptionStatus: "expired", trialEndsAt: null, currentPeriodEnd: null }, now);
  const rate = effectiveRate(o.ratePaisePerMin, o.parent?.childRatePaisePerMin, cfg.defaultRatePaise);
  const lowBalancePaise = pkgs.minutesLeft > 0 ? undefined : cfg.lowBalancePaise;
  const base = entitlement({ ...o, lowBalancePaise, minCallPaise: Math.ceil((rate * Math.max(1, cfg.billingStepSeconds)) / 60) }, now);
  if (o.usePlatformKeys) return base;
  // The billing engine is the authority for calls: package minutes, package-only mode, a sub-merchant's
  // merchant and money held by running calls all count.
  const allow = await previewAllowance(organizationId, 60, {}, now);
  if (allow.ok) return { ...base, canCall: true, state: base.state === "empty" ? "wallet" : base.state, message: base.state === "empty" ? null : base.message };
  return { ...base, canCall: false, state: "empty", message: allow.message };
});

export class PlanRequiredError extends Error {}

/** Throws a friendly error when the workspace may not use the product (or a feature) right now. */
export async function requireEntitlement(organizationId: number, feature?: "integrations" | "intelligence" | "calls") {
  const e = await orgEntitlement(organizationId);
  if (!e.active) throw new PlanRequiredError(e.message ?? "Recharge your wallet to continue.");
  if (feature === "calls") {
    if (!(e.canCall ?? e.active)) throw new PlanRequiredError(e.message ?? "Recharge your wallet to make calls.");
    return e;
  }
  if (feature && !e.limits[feature]) {
    throw new PlanRequiredError(feature === "integrations" ? "Google Sheets, n8n and the REST API are in the Growth and Pro plans." : "This feature is not in your plan.");
  }
  return e;
}

/** May the workspace place or take calls right now? */
export const callsAllowed = (e: Entitlement) => e.canCall ?? e.active;

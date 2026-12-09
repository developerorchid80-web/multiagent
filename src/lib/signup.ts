import "server-only";
import { creditWallet, platformConfig } from "./wallet";
import { encrypt, randomToken } from "./crypto";
import { prisma } from "./db";
import { hashPassword } from "./auth/password";
import { INDUSTRIES, industryOf, type IndustryId } from "./industries";
import { TRIAL_DAYS } from "./billing/plans";
import { newPublicKey } from "./org";

/**
 * A new account = a new organization with its own empty CRM, settings, webhook secret and a first agent.
 * What the agent does (industry template + starter FAQ) is chosen in the welcome step after sign-in. The person who signs up becomes its owner (SUPER_ADMIN).
 */
export type OrgHierarchyInput = {
  /** merchant (default, self sign-up or created by the Super Admin) or sub_merchant (created by a merchant). */
  kind?: "merchant" | "sub_merchant";
  parentId?: number | null;
  ratePaisePerMin?: number | null;
  billingMode?: "per_minute" | "package";
  packageOverage?: boolean;
  /** Sub-merchants are funded by their merchant, not by the platform's welcome credit. */
  skipWelcomeCredit?: boolean;
};

export async function createOrganization(input: { company: string; industry?: string; name: string; email: string; password: string; timezone?: string; country?: string } & OrgHierarchyInput) {
  // The industry is chosen inside the app after sign-up (welcome step); a solution page can pre-select it.
  const ind = industryOf(input.industry ?? "general");
  const passwordHash = await hashPassword(input.password);
  const { org, user } = await prisma.$transaction(async (tx) => {
    const org = await tx.organization.create({
      // Every new workspace starts a free trial with all features; after it, a paid plan is needed.
      data: {
        name: input.company, industry: ind.id, publicKey: newPublicKey(), setupDone: false, plan: "trial", subscriptionStatus: "trialing", trialEndsAt: new Date(Date.now() + TRIAL_DAYS * 86_400_000),
        kind: input.kind ?? "merchant",
        parentId: input.kind === "sub_merchant" ? input.parentId ?? null : null,
        ratePaisePerMin: input.ratePaisePerMin ?? null,
        billingMode: input.billingMode ?? "per_minute",
        packageOverage: Boolean(input.packageOverage),
      },
    });
    await tx.settings.create({
      data: {
        organizationId: org.id,
        businessName: input.company,
        webhookSecretEnc: encrypt(randomToken(32)),
        ...(input.timezone ? { timezone: input.timezone } : {}),
        ...(input.country ? { defaultCountry: input.country } : {}),
      },
    });
    // The first agent, from the chosen industry template. More agents can be added on the Agents page.
    await tx.agent.create({ data: { organizationId: org.id, name: "Main agent", industry: ind.id, agentName: ind.agentName, isDefault: true } });
    const user = await tx.user.create({ data: { organizationId: org.id, email: input.email, name: input.name, role: "SUPER_ADMIN", passwordHash } });
    return { org, user };
  });
  // Free starting credit (Admin → Pricing) so a new workspace can try real calls before its first recharge.
  const cfg = await platformConfig().catch(() => null);
  if (cfg && cfg.welcomeCreditPaise > 0 && !input.skipWelcomeCredit && input.kind !== "sub_merchant") {
    await creditWallet(org.id, { kind: "bonus", amountPaise: cfg.welcomeCreditPaise, reference: `welcome:${org.id}`, note: "Welcome credit" }).catch((e) => {
      console.warn("[welcome credit]", org.id, e instanceof Error ? e.message : e);
    });
  }
  return { org, user };
}

export const INDUSTRY_OPTIONS = (Object.keys(INDUSTRIES) as IndustryId[]).map((id) => ({ id, name: INDUSTRIES[id].name }));

"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { audit } from "@/lib/audit";
import { requireUser } from "@/lib/auth/guard";
import { BillingError, assignPackage } from "@/lib/billing/engine";
import { prisma } from "@/lib/db";
import { sellerOf } from "@/lib/billing/sellers";
import { hit } from "@/lib/rate-limit";
import { ADMINS } from "@/lib/roles";
import type { ActionState } from "../actions";

/**
 * A workspace owner buys a minute package with its wallet balance. Only packages its seller offers can be
 * bought: a sub-merchant buys its merchant's packages, everyone else the platform's. The price comes from
 * the database, never from the form.
 */
export async function buyPackage(_p: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireUser(ADMINS);
  if (!hit(`buy-pkg:${user.id}`, 10, 10 * 60_000).ok) return { error: "Too many attempts. Please wait a few minutes.", at: Date.now() };
  const id = z.string().uuid().safeParse(fd.get("packageId"));
  const rid = String(fd.get("requestId") ?? "").trim().slice(0, 60);
  if (!id.success) return { error: "Choose a package.", at: Date.now() };
  const seller = await sellerOf(user.orgId);
  const pkg = seller ? await prisma.package.findFirst({ where: { id: id.data, ownerOrgId: seller, active: true, deletedAt: null } }) : null;
  if (!pkg) return { error: "This package is not available.", at: Date.now() };
  try {
    const r = await assignPackage({ orgId: user.orgId, packageId: pkg.id, paidFrom: "wallet", actorUserId: user.id, reference: rid ? `buy:${user.id}:${rid}` : null, autoRenew: fd.get("autoRenew") === "on" });
    if (!r.duplicate) await audit(user.orgId, user.id, "package.buy", "PackageAssignment", r.assignment.id, { packageId: pkg.id, pricePaise: pkg.pricePaise });
    revalidatePath("/app/billing");
    return { ok: r.duplicate ? "Already bought." : `${pkg.name} is active: ${pkg.minutes.toLocaleString("en-IN")} minutes for ${pkg.validityDays} days.`, at: Date.now() };
  } catch (e) {
    return { error: e instanceof BillingError ? e.message : "The package could not be bought. Please try again.", at: Date.now() };
  }
}

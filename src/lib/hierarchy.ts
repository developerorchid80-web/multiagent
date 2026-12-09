import "server-only";
import { redirect } from "next/navigation";
import { cache } from "react";
import { prisma } from "./db";
import { requireUser, type CurrentUser } from "./auth/guard";
import { forOrg, type TenantDb } from "./tenant";
import { canCreateSubMerchants, canManageOrg, levelOf, type Actor, type OrgKind } from "./hierarchy-rules";

/**
 * Server-side enforcement of the SaaS hierarchy (rules in hierarchy-rules.ts). Every merchant / admin page and
 * action that touches ANOTHER workspace goes through requireManagedOrg(), which re-reads both workspaces from
 * the database: ids sent by the browser are never trusted.
 */

export const orgKindOf = cache(async (orgId: number): Promise<OrgKind> => {
  const o = await prisma.organization.findUnique({ where: { id: orgId }, select: { kind: true, usePlatformKeys: true } });
  if (o?.usePlatformKeys) return "platform";
  return (o?.kind as OrgKind) ?? "merchant";
});

export type ActorUser = CurrentUser & { db: TenantDb; actor: Actor };

export async function currentActor(): Promise<ActorUser> {
  const u = await requireUser();
  return { ...u, actor: { orgId: u.orgId, role: u.role, orgKind: await orgKindOf(u.orgId) } };
}

/** Super Admin (platform owner) or a merchant admin. */
export async function requireMerchantAdmin(): Promise<ActorUser> {
  const u = await currentActor();
  const l = levelOf(u.actor);
  if (l !== "super_admin" && l !== "merchant_admin") redirect("/app?denied=1");
  return u;
}

export class AccessError extends Error {}

export type ManagedOrg = { id: number; name: string; kind: string; parentId: number | null; active: boolean; db: TenantDb };

/** The workspace `targetId`, if the signed-in admin may manage it; otherwise an AccessError (never a leak). */
export async function managedOrg(actor: Actor, targetId: unknown): Promise<ManagedOrg> {
  const id = Number(targetId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new AccessError("Workspace not found.");
  const t = await prisma.organization.findUnique({ where: { id }, select: { id: true, name: true, kind: true, parentId: true, active: true, usePlatformKeys: true } });
  // Same message whether it does not exist or belongs to someone else.
  if (!t || !canManageOrg(actor, { id: t.id, kind: t.usePlatformKeys ? "platform" : t.kind, parentId: t.parentId })) throw new AccessError("Workspace not found.");
  return { id: t.id, name: t.name, kind: t.kind, parentId: t.parentId, active: t.active, db: forOrg(t.id) };
}

/** Workspaces the actor manages: all non-platform ones for the Super Admin, its sub-merchants for a merchant. */
export async function managedOrgIds(actor: Actor): Promise<number[] | "all"> {
  const l = levelOf(actor);
  if (l === "super_admin") return "all";
  if (l === "merchant_admin") return (await prisma.organization.findMany({ where: { parentId: actor.orgId, kind: "sub_merchant" }, select: { id: true } })).map((o) => o.id);
  return [];
}

export { canCreateSubMerchants };

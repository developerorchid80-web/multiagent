/**
 * SaaS hierarchy rules (pure; unit-tested). Three levels:
 *   platform     — the Super Admin's own workspace: manages every merchant and sub-merchant.
 *   merchant     — a reseller / direct customer: its owner manages its OWN sub-merchants only.
 *   sub_merchant — a customer created by one merchant: manages only its own workspace.
 * Roles inside a workspace (SUPER_ADMIN = owner/admin, MANAGER, AGENT, VIEWER) never cross workspaces.
 */

export type OrgKind = "platform" | "merchant" | "sub_merchant";
export const ORG_KINDS: readonly OrgKind[] = ["platform", "merchant", "sub_merchant"];

export type Actor = { orgId: number; role: string; orgKind: OrgKind };
export type TargetOrg = { id: number; kind: string; parentId: number | null };

export type Level = "super_admin" | "merchant_admin" | "sub_merchant_admin" | "member";

export function levelOf(a: Actor): Level {
  if (a.role !== "SUPER_ADMIN") return "member";
  if (a.orgKind === "platform") return "super_admin";
  if (a.orgKind === "merchant") return "merchant_admin";
  return "sub_merchant_admin";
}

export const LEVEL_LABEL: Record<Level, string> = {
  super_admin: "Super Admin",
  merchant_admin: "Merchant admin",
  sub_merchant_admin: "Sub-merchant admin",
  member: "Team member",
};

/**
 * May `actor` manage `target` (edit, suspend, set prices, adjust balance, view its calls and usage)?
 *  - The Super Admin manages every workspace except the platform's own (it already owns that one).
 *  - A merchant admin manages only sub-merchants whose parent is the merchant's own workspace.
 *  - Nobody else manages another workspace.
 */
export function canManageOrg(actor: Actor, target: TargetOrg): boolean {
  if (target.id === actor.orgId) return false; // own workspace is handled by the normal portal pages
  const level = levelOf(actor);
  if (level === "super_admin") return target.kind !== "platform";
  if (level === "merchant_admin") return target.kind === "sub_merchant" && target.parentId === actor.orgId;
  return false;
}

/** May `actor` create sub-merchants (under its own workspace)? */
export const canCreateSubMerchants = (actor: Actor) => levelOf(actor) === "merchant_admin";

/** A package owned by `ownerOrgId` may be given to `target` by `actor`. */
export function canAssignPackage(actor: Actor, pkgOwnerOrgId: number, target: TargetOrg): boolean {
  const level = levelOf(actor);
  if (level === "super_admin") return target.kind !== "platform" && (pkgOwnerOrgId === actor.orgId || pkgOwnerOrgId === target.parentId);
  if (level === "merchant_admin") return pkgOwnerOrgId === actor.orgId && canManageOrg(actor, target);
  return false;
}

/** Package owners: the platform sells to merchants, a merchant sells to its sub-merchants. */
export const canOwnPackages = (actor: Actor) => {
  const l = levelOf(actor);
  return l === "super_admin" || l === "merchant_admin";
};

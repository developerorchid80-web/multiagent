import "server-only";
import { prisma } from "../db";
import { platformOrgId } from "../org";

/** Whose packages a workspace may buy: a sub-merchant's merchant, otherwise the platform. Null = nobody (platform). */
export async function sellerOf(orgId: number): Promise<number | null> {
  const o = await prisma.organization.findUnique({ where: { id: orgId }, select: { kind: true, parentId: true, usePlatformKeys: true } });
  if (!o || o.usePlatformKeys) return null;
  if (o.kind === "sub_merchant" && o.parentId) return o.parentId;
  return platformOrgId();
}

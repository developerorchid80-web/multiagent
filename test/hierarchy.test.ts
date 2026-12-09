import { describe, expect, it } from "vitest";
import { canAssignPackage, canCreateSubMerchants, canManageOrg, levelOf, type Actor } from "../src/lib/hierarchy-rules";

/** SaaS hierarchy rules (Scenario 4: tenant isolation between merchants). Pure, no database. */
describe("hierarchy rules", () => {
  const superAdmin: Actor = { orgId: 1, role: "SUPER_ADMIN", orgKind: "platform" };
  const merchantA: Actor = { orgId: 10, role: "SUPER_ADMIN", orgKind: "merchant" };
  const merchantAManager: Actor = { orgId: 10, role: "MANAGER", orgKind: "merchant" };
  const subOfA = { id: 11, kind: "sub_merchant", parentId: 10 };
  const subOfB = { id: 21, kind: "sub_merchant", parentId: 20 };
  const merchantB = { id: 20, kind: "merchant", parentId: null };
  const platform = { id: 1, kind: "platform", parentId: null };

  it("derives levels from workspace kind and role", () => {
    expect(levelOf(superAdmin)).toBe("super_admin");
    expect(levelOf(merchantA)).toBe("merchant_admin");
    expect(levelOf(merchantAManager)).toBe("member");
    expect(levelOf({ orgId: 11, role: "SUPER_ADMIN", orgKind: "sub_merchant" })).toBe("sub_merchant_admin");
  });

  it("the Super Admin manages every merchant and sub-merchant, but not the platform itself", () => {
    expect(canManageOrg(superAdmin, merchantB)).toBe(true);
    expect(canManageOrg(superAdmin, subOfA)).toBe(true);
    expect(canManageOrg(superAdmin, platform)).toBe(false);
  });

  it("Scenario 4 — merchant A manages only its own sub-merchants, never merchant B or B's sub-merchants", () => {
    expect(canManageOrg(merchantA, subOfA)).toBe(true);
    expect(canManageOrg(merchantA, subOfB)).toBe(false);
    expect(canManageOrg(merchantA, merchantB)).toBe(false);
    expect(canManageOrg(merchantA, platform)).toBe(false);
    // A forged "sub_merchant" kind without the right parent is still refused.
    expect(canManageOrg(merchantA, { id: 99, kind: "sub_merchant", parentId: null })).toBe(false);
    // Its own workspace is not "managed" through these pages.
    expect(canManageOrg(merchantA, { id: 10, kind: "merchant", parentId: null })).toBe(false);
  });

  it("team members and sub-merchants manage nobody", () => {
    expect(canManageOrg(merchantAManager, subOfA)).toBe(false);
    expect(canManageOrg({ orgId: 11, role: "SUPER_ADMIN", orgKind: "sub_merchant" }, { id: 12, kind: "sub_merchant", parentId: 11 })).toBe(false);
    expect(canCreateSubMerchants(merchantAManager)).toBe(false);
    expect(canCreateSubMerchants(merchantA)).toBe(true);
    expect(canCreateSubMerchants(superAdmin)).toBe(false);
  });

  it("packages: merchants sell only their own packages to their own sub-merchants", () => {
    expect(canAssignPackage(merchantA, 10, subOfA)).toBe(true);
    expect(canAssignPackage(merchantA, 1, subOfA)).toBe(false); // platform package
    expect(canAssignPackage(merchantA, 10, subOfB)).toBe(false);
    expect(canAssignPackage(superAdmin, 1, merchantB)).toBe(true);
    expect(canAssignPackage(superAdmin, 10, subOfA)).toBe(true); // on the merchant's behalf
    expect(canAssignPackage(superAdmin, 10, subOfB)).toBe(false);
  });
});

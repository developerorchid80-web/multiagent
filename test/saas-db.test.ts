import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/lib/db";
import { encrypt } from "../src/lib/crypto";
import { AccessError, managedOrg, managedOrgIds } from "../src/lib/hierarchy";
import type { Actor } from "../src/lib/hierarchy-rules";
import { listProviderAccounts, vapiAccountsFor, withVapiFallback, createProviderAccount, assignProviderAccount } from "../src/lib/providers/accounts";
import { allowedModelsFor, modelAllowed, setOrgModels } from "../src/lib/ai/registry";
import { createOrganization } from "../src/lib/signup";
import { DemoError, saveLiveDemoConfig, startLiveDemo, LIVE_DEMO_DEFAULTS } from "../src/lib/live-demo";
import { ProviderError } from "../src/lib/providers/failover";

/** SaaS layers on a real Postgres (TEST_DATABASE_URL only; never production). */
const run = Boolean(process.env.TEST_DATABASE_URL);

describe.skipIf(!run)("SaaS hierarchy, voice accounts, model registry, live demo", () => {
  const orgIds: number[] = [];
  const accountIds: string[] = [];
  let platform = 0, merchantA = 0, merchantB = 0, subA = 0, subB = 0;
  const key = () => `saas${Date.now()}${Math.random().toString(36).slice(2, 10)}`.padEnd(20, "x").slice(0, 40);
  const mk = async (data: Record<string, unknown>) => {
    const o = await prisma.organization.create({ data: { name: "SaaS test", publicKey: key(), ...data } });
    orgIds.unshift(o.id);
    return o.id;
  };

  beforeAll(async () => {
    platform = await mk({ name: "Platform T", kind: "platform" });
    merchantA = await mk({ name: "Merchant A" });
    merchantB = await mk({ name: "Merchant B" });
    subA = await mk({ name: "Sub of A", kind: "sub_merchant", parentId: merchantA });
    subB = await mk({ name: "Sub of B", kind: "sub_merchant", parentId: merchantB });
  });

  afterAll(async () => {
    await prisma.providerAccount.deleteMany({ where: { id: { in: accountIds } } });
    await prisma.llmProvider.deleteMany({ where: { provider: "groq" } });
    for (const id of orgIds) await prisma.organization.deleteMany({ where: { id } }).catch(() => undefined);
    await prisma.$disconnect();
  });

  it("Scenario 4 — merchant A cannot reach merchant B's sub-merchants (same error as 'does not exist')", async () => {
    const a: Actor = { orgId: merchantA, role: "SUPER_ADMIN", orgKind: "merchant" };
    const t = await managedOrg(a, subA);
    expect(t.id).toBe(subA);
    // The scoped client only sees the sub-merchant's rows.
    await prisma.call.create({ data: { organizationId: subB, direction: "INBOUND", provider: "dograh", status: "ended" } });
    expect(await t.db.call.count()).toBe(0);
    await expect(managedOrg(a, subB)).rejects.toThrow(AccessError);
    await expect(managedOrg(a, merchantB)).rejects.toThrow("Workspace not found.");
    await expect(managedOrg(a, 999_999_999)).rejects.toThrow("Workspace not found.");
    await expect(managedOrg(a, "1 OR 1=1")).rejects.toThrow(AccessError);
    expect(await managedOrgIds(a)).toEqual([subA]);
    // A team member of merchant A (not the owner) manages nobody.
    await expect(managedOrg({ ...a, role: "MANAGER" }, subA)).rejects.toThrow(AccessError);
    // The Super Admin reaches both, but never the platform workspace through these pages.
    const sa: Actor = { orgId: platform, role: "SUPER_ADMIN", orgKind: "platform" };
    expect((await managedOrg(sa, subB)).id).toBe(subB);
    await expect(managedOrg(sa, platform)).rejects.toThrow(AccessError);
  });

  it("creates a sub-merchant with its own workspace, owner, settings and agent (no platform welcome credit)", async () => {
    const email = `sub${Date.now()}@example.test`;
    const { org, user } = await createOrganization({ company: "Sub created", name: "Owner", email, password: "Str0ng-pass-123!", kind: "sub_merchant", parentId: merchantA, ratePaisePerMin: 450, billingMode: "package", skipWelcomeCredit: true });
    orgIds.unshift(org.id);
    const row = await prisma.organization.findUniqueOrThrow({ where: { id: org.id }, include: { settings: true, agents: true } });
    expect(row).toMatchObject({ kind: "sub_merchant", parentId: merchantA, ratePaisePerMin: 450, billingMode: "package", walletPaise: 0 });
    expect(row.settings).not.toBeNull();
    expect(row.agents).toHaveLength(1);
    expect(user.role).toBe("SUPER_ADMIN");
    expect(await prisma.walletTransaction.count({ where: { organizationId: org.id } })).toBe(0);
  });

  it("voice accounts: encrypted at rest, never listed in clear, resolved own → merchant → default", async () => {
    const k1 = "11111111-aaaa-bbbb-cccc-000000000001";
    const k2 = "22222222-aaaa-bbbb-cccc-000000000002";
    const def = await createProviderAccount({ label: "Default T", apiKey: k1, isDefault: true });
    const own = await createProviderAccount({ label: "Merchant A key", apiKey: k2 });
    accountIds.push(def.id, own.id);
    const raw = await prisma.providerAccount.findUniqueOrThrow({ where: { id: own.id } });
    expect(raw.apiKeyEnc).not.toContain(k2);
    const listed = JSON.stringify(await listProviderAccounts());
    expect(listed).not.toContain(k1);
    expect(listed).not.toContain(k2);
    expect(listed).toContain("••••0002");

    expect((await vapiAccountsFor(merchantB))[0]?.apiKey).toBe(k1); // default
    await assignProviderAccount(own.id, merchantA);
    expect((await vapiAccountsFor(merchantA))[0]?.apiKey).toBe(k2); // own
    expect((await vapiAccountsFor(subA))[0]?.apiKey).toBe(k2); // inherited from its merchant
    expect((await vapiAccountsFor(subB))[0]?.apiKey).toBe(k1);

    // Fallback goes to the next account on an account-side failure, and counts usage / errors.
    const accounts = [{ id: own.id, apiKey: k2, publicKey: null, label: "a" }, { id: def.id, apiKey: k1, publicKey: null, label: "b" }];
    const r = await withVapiFallback(accounts, async (a) => {
      if (a.apiKey === k2) throw new ProviderError("Out of credits", "vapi", "credits", 402);
      return "placed";
    });
    expect(r).toMatchObject({ result: "placed", account: { id: def.id } });
    const [a1, a2] = await Promise.all([prisma.providerAccount.findUniqueOrThrow({ where: { id: own.id } }), prisma.providerAccount.findUniqueOrThrow({ where: { id: def.id } })]);
    expect([a1.errorsTotal, a2.callsTotal]).toEqual([1, 1]);
    // A bad request is not retried on another account.
    await expect(withVapiFallback(accounts, async () => { throw new ProviderError("Invalid number", "vapi", "request", 400); })).rejects.toThrow("Invalid number");
  });

  it("model registry: workspaces are limited to assigned models; sub-merchants inherit", async () => {
    const p = await prisma.llmProvider.create({ data: { provider: "groq", label: "Groq T", apiKeyEnc: encrypt("gsk_test_key_not_real_123456") } });
    const m1 = await prisma.llmModel.create({ data: { providerId: p.id, model: "openai/gpt-oss-20b", label: "fast" } });
    await prisma.llmModel.create({ data: { providerId: p.id, model: "openai/gpt-oss-120b", label: "smart" } });
    expect((await allowedModelsFor(merchantA))?.length).toBeGreaterThanOrEqual(2);
    await setOrgModels(merchantA, [m1.id]);
    expect((await allowedModelsFor(merchantA))?.map((m) => m.model)).toEqual(["openai/gpt-oss-20b"]);
    expect(await modelAllowed(subA, "groq", "openai/gpt-oss-120b")).toBe(false); // inherited limit
    expect(await modelAllowed(subA, "groq", "openai/gpt-oss-20b")).toBe(true);
    expect(await modelAllowed(merchantB, "groq", "openai/gpt-oss-120b")).toBe(true);
  });

  it("live demo: refuses when off, and enforces per-visitor and daily limits before any provider call", async () => {
    await saveLiveDemoConfig({ ...LIVE_DEMO_DEFAULTS, enabled: false });
    await expect(startLiveDemo("203.0.113.9")).rejects.toMatchObject({ status: 503 });
    await saveLiveDemoConfig({ ...LIVE_DEMO_DEFAULTS, enabled: true, perIpPerHour: 1 });
    const { hashIp } = await import("../src/lib/live-demo");
    await prisma.liveDemoSession.create({ data: { ipHash: hashIp("203.0.113.9") } });
    await expect(startLiveDemo("203.0.113.9")).rejects.toThrow(/this hour/);
    await expect(saveLiveDemoConfig({ ...LIVE_DEMO_DEFAULTS, llmModel: "not-a-model" })).rejects.toBeInstanceOf(DemoError);
    await prisma.liveDemoSession.deleteMany({ where: { ipHash: hashIp("203.0.113.9") } });
    await saveLiveDemoConfig({ ...LIVE_DEMO_DEFAULTS });
  });
});

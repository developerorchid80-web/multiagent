import "server-only";
import { Prisma } from "@prisma/client";
import { prisma } from "../db";
import { decrypt, encrypt } from "../crypto";
import { vapiApi } from "../vapi";

/**
 * Voice-platform accounts (several Vapi accounts / API keys). Keys are AES-256-GCM encrypted at rest and
 * only ever decrypted on the server for an outgoing provider request: listings return a "••••1a2b" hint.
 *
 * Which account a workspace uses: its own assignments (priority order) → its merchant's assignments
 * (sub-merchants inherit) → the default account → the platform's Connections key (previous behaviour).
 * Accounts marked "error" by a failed test are tried last.
 *
 * Note on fallback: a Vapi assistant and phone number live inside ONE Vapi account, so calls that use a
 * synced assistant stay on the account the workspace was synced with (re-run "Activate agents" after moving
 * a workspace to another key). Calls that carry their own inline assistant (live demo, quick test calls) can
 * and do fall back to the next account automatically (withVapiFallback).
 */

export type ProviderAccountView = {
  id: string;
  provider: string;
  label: string;
  keyHint: string;
  hasPublicKey: boolean;
  active: boolean;
  isDefault: boolean;
  status: string;
  lastTestedAt: Date | null;
  lastError: string | null;
  accountInfo: Prisma.JsonValue | null;
  maxConcurrent: number | null;
  callsTotal: number;
  errorsTotal: number;
  lastUsedAt: Date | null;
  assignedOrgs: { id: number; name: string; priority: number }[];
};

const hint = (key: string) => key.trim().slice(-4);

export async function listProviderAccounts(): Promise<ProviderAccountView[]> {
  const rows = await prisma.providerAccount.findMany({
    orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
    include: { assignments: { include: { organization: { select: { id: true, name: true } } }, orderBy: { priority: "asc" } } },
  });
  return rows.map((r) => ({
    id: r.id, provider: r.provider, label: r.label, keyHint: `••••${r.keyHint}`, hasPublicKey: Boolean(r.publicKey), active: r.active, isDefault: r.isDefault,
    status: r.status, lastTestedAt: r.lastTestedAt, lastError: r.lastError, accountInfo: r.accountInfo, maxConcurrent: r.maxConcurrent,
    callsTotal: r.callsTotal, errorsTotal: r.errorsTotal, lastUsedAt: r.lastUsedAt,
    assignedOrgs: r.assignments.map((a) => ({ id: a.organization.id, name: a.organization.name, priority: a.priority })),
  }));
}

export class AccountError extends Error {}

const VAPI_KEY = /^[A-Za-z0-9-]{20,80}$/;

export async function createProviderAccount(input: { label: string; apiKey: string; publicKey?: string | null; isDefault?: boolean; maxConcurrent?: number | null }) {
  const apiKey = input.apiKey.trim();
  if (!VAPI_KEY.test(apiKey)) throw new AccountError("That does not look like a Vapi private API key.");
  if (input.publicKey && !VAPI_KEY.test(input.publicKey.trim())) throw new AccountError("That does not look like a Vapi public key.");
  return prisma.$transaction(async (tx) => {
    if (input.isDefault) await tx.providerAccount.updateMany({ where: { provider: "vapi", isDefault: true }, data: { isDefault: false } });
    const row = await tx.providerAccount.create({
      data: { provider: "vapi", label: input.label.trim().slice(0, 80), apiKeyEnc: encrypt(apiKey), keyHint: hint(apiKey), publicKey: input.publicKey?.trim() || null, isDefault: Boolean(input.isDefault), maxConcurrent: input.maxConcurrent ?? null },
      select: { id: true },
    });
    return row;
  });
}

export async function updateProviderAccount(id: string, input: { label?: string; apiKey?: string | null; publicKey?: string | null; active?: boolean; isDefault?: boolean; maxConcurrent?: number | null }) {
  const data: Prisma.ProviderAccountUpdateInput = {};
  if (input.label !== undefined) data.label = input.label.trim().slice(0, 80);
  if (input.apiKey) {
    const k = input.apiKey.trim();
    if (!VAPI_KEY.test(k)) throw new AccountError("That does not look like a Vapi private API key.");
    data.apiKeyEnc = encrypt(k);
    data.keyHint = hint(k);
    data.status = "untested";
    data.lastError = null;
  }
  if (input.publicKey !== undefined) data.publicKey = input.publicKey?.trim() || null;
  if (input.active !== undefined) data.active = input.active;
  if (input.maxConcurrent !== undefined) data.maxConcurrent = input.maxConcurrent;
  return prisma.$transaction(async (tx) => {
    if (input.isDefault) await tx.providerAccount.updateMany({ where: { provider: "vapi", isDefault: true, id: { not: id } }, data: { isDefault: false } });
    if (input.isDefault !== undefined) data.isDefault = input.isDefault;
    return tx.providerAccount.update({ where: { id }, data, select: { id: true } });
  });
}

export async function deleteProviderAccount(id: string) {
  await prisma.providerAccount.delete({ where: { id } });
}

/**
 * Connectivity test against the real Vapi API: lists assistants and phone numbers (1 item each) with the key,
 * records latency and counts. Never returns the key. Rate limits are respected (2 light GET requests).
 */
export async function testProviderAccount(id: string): Promise<{ ok: boolean; message: string }> {
  const row = await prisma.providerAccount.findUnique({ where: { id } });
  if (!row) throw new AccountError("Account not found.");
  const key = decrypt(row.apiKeyEnc);
  if (!key) {
    await prisma.providerAccount.update({ where: { id }, data: { status: "error", lastError: "The saved key cannot be decrypted (ENCRYPTION_KEY changed?). Paste it again.", lastTestedAt: new Date() } });
    return { ok: false, message: "The saved key cannot be decrypted. Paste it again." };
  }
  const t = Date.now();
  try {
    const [assistants, numbers] = await Promise.all([
      vapiApi<unknown[]>(key, "GET", "/assistant?limit=100"),
      vapiApi<unknown[]>(key, "GET", "/phone-number?limit=100"),
    ]);
    const info = { latencyMs: Date.now() - t, assistants: Array.isArray(assistants) ? assistants.length : null, phoneNumbers: Array.isArray(numbers) ? numbers.length : null, checkedAt: new Date().toISOString() };
    await prisma.providerAccount.update({ where: { id }, data: { status: "ok", lastError: null, lastTestedAt: new Date(), accountInfo: info } });
    return { ok: true, message: `Connected in ${info.latencyMs} ms · ${info.assistants ?? "?"} assistants · ${info.phoneNumbers ?? "?"} phone numbers.` };
  } catch (e) {
    const msg = (e instanceof Error ? e.message : "error").replace(/[A-Za-z0-9-]{24,}/g, "••••").slice(0, 300);
    await prisma.providerAccount.update({ where: { id }, data: { status: "error", lastError: msg, lastTestedAt: new Date(), errorsTotal: { increment: 1 } } });
    return { ok: false, message: msg };
  }
}

export async function assignProviderAccount(accountId: string, orgId: number, priority = 0) {
  await prisma.providerAccountAssignment.upsert({
    where: { providerAccountId_organizationId: { providerAccountId: accountId, organizationId: orgId } },
    update: { priority },
    create: { providerAccountId: accountId, organizationId: orgId, priority },
  });
}

export async function unassignProviderAccount(accountId: string, orgId: number) {
  await prisma.providerAccountAssignment.deleteMany({ where: { providerAccountId: accountId, organizationId: orgId } });
}

export type ResolvedVapiAccount = { id: string; apiKey: string; publicKey: string | null; label: string };

type Row = { id: string; apiKeyEnc: string; publicKey: string | null; label: string; status: string; active: boolean };
const usable = (rows: Row[]) =>
  [...rows.filter((r) => r.active && r.status !== "error"), ...rows.filter((r) => r.active && r.status === "error")]
    .map((r) => ({ id: r.id, apiKey: decrypt(r.apiKeyEnc), publicKey: r.publicKey, label: r.label }))
    .filter((r): r is ResolvedVapiAccount => Boolean(r.apiKey));

/** Accounts a workspace may use, best first (own → merchant's → default). Empty = use the Connections key. */
export async function vapiAccountsFor(orgId: number): Promise<ResolvedVapiAccount[]> {
  const sel = { id: true, apiKeyEnc: true, publicKey: true, label: true, status: true, active: true } as const;
  const own = await prisma.providerAccountAssignment.findMany({ where: { organizationId: orgId, providerAccount: { provider: "vapi" } }, orderBy: { priority: "asc" }, select: { providerAccount: { select: sel } } });
  if (own.length) return usable(own.map((a) => a.providerAccount));
  const o = await prisma.organization.findUnique({ where: { id: orgId }, select: { kind: true, parentId: true } });
  if (o?.kind === "sub_merchant" && o.parentId) {
    const inherited = await prisma.providerAccountAssignment.findMany({ where: { organizationId: o.parentId, providerAccount: { provider: "vapi" } }, orderBy: { priority: "asc" }, select: { providerAccount: { select: sel } } });
    if (inherited.length) return usable(inherited.map((a) => a.providerAccount));
  }
  const def = await prisma.providerAccount.findMany({ where: { provider: "vapi", isDefault: true }, select: sel });
  return usable(def);
}

/** Usage / error counters per account (best effort; never blocks a call). */
export async function recordAccountUse(accountId: string | null | undefined, ok: boolean) {
  if (!accountId) return;
  await prisma.providerAccount.update({ where: { id: accountId }, data: ok ? { callsTotal: { increment: 1 }, lastUsedAt: new Date() } : { errorsTotal: { increment: 1 } } }).catch(() => undefined);
}

/**
 * Run a request with the workspace's accounts in order; on an account-side failure (key, credits, outage)
 * try the next account. Only for requests that do not depend on resources inside one account (inline
 * assistants). A request error (bad number, bad payload) is not retried elsewhere.
 */
export async function withVapiFallback<T>(accounts: ResolvedVapiAccount[], fn: (a: ResolvedVapiAccount) => Promise<T>): Promise<{ result: T; account: ResolvedVapiAccount }> {
  let last: unknown = new AccountError("No voice account is configured.");
  for (const a of accounts) {
    try {
      const result = await fn(a);
      await recordAccountUse(a.id, true);
      return { result, account: a };
    } catch (e) {
      last = e;
      await recordAccountUse(a.id, false);
      const kind = (e as { kind?: string }).kind;
      if (kind === "request") break;
    }
  }
  throw last;
}

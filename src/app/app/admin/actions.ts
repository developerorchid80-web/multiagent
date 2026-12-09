"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { parseAdjustment, parseCommercials, parseModel, parsePricing } from "@/lib/admin/forms";
import { audit } from "@/lib/audit";
import { requirePlatformAdmin } from "@/lib/auth/platform";
import { scrub } from "@/lib/ops";
import { prisma } from "@/lib/db";
import { loadOrg } from "@/lib/org";
import { hit } from "@/lib/rate-limit";
import { PROVIDER_NAME, parseAddNumberForm } from "@/lib/telephony/numbers-core";
import { NumberSetupError, addPhoneNumber, assignPhoneNumber, provision, removePhoneNumber } from "@/lib/telephony/vapi-numbers";
import { syncVapi } from "@/lib/vapi-sync";
import { creditWallet } from "@/lib/wallet";
import { modelAllowed } from "@/lib/ai/registry";
import { formatPaise } from "@/lib/wallet-math";
import type { ActionState } from "../actions";

/**
 * Platform owner actions (Admin console). Every action re-checks the platform admin role on the server.
 * Changes are audited in the admin's own workspace log with the target workspace id in the details.
 */

const ok = (msg: string): ActionState => ({ ok: msg, at: Date.now() });
const fail = (msg: string): ActionState => ({ error: msg, at: Date.now() });
const issues = (e: z.ZodError) => e.issues.map((i) => i.message).join(" · ");

const orgIdOf = (fd: FormData) => {
  const n = Number(String(fd.get("orgId") ?? ""));
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};
const agentIdOf = (fd: FormData) => {
  const n = Number(String(fd.get("agentId") ?? ""));
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};

async function target(fd: FormData) {
  const admin = await requirePlatformAdmin();
  const orgId = orgIdOf(fd);
  if (!orgId) return { admin, error: "Workspace not found." } as const;
  const exists = await prisma.organization.findUnique({ where: { id: orgId }, select: { id: true, name: true, usePlatformKeys: true, active: true } });
  if (!exists) return { admin, error: "Workspace not found." } as const;
  return { admin, orgId, org: exists } as const;
}

const refresh = (orgId?: number) => {
  revalidatePath("/app/admin");
  revalidatePath("/app/admin/workspaces");
  if (orgId) revalidatePath(`/app/admin/workspaces/${orgId}`);
};

// ---------------------------------------------------------------- wallet

export async function adjustWallet(_p: ActionState, fd: FormData): Promise<ActionState> {
  const t = await target(fd);
  if ("error" in t) return fail(t.error!);
  if (!hit(`admin-wallet:${t.admin.id}`, 20, 10 * 60_000).ok) return fail("Too many wallet adjustments in a short time. Wait a few minutes.");
  const parsed = parseAdjustment(fd);
  if (!parsed.success) return fail(issues(parsed.error));
  const d = parsed.data;
  const rid = String(fd.get("requestId") ?? "").trim().slice(0, 60);
  const reference = rid ? `admin:${t.admin.id}:${rid}` : `admin:${t.admin.id}:${crypto.randomUUID()}`;
  try {
    const r = await creditWallet(t.orgId, { kind: d.kind, amountPaise: d.signedPaise, note: d.note, createdById: t.admin.id, reference });
    if (!r.duplicate) {
      await audit(t.admin.orgId, t.admin.id, "admin.wallet_adjust", "Organization", t.orgId, { amountPaise: d.signedPaise, kind: d.kind, note: d.note, balancePaise: r.balancePaise });
    }
    refresh(t.orgId);
    return ok(r.duplicate ? "Already applied." : `${d.signedPaise > 0 ? "Added" : "Deducted"} ${formatPaise(Math.abs(d.signedPaise))}. New balance ${formatPaise(r.balancePaise)}.`);
  } catch (e) {
    return fail(e instanceof Error ? e.message : "Could not change the wallet.");
  }
}

export async function saveCommercials(_p: ActionState, fd: FormData): Promise<ActionState> {
  const t = await target(fd);
  if ("error" in t) return fail(t.error!);
  const parsed = parseCommercials(fd);
  if (!parsed.success) return fail(issues(parsed.error));
  const { ratePaise, creditLimitPaise } = parsed.data;
  await prisma.organization.update({ where: { id: t.orgId }, data: { ratePaisePerMin: ratePaise, creditLimitPaise: creditLimitPaise ?? 0 } });
  await audit(t.admin.orgId, t.admin.id, "admin.commercials", "Organization", t.orgId, { ratePaise, creditLimitPaise: creditLimitPaise ?? 0 });
  refresh(t.orgId);
  return ok(`Saved: ${ratePaise === null ? "platform default rate" : `${formatPaise(ratePaise)}/min`}, credit limit ${formatPaise(creditLimitPaise ?? 0)}.`);
}

export async function setWorkspaceActive(_p: ActionState, fd: FormData): Promise<ActionState> {
  const t = await target(fd);
  if ("error" in t) return fail(t.error!);
  if (t.org.usePlatformKeys) return fail("The platform workspace cannot be suspended.");
  const active = fd.get("active") === "true";
  await prisma.organization.update({ where: { id: t.orgId }, data: { active } });
  await audit(t.admin.orgId, t.admin.id, active ? "admin.workspace_activate" : "admin.workspace_suspend", "Organization", t.orgId);
  refresh(t.orgId);
  return ok(active ? "Workspace activated." : "Workspace suspended: its members are signed out and its numbers stop answering.");
}

// ---------------------------------------------------------------- AI model / voice

export async function assignModel(_p: ActionState, fd: FormData): Promise<ActionState> {
  const t = await target(fd);
  if ("error" in t) return fail(t.error!);
  const parsed = parseModel(fd);
  if (!parsed.success) return fail(parsed.message);
  const { provider, model, voiceId } = parsed.data;
  // AI models registry: a workspace limited to certain models only gets those.
  if (!(await modelAllowed(t.orgId, provider, model))) return fail("This workspace is not allowed that model. Change its models under Admin → AI models.");
  const r = await prisma.agent.updateMany({
    where: { organizationId: t.orgId },
    data: { llmProvider: provider, llmModel: model, ...(voiceId ? { voiceProvider: "vapi", voiceId, voiceModel: null } : {}) },
  });
  await audit(t.admin.orgId, t.admin.id, "admin.assign_model", "Organization", t.orgId, { provider, model, voiceId, agents: r.count });
  refresh(t.orgId);
  return ok(`Applied to ${r.count} agent${r.count === 1 ? "" : "s"}. Press “Activate agents” to update live calls.`);
}

export type SyncLogState = { ok?: string; error?: string; log?: string[]; at?: number } | undefined;

export async function activateAgents(_p: SyncLogState, fd: FormData): Promise<SyncLogState> {
  const t = await target(fd);
  if ("error" in t) return { error: t.error, at: Date.now() };
  if (!hit(`admin-sync:${t.orgId}`, 6, 10 * 60_000).ok) return { error: "Too many runs in a short time. Wait a few minutes.", at: Date.now() };
  const org = await loadOrg(t.orgId);
  if (!org) return { error: "The workspace is suspended. Activate it first.", at: Date.now() };
  try {
    const log = await syncVapi(org);
    await audit(t.admin.orgId, t.admin.id, "admin.sync_agents", "Organization", t.orgId);
    refresh(t.orgId);
    return { ok: "Agents are live.", log: log.map(scrub), at: Date.now() };
  } catch (e) {
    return { error: e instanceof Error ? scrub(e.message).slice(0, 300) : "Could not activate the agents.", at: Date.now() };
  }
}

// ---------------------------------------------------------------- phone numbers

const numberError = (e: unknown) => scrub(e instanceof NumberSetupError ? e.message : `Setup failed: ${e instanceof Error ? e.message.slice(0, 200) : "error"}`);

type NumberTarget = { ok: false; error: string } | { ok: true; admin: Awaited<ReturnType<typeof requirePlatformAdmin>>; orgId: number; live: NonNullable<Awaited<ReturnType<typeof loadOrg>>> };

async function numberTarget(fd: FormData): Promise<NumberTarget> {
  const t = await target(fd);
  if ("error" in t && t.error) return { ok: false, error: t.error };
  if (!t.orgId) return { ok: false, error: "Workspace not found." };
  if (!hit(`admin-numbers:${t.orgId}`, 30, 10 * 60_000).ok) return { ok: false, error: "Too many changes in a short time. Wait a few minutes." };
  const live = await loadOrg(t.orgId);
  if (!live) return { ok: false, error: "The workspace is suspended. Activate it first." };
  return { ok: true, admin: t.admin, orgId: t.orgId, live };
}

export async function addNumberFor(_p: ActionState, fd: FormData): Promise<ActionState> {
  const t = await numberTarget(fd);
  if (!t.ok) return fail(t.error);
  const parsed = parseAddNumberForm(fd);
  if (!parsed.success) return fail(issues(parsed.error));
  const agentId = agentIdOf(fd);
  if (!agentId) return fail("Choose the agent that answers this number.");
  try {
    const row = await addPhoneNumber(t.live, parsed.data, agentId);
    await audit(t.admin.orgId, t.admin.id, "admin.number_add", "PhoneNumber", row.id, { orgId: t.orgId, provider: parsed.data.provider, agentId });
    refresh(t.orgId);
    return row.status === "active" ? ok(`${PROVIDER_NAME[parsed.data.provider]} number assigned${row.number ? `: ${row.number}` : ""}.`) : fail(row.lastError ? scrub(row.lastError) : "Saved, but the setup did not finish. Press Retry.");
  } catch (e) {
    refresh(t.orgId);
    return fail(numberError(e));
  }
}

const uuid = z.string().uuid();

export async function assignNumberFor(_p: ActionState, fd: FormData): Promise<ActionState> {
  const t = await numberTarget(fd);
  if (!t.ok) return fail(t.error);
  const id = uuid.safeParse(fd.get("id"));
  const agentId = agentIdOf(fd);
  if (!id.success || !agentId) return fail("Choose an agent.");
  try {
    await assignPhoneNumber(t.live, id.data, agentId);
    await audit(t.admin.orgId, t.admin.id, "admin.number_assign", "PhoneNumber", id.data, { orgId: t.orgId, agentId });
    refresh(t.orgId);
    return ok("Saved.");
  } catch (e) {
    return fail(numberError(e));
  }
}

export async function retryNumberFor(_p: ActionState, fd: FormData): Promise<ActionState> {
  const t = await numberTarget(fd);
  if (!t.ok) return fail(t.error);
  const id = uuid.safeParse(fd.get("id"));
  if (!id.success) return fail("Invalid number.");
  try {
    await provision(t.live, id.data);
    await audit(t.admin.orgId, t.admin.id, "admin.number_retry", "PhoneNumber", id.data, { orgId: t.orgId });
    refresh(t.orgId);
    return ok("Connected.");
  } catch (e) {
    refresh(t.orgId);
    return fail(numberError(e));
  }
}

export async function removeNumberFor(_p: ActionState, fd: FormData): Promise<ActionState> {
  const t = await numberTarget(fd);
  if (!t.ok) return fail(t.error);
  const id = uuid.safeParse(fd.get("id"));
  if (!id.success) return fail("Invalid number.");
  try {
    await removePhoneNumber(t.live, id.data);
    await audit(t.admin.orgId, t.admin.id, "admin.number_remove", "PhoneNumber", id.data, { orgId: t.orgId });
    refresh(t.orgId);
    return ok("Removed.");
  } catch (e) {
    return fail(numberError(e));
  }
}

// ---------------------------------------------------------------- pricing

export async function savePricing(_p: ActionState, fd: FormData): Promise<ActionState> {
  const admin = await requirePlatformAdmin();
  const parsed = parsePricing(fd);
  if (!parsed.success) return fail(issues(parsed.error));
  const d = parsed.data as { [K in keyof typeof parsed.data]: NonNullable<(typeof parsed.data)[K]> };
  await prisma.platformConfig.upsert({ where: { id: 1 }, update: d, create: { id: 1, ...d } });
  await audit(admin.orgId, admin.id, "admin.pricing", "PlatformConfig", 1, d);
  revalidatePath("/app/admin/pricing");
  refresh();
  return ok(`Saved. New workspaces pay ${formatPaise(d.defaultRatePaise)}/min unless they have their own rate.`);
}

"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { audit } from "@/lib/audit";
import { requirePlatformAdmin } from "@/lib/auth/platform";
import { prisma } from "@/lib/db";
import { hit } from "@/lib/rate-limit";
import {
  AccountError, assignProviderAccount, createProviderAccount, deleteProviderAccount, testProviderAccount, unassignProviderAccount, updateProviderAccount,
} from "@/lib/providers/accounts";
import {
  RegistryError, addLlmModel, deleteLlmModel, removeLlmProviderKey, saveLlmProvider, setOrgModels, testLlmProvider, updateLlmModel,
} from "@/lib/ai/registry";
import { LIVE_DEMO_DEFAULTS, saveLiveDemoConfig } from "@/lib/live-demo";
import type { ActionState } from "../actions";

/**
 * Super Admin actions: voice-platform accounts (multiple Vapi keys), the LLM model registry and the live demo
 * studio. Each re-checks the platform admin on the server and is audited. Keys are write-only: they are never
 * returned to the browser after saving.
 */

const ok = (msg: string): ActionState => ({ ok: msg, at: Date.now() });
const fail = (msg: string): ActionState => ({ error: msg, at: Date.now() });
const issues = (e: z.ZodError) => e.issues.map((i) => i.message).join(" · ");
const errText = (e: unknown) => (e instanceof AccountError || e instanceof RegistryError ? e.message : e instanceof Error ? e.message.slice(0, 200) : "Something went wrong.");
const checked = (v: FormDataEntryValue | null) => v === "on" || v === "true";
const optInt = (v: FormDataEntryValue | null, min: number, max: number) => {
  const s = String(v ?? "").trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isInteger(n) && n >= min && n <= max ? n : undefined;
};

// ---------------------------------------------------------------- voice accounts (Vapi)

export async function addVoiceAccount(_p: ActionState, fd: FormData): Promise<ActionState> {
  const admin = await requirePlatformAdmin();
  const label = String(fd.get("label") ?? "").trim();
  if (label.length < 2) return fail("Give the account a name.");
  const maxConcurrent = optInt(fd.get("maxConcurrent"), 1, 10_000);
  if (maxConcurrent === undefined) return fail("Concurrent call limit: a whole number.");
  try {
    const row = await createProviderAccount({ label, apiKey: String(fd.get("apiKey") ?? ""), publicKey: String(fd.get("publicKey") ?? "") || null, isDefault: checked(fd.get("isDefault")), maxConcurrent });
    await audit(admin.orgId, admin.id, "platform.voice_account_add", "ProviderAccount", row.id, { label });
    // Test straight away so the status is known.
    const t = await testProviderAccount(row.id);
    revalidatePath("/app/admin/voice-accounts");
    return t.ok ? ok(`Saved and connected. ${t.message}`) : fail(`Saved, but the test failed: ${t.message}`);
  } catch (e) {
    return fail(errText(e));
  }
}

export async function editVoiceAccount(_p: ActionState, fd: FormData): Promise<ActionState> {
  const admin = await requirePlatformAdmin();
  const id = z.string().uuid().safeParse(fd.get("id"));
  if (!id.success) return fail("Account not found.");
  const maxConcurrent = optInt(fd.get("maxConcurrent"), 1, 10_000);
  if (maxConcurrent === undefined) return fail("Concurrent call limit: a whole number.");
  try {
    await updateProviderAccount(id.data, {
      label: String(fd.get("label") ?? "").trim() || undefined,
      apiKey: String(fd.get("apiKey") ?? "").trim() || null,
      publicKey: fd.has("publicKey") ? String(fd.get("publicKey") ?? "").trim() || null : undefined,
      active: checked(fd.get("active")),
      isDefault: checked(fd.get("isDefault")),
      maxConcurrent,
    });
    await audit(admin.orgId, admin.id, "platform.voice_account_edit", "ProviderAccount", id.data, { keyChanged: Boolean(String(fd.get("apiKey") ?? "").trim()) });
    revalidatePath("/app/admin/voice-accounts");
    return ok("Saved.");
  } catch (e) {
    return fail(errText(e));
  }
}

export async function testVoiceAccount(_p: ActionState, fd: FormData): Promise<ActionState> {
  const admin = await requirePlatformAdmin();
  const id = z.string().uuid().safeParse(fd.get("id"));
  if (!id.success) return fail("Account not found.");
  if (!hit(`voice-test:${id.data}`, 10, 10 * 60_000).ok) return fail("Tested many times in a short time. Wait a few minutes.");
  try {
    const r = await testProviderAccount(id.data);
    await audit(admin.orgId, admin.id, "platform.voice_account_test", "ProviderAccount", id.data, { ok: r.ok });
    revalidatePath("/app/admin/voice-accounts");
    return r.ok ? ok(r.message) : fail(r.message);
  } catch (e) {
    return fail(errText(e));
  }
}

export async function removeVoiceAccount(_p: ActionState, fd: FormData): Promise<ActionState> {
  const admin = await requirePlatformAdmin();
  const id = z.string().uuid().safeParse(fd.get("id"));
  if (!id.success) return fail("Account not found.");
  await deleteProviderAccount(id.data);
  await audit(admin.orgId, admin.id, "platform.voice_account_delete", "ProviderAccount", id.data);
  revalidatePath("/app/admin/voice-accounts");
  return ok("Deleted. Workspaces that used it fall back to the default account.");
}

export async function assignVoiceAccount(_p: ActionState, fd: FormData): Promise<ActionState> {
  const admin = await requirePlatformAdmin();
  const id = z.string().uuid().safeParse(fd.get("id"));
  const orgId = Number(fd.get("orgId"));
  if (!id.success || !Number.isSafeInteger(orgId) || orgId <= 0) return fail("Choose a workspace.");
  const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { id: true, name: true, kind: true } });
  if (!org) return fail("Workspace not found.");
  const priority = optInt(fd.get("priority"), 0, 100) ?? 0;
  if (fd.get("remove") === "1") await unassignProviderAccount(id.data, org.id);
  else await assignProviderAccount(id.data, org.id, priority);
  await audit(admin.orgId, admin.id, fd.get("remove") === "1" ? "platform.voice_account_unassign" : "platform.voice_account_assign", "ProviderAccount", id.data, { orgId: org.id, priority });
  revalidatePath("/app/admin/voice-accounts");
  return ok(fd.get("remove") === "1" ? `Removed from ${org.name}.` : `${org.name} now uses this account${org.kind === "merchant" ? " (and so do its sub-merchants without their own)" : ""}. Press "Activate agents" for that workspace so its assistants exist in this account.`);
}

// ---------------------------------------------------------------- AI models

export async function saveLlmProviderAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  const admin = await requirePlatformAdmin();
  const provider = String(fd.get("provider") ?? "");
  try {
    if (fd.get("removeKey") === "1") {
      await removeLlmProviderKey(provider);
      await audit(admin.orgId, admin.id, "platform.llm_key_remove", "LlmProvider", provider);
      revalidatePath("/app/admin/ai-models");
      return ok("Key removed.");
    }
    const key = String(fd.get("apiKey") ?? "").trim();
    const row = await saveLlmProvider({ provider, apiKey: key || undefined, active: fd.has("active") ? checked(fd.get("active")) : true });
    await audit(admin.orgId, admin.id, "platform.llm_provider_save", "LlmProvider", provider, { keyChanged: Boolean(key) });
    if (key) {
      const t = await testLlmProvider(row.id);
      revalidatePath("/app/admin/ai-models");
      return t.ok ? ok(`Saved. ${t.message}`) : fail(`Saved, but the key test failed: ${t.message}`);
    }
    revalidatePath("/app/admin/ai-models");
    return ok("Saved.");
  } catch (e) {
    return fail(errText(e));
  }
}

export async function testLlmProviderAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  const admin = await requirePlatformAdmin();
  const id = z.string().uuid().safeParse(fd.get("id"));
  if (!id.success) return fail("Provider not found.");
  if (!hit(`llm-test:${id.data}`, 10, 10 * 60_000).ok) return fail("Tested many times in a short time. Wait a few minutes.");
  try {
    const r = await testLlmProvider(id.data);
    await audit(admin.orgId, admin.id, "platform.llm_provider_test", "LlmProvider", id.data, { ok: r.ok });
    revalidatePath("/app/admin/ai-models");
    return r.ok ? ok(r.message) : fail(r.message);
  } catch (e) {
    return fail(errText(e));
  }
}

const num = (v: FormDataEntryValue | null) => {
  const s = String(v ?? "").trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
};

export async function addLlmModelAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  const admin = await requirePlatformAdmin();
  const providerId = z.string().uuid().safeParse(fd.get("providerId"));
  if (!providerId.success) return fail("Choose a provider (save it first).");
  const model = String(fd.get("model") ?? "").trim();
  if (!model) return fail("Enter the model id.");
  const temperature = num(fd.get("temperature"));
  const maxTokens = num(fd.get("maxTokens"));
  const inCost = num(fd.get("inputUsdCentsPer1M"));
  const outCost = num(fd.get("outputUsdCentsPer1M"));
  if ([temperature, maxTokens, inCost, outCost].some((x) => Number.isNaN(x))) return fail("Numbers only for temperature, tokens and prices.");
  try {
    const row = await addLlmModel({ providerId: providerId.data, model, label: String(fd.get("label") ?? "").trim() || undefined, temperature, maxTokens, inputUsdCentsPer1M: inCost === null ? null : Math.round(inCost), outputUsdCentsPer1M: outCost === null ? null : Math.round(outCost), isDefault: checked(fd.get("isDefault")) });
    await audit(admin.orgId, admin.id, "platform.llm_model_add", "LlmModel", row.id, { model });
    revalidatePath("/app/admin/ai-models");
    return ok(`Added ${model}.`);
  } catch (e) {
    if ((e as { code?: string }).code === "P2002") return fail("That model is already in the list.");
    return fail(errText(e));
  }
}

export async function updateLlmModelAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  const admin = await requirePlatformAdmin();
  const id = z.string().uuid().safeParse(fd.get("id"));
  if (!id.success) return fail("Model not found.");
  try {
    if (fd.get("delete") === "1") {
      await deleteLlmModel(id.data);
      await audit(admin.orgId, admin.id, "platform.llm_model_delete", "LlmModel", id.data);
      revalidatePath("/app/admin/ai-models");
      return ok("Removed.");
    }
    const temperature = num(fd.get("temperature"));
    const maxTokens = num(fd.get("maxTokens"));
    if ([temperature, maxTokens].some((x) => Number.isNaN(x))) return fail("Numbers only.");
    await updateLlmModel(id.data, { enabled: checked(fd.get("enabled")), isDefault: checked(fd.get("isDefault")), temperature, maxTokens, label: String(fd.get("label") ?? "").trim() || undefined });
    await audit(admin.orgId, admin.id, "platform.llm_model_update", "LlmModel", id.data);
    revalidatePath("/app/admin/ai-models");
    return ok("Saved. Press “Activate agents” on a workspace to push new settings to its live assistants.");
  } catch (e) {
    return fail(errText(e));
  }
}

export async function setOrgModelsAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  const admin = await requirePlatformAdmin();
  const orgId = Number(fd.get("orgId"));
  if (!Number.isSafeInteger(orgId) || orgId <= 0) return fail("Choose a workspace.");
  const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { name: true } });
  if (!org) return fail("Workspace not found.");
  const ids = fd.getAll("modelIds").map(String).filter((s) => z.string().uuid().safeParse(s).success);
  await setOrgModels(orgId, ids);
  await audit(admin.orgId, admin.id, "platform.llm_assign", "Organization", orgId, { models: ids.length });
  revalidatePath("/app/admin/ai-models");
  return ok(ids.length ? `${org.name} may use ${ids.length} model${ids.length === 1 ? "" : "s"}.` : `${org.name} may use every enabled model.`);
}

// ---------------------------------------------------------------- live demo studio

const Demo = z.object({
  enabled: z.string().optional().transform((v) => v === "on"),
  title: z.string().trim().min(3).max(120),
  agentName: z.string().trim().min(1).max(60),
  llm: z.string().trim().regex(/^[a-z-]+\|[A-Za-z0-9._\-/:]{2,80}$/, "Choose a model"),
  voiceId: z.string().trim().min(1).max(80),
  language: z.enum(["en", "hi", "multi"]),
  temperature: z.coerce.number().min(0).max(1.5),
  systemPrompt: z.string().trim().min(20, "The prompt is too short").max(8000),
  firstMessage: z.string().trim().min(2).max(400),
  maxDurationSec: z.coerce.number().int().min(30).max(900),
  perIpPerHour: z.coerce.number().int().min(1).max(100),
  maxSessionsPerDay: z.coerce.number().int().min(1).max(100_000),
});

export async function saveLiveDemo(_p: ActionState, fd: FormData): Promise<ActionState> {
  const admin = await requirePlatformAdmin();
  if (fd.get("reset") === "1") {
    await saveLiveDemoConfig({ ...LIVE_DEMO_DEFAULTS });
    await audit(admin.orgId, admin.id, "platform.live_demo_reset", "LiveDemoConfig", 1);
    revalidatePath("/app/admin/live-demo");
    return ok("Reset to the defaults (switched off).");
  }
  const parsed = Demo.safeParse(Object.fromEntries(fd));
  if (!parsed.success) return fail(issues(parsed.error));
  const { llm, ...d } = parsed.data;
  const [llmProvider, llmModel] = llm.split("|");
  try {
    await saveLiveDemoConfig({ ...d, llmProvider, llmModel, voiceProvider: "vapi" });
  } catch (e) {
    return fail(errText(e));
  }
  await audit(admin.orgId, admin.id, "platform.live_demo_save", "LiveDemoConfig", 1, { enabled: d.enabled, llm, voiceId: d.voiceId, maxDurationSec: d.maxDurationSec });
  revalidatePath("/app/admin/live-demo");
  revalidatePath("/live");
  return ok(d.enabled ? "Saved. The live demo at /live uses these settings now." : "Saved (the live demo is switched off).");
}

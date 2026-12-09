import "server-only";
import { cache } from "react";
import { prisma } from "../db";
import { decrypt, encrypt } from "../crypto";
import { LLM_PROVIDERS, isLlmProvider, validLlmModel, type LlmProviderId } from "./providers";
import { modelIdsFrom } from "./registry-parse";

/**
 * LLM model registry (Super Admin → AI models). Providers hold an (optional) encrypted API key; models are
 * only accepted when the voice platform supports them for that provider (validLlmModel) AND, when a key is
 * saved, the provider's own model list confirms them. Workspaces can be limited to assigned models; agents
 * may only pick models their workspace is allowed.
 */

export class RegistryError extends Error {}

/** Decrypted keys of active registry providers (server only). Read once per request. */
export const llmProviderKeys = cache(async (): Promise<Record<string, string>> => {
  const rows = await prisma.llmProvider.findMany({ where: { active: true, apiKeyEnc: { not: null } }, select: { provider: true, apiKeyEnc: true } });
  const out: Record<string, string> = {};
  for (const r of rows) {
    const k = decrypt(r.apiKeyEnc);
    if (k) out[r.provider] = k;
  }
  return out;
});

export async function listRegistry() {
  const rows = await prisma.llmProvider.findMany({
    orderBy: { createdAt: "asc" },
    include: { models: { orderBy: [{ isDefault: "desc" }, { label: "asc" }], include: { _count: { select: { assignments: true } } } } },
  });
  return rows.map(({ apiKeyEnc, ...r }) => ({ ...r, hasKey: Boolean(apiKeyEnc), keyHint: r.keyHint ? `••••${r.keyHint}` : null }));
}

export async function saveLlmProvider(input: { provider: string; label?: string; apiKey?: string | null; active?: boolean }) {
  if (!isLlmProvider(input.provider)) throw new RegistryError("Unknown AI provider.");
  const p = LLM_PROVIDERS[input.provider];
  const key = input.apiKey?.trim();
  if (key !== undefined && key !== "" && (key.length < 16 || key.length > 300 || /\s/.test(key))) throw new RegistryError("That does not look like an API key.");
  const keyData = key ? { apiKeyEnc: encrypt(key), keyHint: key.slice(-4), status: "untested", lastError: null } : {};
  return prisma.llmProvider.upsert({
    where: { provider: input.provider },
    update: { ...(input.label ? { label: input.label.slice(0, 80) } : {}), ...(input.active !== undefined ? { active: input.active } : {}), ...keyData },
    create: { provider: input.provider, label: (input.label || p.label).slice(0, 80), active: input.active ?? true, ...keyData },
    select: { id: true },
  });
}

export async function removeLlmProviderKey(provider: string) {
  await prisma.llmProvider.updateMany({ where: { provider }, data: { apiKeyEnc: null, keyHint: null, status: "untested" } });
}

const PROVIDER_ENDPOINT: Record<LlmProviderId, { url: string; headers: (k: string) => Record<string, string> }> = {
  openai: { url: "https://api.openai.com/v1/models", headers: (k) => ({ Authorization: `Bearer ${k}` }) },
  anthropic: { url: "https://api.anthropic.com/v1/models?limit=1000", headers: (k) => ({ "x-api-key": k, "anthropic-version": "2023-06-01" }) },
  google: { url: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000", headers: (k) => ({ "x-goog-api-key": k }) },
  groq: { url: "https://api.groq.com/openai/v1/models", headers: (k) => ({ Authorization: `Bearer ${k}` }) },
  openrouter: { url: "https://openrouter.ai/api/v1/models/user", headers: (k) => ({ Authorization: `Bearer ${k}` }) },
  "deep-seek": { url: "https://api.deepseek.com/models", headers: (k) => ({ Authorization: `Bearer ${k}` }) },
};


/** Real API call to the provider with its saved key: lists the models this key can use. */
export async function fetchProviderModels(provider: LlmProviderId, key: string): Promise<string[]> {
  const ep = PROVIDER_ENDPOINT[provider];
  const ctl = AbortSignal.timeout(12_000);
  const res = await fetch(ep.url, { headers: ep.headers(key), signal: ctl, cache: "no-store" });
  if (!res.ok) {
    const text = (await res.text().catch(() => "")).replace(/[A-Za-z0-9_-]{24,}/g, "••••").slice(0, 200);
    throw new RegistryError(`${LLM_PROVIDERS[provider].label} answered ${res.status}${text ? `: ${text}` : ""}`);
  }
  return modelIdsFrom(await res.json());
}

/** Test the saved key against the provider (real request). Records status; returns the model count. */
export async function testLlmProvider(id: string): Promise<{ ok: boolean; message: string; models?: string[] }> {
  const row = await prisma.llmProvider.findUnique({ where: { id } });
  if (!row) throw new RegistryError("Provider not found.");
  if (!isLlmProvider(row.provider)) throw new RegistryError("Unknown AI provider.");
  const key = decrypt(row.apiKeyEnc);
  if (!key) return { ok: false, message: "No API key saved. Without a key, calls use the voice platform's own model access (nothing to test here)." };
  try {
    const models = await fetchProviderModels(row.provider, key);
    await prisma.llmProvider.update({ where: { id }, data: { status: "ok", lastError: null, lastTestedAt: new Date() } });
    return { ok: true, message: `Key works: ${models.length} models available.`, models };
  } catch (e) {
    const msg = (e instanceof Error ? e.message : "error").slice(0, 300);
    await prisma.llmProvider.update({ where: { id }, data: { status: "error", lastError: msg, lastTestedAt: new Date() } });
    return { ok: false, message: msg };
  }
}

export type ModelInput = { providerId: string; model: string; label?: string; temperature?: number | null; maxTokens?: number | null; inputUsdCentsPer1M?: number | null; outputUsdCentsPer1M?: number | null; isDefault?: boolean };

/** Add a model after checking the voice platform supports it and (with a key) that the provider lists it. */
export async function addLlmModel(input: ModelInput) {
  const p = await prisma.llmProvider.findUnique({ where: { id: input.providerId } });
  if (!p || !isLlmProvider(p.provider)) throw new RegistryError("Provider not found.");
  const model = input.model.trim();
  if (!validLlmModel(p.provider, model)) throw new RegistryError(`The voice platform does not support "${model}" for ${LLM_PROVIDERS[p.provider].label}. Choose one of its supported models.`);
  const key = decrypt(p.apiKeyEnc);
  if (key) {
    const live = await fetchProviderModels(p.provider, key);
    // OpenRouter lists "vendor/model"; others list bare ids. Google may suffix versions.
    if (!live.some((m) => m === model || m.startsWith(`${model}-`) || m === model.replace(/^models\//, ""))) {
      throw new RegistryError(`Your ${LLM_PROVIDERS[p.provider].label} key cannot use "${model}" (not in the provider's model list).`);
    }
  }
  return prisma.$transaction(async (tx) => {
    if (input.isDefault) await tx.llmModel.updateMany({ where: { isDefault: true }, data: { isDefault: false } });
    return tx.llmModel.create({
      data: {
        providerId: p.id, model, label: (input.label || model).slice(0, 80), temperature: clampTemp(input.temperature), maxTokens: clampTokens(input.maxTokens),
        inputUsdCentsPer1M: input.inputUsdCentsPer1M ?? null, outputUsdCentsPer1M: input.outputUsdCentsPer1M ?? null, isDefault: Boolean(input.isDefault),
      },
      select: { id: true },
    });
  });
}

export const clampTemp = (t: number | null | undefined) => (t === null || t === undefined || !Number.isFinite(t) ? null : Math.min(2, Math.max(0, Math.round(t * 100) / 100)));
export const clampTokens = (t: number | null | undefined) => (t === null || t === undefined || !Number.isFinite(t) ? null : Math.min(32_000, Math.max(16, Math.floor(t))));

export async function updateLlmModel(id: string, input: { label?: string; enabled?: boolean; isDefault?: boolean; temperature?: number | null; maxTokens?: number | null; inputUsdCentsPer1M?: number | null; outputUsdCentsPer1M?: number | null }) {
  return prisma.$transaction(async (tx) => {
    if (input.isDefault) await tx.llmModel.updateMany({ where: { isDefault: true, id: { not: id } }, data: { isDefault: false } });
    return tx.llmModel.update({
      where: { id },
      data: {
        ...(input.label !== undefined ? { label: input.label.slice(0, 80) } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.isDefault !== undefined ? { isDefault: input.isDefault } : {}),
        ...(input.temperature !== undefined ? { temperature: clampTemp(input.temperature) } : {}),
        ...(input.maxTokens !== undefined ? { maxTokens: clampTokens(input.maxTokens) } : {}),
        ...(input.inputUsdCentsPer1M !== undefined ? { inputUsdCentsPer1M: input.inputUsdCentsPer1M } : {}),
        ...(input.outputUsdCentsPer1M !== undefined ? { outputUsdCentsPer1M: input.outputUsdCentsPer1M } : {}),
      },
      select: { id: true },
    });
  });
}

export async function deleteLlmModel(id: string) {
  await prisma.llmModel.delete({ where: { id } });
}

/** Replace a workspace's allowed models (empty list = every enabled model). */
export async function setOrgModels(orgId: number, modelIds: string[]) {
  const valid = await prisma.llmModel.findMany({ where: { id: { in: modelIds } }, select: { id: true } });
  await prisma.$transaction([
    prisma.llmModelAssignment.deleteMany({ where: { organizationId: orgId } }),
    prisma.llmModelAssignment.createMany({ data: valid.map((m) => ({ modelId: m.id, organizationId: orgId })), skipDuplicates: true }),
  ]);
}

export type AllowedModel = { provider: string; model: string; label: string; temperature: number | null; maxTokens: number | null; isDefault: boolean };

/**
 * Models a workspace's agents may use: its own assignments, else its merchant's (sub-merchants inherit), else
 * every enabled registry model. `null` = the registry is empty (no restriction; the built-in list applies).
 */
export async function allowedModelsFor(orgId: number): Promise<AllowedModel[] | null> {
  const total = await prisma.llmModel.count();
  if (total === 0) return null;
  const view = (m: { model: string; label: string; temperature: number | null; maxTokens: number | null; isDefault: boolean; provider: { provider: string } }): AllowedModel => ({ provider: m.provider.provider, model: m.model, label: m.label, temperature: m.temperature, maxTokens: m.maxTokens, isDefault: m.isDefault });
  const live = { enabled: true, provider: { active: true } };
  const own = await prisma.llmModel.findMany({ where: { ...live, assignments: { some: { organizationId: orgId } } }, include: { provider: { select: { provider: true } } } });
  if (own.length) return own.map(view);
  const o = await prisma.organization.findUnique({ where: { id: orgId }, select: { kind: true, parentId: true } });
  if (o?.kind === "sub_merchant" && o.parentId) {
    const inherited = await prisma.llmModel.findMany({ where: { ...live, assignments: { some: { organizationId: o.parentId } } }, include: { provider: { select: { provider: true } } } });
    if (inherited.length) return inherited.map(view);
  }
  return (await prisma.llmModel.findMany({ where: live, include: { provider: { select: { provider: true } } } })).map(view);
}

/** Is provider/model allowed for this workspace? (true when the registry is empty) */
export async function modelAllowed(orgId: number, provider: string, model: string): Promise<boolean> {
  const allowed = await allowedModelsFor(orgId);
  return allowed === null || allowed.some((m) => m.provider === provider && m.model === model);
}

/**
 * Temperature / max-token settings from the registry for an agent's model, for the Vapi assistant's `model`
 * block. Anthropic's API on the voice platform takes no temperature, so it is left out for Anthropic.
 */
export async function modelOverrides(provider: string, model: string): Promise<{ temperature?: number; maxTokens?: number }> {
  const m = await prisma.llmModel.findFirst({ where: { model, enabled: true, provider: { provider } }, select: { temperature: true, maxTokens: true } }).catch(() => null);
  if (!m) return {};
  return {
    ...(m.temperature !== null && provider !== "anthropic" ? { temperature: m.temperature } : {}),
    ...(m.maxTokens !== null ? { maxTokens: m.maxTokens } : {}),
  };
}

/** Calls, minutes and provider cost per model (from calls stamped with the model they used). */
export async function modelUsage(since: Date) {
  const rows = await prisma.call.groupBy({ by: ["llmModel"], where: { startedAt: { gte: since }, llmModel: { not: null } }, _count: { _all: true }, _sum: { durationSec: true, costCents: true } });
  return rows.map((r) => ({ model: r.llmModel!, calls: r._count._all, minutes: Math.round((r._sum.durationSec ?? 0) / 60), costCents: r._sum.costCents ?? 0 })).sort((a, b) => b.calls - a.calls);
}

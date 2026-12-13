import "server-only";
import { cache } from "react";
import { prisma } from "./db";
import { decrypt, encrypt, randomToken } from "./crypto";
import { getSettings, type AppSettings } from "./settings";
import { forOrg, type TenantDb } from "./tenant";
import { vapiAccountsFor } from "./providers/accounts";
import { llmProviderKeys } from "./ai/registry";

/** One organization as the call-handling code sees it: its id, scoped client and provider credentials. */
export type Org = { id: number; db: TenantDb; industry: string; usePlatformKeys: boolean; publicKey: string; name: string };

/** Read once per request when rendering pages (React cache); webhooks and jobs read it fresh each call. */
export const loadOrg = cache(async (id: number): Promise<Org | null> => {
  const o = await prisma.organization.findUnique({ where: { id }, select: { id: true, industry: true, usePlatformKeys: true, publicKey: true, active: true, name: true } });
  if (!o?.active) return null;
  return { id: o.id, db: forOrg(o.id), industry: o.industry, usePlatformKeys: o.usePlatformKeys, publicKey: o.publicKey, name: o.name };
});

/** Webhook URLs carry the organization's public key: /api/hooks/<publicKey>/vapi … */
export async function orgByPublicKey(publicKey: string): Promise<Org | null> {
  if (!/^[A-Za-z0-9_-]{16,40}$/.test(publicKey)) return null;
  const o = await prisma.organization.findUnique({ where: { publicKey }, select: { id: true } });
  return o ? loadOrg(o.id) : null;
}

export type OrgKeys = {
  vapiApiKey: string | null;
  vapiPublicKey: string | null;
  dograhApiKey: string | null;
  twilioAccountSid: string | null;
  twilioAuthToken: string | null;
  webhookSecret: string | null;
  /** Bring-your-own provider keys (Connections page). */
  openaiKey: string | null;
  anthropicKey: string | null;
  geminiKey: string | null;
  groqKey: string | null;
  openrouterKey: string | null;
  deepseekKey: string | null;
  elevenlabsKey: string | null;
  deepgramKey: string | null;
  cartesiaKey: string | null;
  sarvamKey: string | null;
  vonageApiKey: string | null;
  vonageApiSecret: string | null;
  telnyxKey: string | null;
  /** The voice-platform account (Admin → Voice accounts) the Vapi key came from; undefined = Connections key. */
  vapiAccountId?: string;
};

const env = (k: string) => process.env[k]?.trim() || null;

/** Keys saved in one Settings row, falling back to the server environment when `p` (platform). */
function keysFrom(s: AppSettings | null, p: boolean): OrgKeys {
  return {
    vapiApiKey: decrypt(s?.vapiApiKeyEnc) ?? (p ? env("VAPI_API_KEY") : null),
    vapiPublicKey: s?.vapiPublicKey || (p ? env("NEXT_PUBLIC_VAPI_PUBLIC_KEY") : null),
    dograhApiKey: decrypt(s?.dograhApiKeyEnc) ?? (p ? env("DOGRAH_API_KEY") : null),
    twilioAccountSid: s?.twilioAccountSid || (p ? env("TWILIO_ACCOUNT_SID") : null),
    twilioAuthToken: decrypt(s?.twilioAuthTokenEnc) ?? (p ? env("TWILIO_AUTH_TOKEN") : null),
    webhookSecret: decrypt(s?.webhookSecretEnc),
    openaiKey: decrypt(s?.openaiKeyEnc) ?? (p ? env("OPENAI_API_KEY") : null),
    anthropicKey: decrypt(s?.anthropicKeyEnc) ?? (p ? env("ANTHROPIC_API_KEY") : null),
    geminiKey: decrypt(s?.geminiKeyEnc) ?? (p ? env("GEMINI_API_KEY") : null),
    groqKey: decrypt(s?.groqKeyEnc) ?? (p ? env("GROQ_API_KEY") : null),
    openrouterKey: decrypt(s?.openrouterKeyEnc) ?? (p ? env("OPENROUTER_API_KEY") : null),
    deepseekKey: decrypt(s?.deepseekKeyEnc) ?? (p ? env("DEEPSEEK_API_KEY") : null),
    elevenlabsKey: decrypt(s?.elevenlabsKeyEnc) ?? (p ? env("ELEVENLABS_API_KEY") : null),
    deepgramKey: decrypt(s?.deepgramKeyEnc) ?? (p ? env("DEEPGRAM_API_KEY") : null),
    cartesiaKey: decrypt(s?.cartesiaKeyEnc) ?? (p ? env("CARTESIA_API_KEY") : null),
    sarvamKey: decrypt(s?.sarvamKeyEnc) ?? (p ? env("SARVAM_API_KEY") : null),
    vonageApiKey: s?.vonageApiKey || (p ? env("VONAGE_API_KEY") : null),
    vonageApiSecret: decrypt(s?.vonageApiSecretEnc) ?? (p ? env("VONAGE_API_SECRET") : null),
    telnyxKey: decrypt(s?.telnyxKeyEnc) ?? (p ? env("TELNYX_API_KEY") : null),
  };
}

/** The platform owner's organization (usePlatformKeys). Its Connections page holds the platform's keys. */
export const platformOrgId = cache(async (): Promise<number | null> => {
  const o = await prisma.organization.findFirst({ where: { usePlatformKeys: true, active: true }, orderBy: { id: "asc" }, select: { id: true } });
  return o?.id ?? null;
});

/**
 * Provider keys for a workspace. White-label model: every workspace calls through the PLATFORM's accounts
 * (keys saved by the platform owner on Connections, else the server environment); customers never see or
 * enter provider keys. Only the webhook secret is per workspace (it signs that workspace's webhook URLs).
 */
export async function orgKeys(org: Pick<Org, "usePlatformKeys">, s: AppSettings): Promise<OrgKeys> {
  if (org.usePlatformKeys) {
    const base = await withLlmRegistry(keysFrom(s, true));
    const [account] = await vapiAccountsFor(s.organizationId).catch(() => []);
    if (account) return { ...base, vapiApiKey: account.apiKey, vapiPublicKey: account.publicKey ?? base.vapiPublicKey, vapiAccountId: account.id };
    return base;
  }
  const pid = await platformOrgId();
  const platform = pid ? await getSettings(pid) : null;
  const base = await withLlmRegistry({ ...keysFrom(platform, true), webhookSecret: decrypt(s.webhookSecretEnc) });
  // Multi-account Vapi (Admin → Voice accounts): the workspace's assigned / inherited / default account.
  const [account] = await vapiAccountsFor(s.organizationId).catch(() => []);
  if (account) return { ...base, vapiApiKey: account.apiKey, vapiPublicKey: account.publicKey ?? base.vapiPublicKey, vapiAccountId: account.id };
  return base;
}

/** Keys saved in Admin → AI models (LlmProvider) take precedence over the Connections page keys. */
async function withLlmRegistry(k: OrgKeys): Promise<OrgKeys> {
  const rows = await llmProviderKeys().catch(() => ({}) as Record<string, string>);
  return {
    ...k,
    openaiKey: rows.openai ?? k.openaiKey,
    anthropicKey: rows.anthropic ?? k.anthropicKey,
    geminiKey: rows.google ?? k.geminiKey,
    groqKey: rows.groq ?? k.groqKey,
    openrouterKey: rows.openrouter ?? k.openrouterKey,
    deepseekKey: rows["deep-seek"] ?? k.deepseekKey,
  };
}

/** The organization's webhook secret, created on first use. */
export async function ensureWebhookSecret(orgId: number): Promise<string> {
  const s = await getSettings(orgId);
  const existing = decrypt(s.webhookSecretEnc);
  if (existing) return existing;
  const secret = randomToken(32);
  await prisma.settings.update({ where: { organizationId: orgId }, data: { webhookSecretEnc: encrypt(secret) } });
  return secret;
}

/** The workspace's key for an AI provider (Connections page), or null. */
export function llmKey(keys: OrgKeys, provider: string): string | null {
  switch (provider) {
    case "openai": return keys.openaiKey;
    case "anthropic": return keys.anthropicKey;
    case "google": return keys.geminiKey;
    case "groq": return keys.groqKey;
    case "openrouter": return keys.openrouterKey;
    case "deep-seek": return keys.deepseekKey;
    default: return null;
  }
}

export const newPublicKey = () => randomToken(18); // 24 URL-safe characters

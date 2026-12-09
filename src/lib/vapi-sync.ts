import "server-only";
import toolDefs from "../../vapi/tools.json";
import { parseTransferTargets, transferDestinations } from "./transfer-targets";
import type { Prisma } from "@prisma/client";
import { buildModel, buildSystemPrompt, buildTranscriber, buildTurnTaking, buildVoice, firstMessage, type VoiceContext } from "./agent-config";
import { scrub } from "./ai/llm";
import { modelOverrides } from "./ai/registry";
import { LLM_PROVIDERS, LLM_PROVIDER_IDS, type SecretColumn } from "./ai/providers";
import { decrypt, sha256 } from "./crypto";
import { agentSettings, listAgents, splitList, type Agent } from "./agents";
import { knowledgeDigest } from "./knowledge/search";
import { analysisPlanFor, questionnairePrompt } from "./intel/prompt";
import { loadQuestionnaire } from "./intel/questionnaire";
import { prisma } from "./db";
import { ensureWebhookSecret, orgKeys, type Org } from "./org";
import { getSettings } from "./settings";
import { siteUrl } from "./site";
import { VapiError, vapiApi } from "./vapi";

/**
 * "Connect Vapi": sets up (or updates — safe to repeat) this organization's agents in its own Vapi
 * account: the tools once (pointing at this organization's webhook), then for every active agent its
 * own assistant (industry prompt, voice, transcriber, turn-taking) and — if Twilio details are saved —
 * the agent's Twilio numbers, imported and answered by that agent. Returns a log for the page.
 */

type Tool = { id: string; type: string; function?: { name?: string }; server?: { url?: string } };
type Assistant = { id: string; name?: string };
type PhoneNumber = { id: string; number?: string };

async function twilio(sid: string, token: string, path: string, form?: Record<string, string>) {
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}${path}`, {
    method: form ? "POST" : "GET",
    headers: { Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}`, ...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
    body: form ? new URLSearchParams(form).toString() : undefined,
    signal: AbortSignal.timeout(20_000),
    cache: "no-store",
  });
  if (res.status === 401) throw new Error("Twilio refused the Account SID / Auth Token.");
  if (!res.ok) throw new Error(`Twilio ${path} → ${res.status}`);
  return res.json() as Promise<Record<string, unknown>>;
}

export async function syncVapi(org: Org, onlyAgentId?: number): Promise<string[]> {
  const log: string[] = [];
  const s = await getSettings(org.id);
  const keys = (await orgKeys(org, s));
  if (!keys.vapiApiKey) throw new Error(org.usePlatformKeys ? "Save your Vapi private API key first." : "The voice service is not set up yet. Please contact support.");
  const site = siteUrl();
  if (!/^https:\/\//.test(site) || /localhost|127\.0\.0\.1/.test(site)) throw new Error(org.usePlatformKeys ? "APP_URL must be the public https address of this app (Vapi cannot reach localhost)." : "The voice service is not available on this server address yet. Please contact support.");
  const agents = (await listAgents(org)).filter((a) => !onlyAgentId || a.id === onlyAgentId);
  if (!agents.length) throw new Error("No active agent to connect.");
  const secret = await ensureWebhookSecret(org.id);
  const server = { url: `${site}/api/hooks/${org.publicKey}/vapi`, timeoutSeconds: 20, headers: { Authorization: `Bearer ${secret}` } };
  const key = keys.vapiApiKey;

  // 1. Tools, shared by all agents (matched by name + this organization's URL, so re-running updates them)
  const existing = await vapiApi<Tool[]>(key, "GET", "/tool?limit=100");
  const toolIds: string[] = [];
  for (const def of toolDefs as { function: { name: string } }[]) {
    const match = (Array.isArray(existing) ? existing : []).find((t) => t.type === "function" && t.function?.name === def.function.name && t.server?.url === server.url);
    const body = { function: def.function, server, async: false };
    const tool = match ? await vapiApi<Tool>(key, "PATCH", `/tool/${match.id}`, body) : await vapiApi<Tool>(key, "POST", "/tool", { type: "function", ...body });
    toolIds.push(tool.id);
  }
  log.push(`${toolIds.length} tools ready (knowledge search, lead details, booking, consultation, callback, follow-up, Do-Not-Call, outcome, record answer).`);

  // Bring-your-own AI / voice keys from Connections → Vapi credentials. Optional and never blocks Connect.
  // Only the platform owner's keys are registered: every workspace calls through the platform's accounts.
  if (org.usePlatformKeys) await syncCredentials(key, org.id, s, log).catch((e) => {
    log.push(`Your own AI / voice keys were not sent to Vapi this time (${e instanceof Error ? scrub(e.message) : "error"}). Calls still work.`);
  });

  // Sarvam voices are served by this app (custom voice), authenticated with the webhook secret.
  const voiceCtx: VoiceContext = { sarvam: { url: `${site}/api/voice/sarvam/${org.publicKey}`, secret } };
  if (agents.some((a) => a.voiceProvider === "sarvam") && !keys.sarvamKey) {
    log.push("An agent uses a Sarvam voice but no Sarvam key is saved: add it on the Connections page, or calls will have no voice.");
  }

  const assistants = await vapiApi<Assistant[]>(key, "GET", "/assistant?limit=100");
  const twilioOk = Boolean(keys.twilioAccountSid && keys.twilioAuthToken);
  let vapiNumbers: PhoneNumber[] | null = null;
  let vapiInboundUrl = s.vapiInboundUrl;
  let routed = 0;

  for (const a of agents) {
    // 2. One assistant per agent: its industry prompt + clear multilingual voice
    const assistant = await upsertAssistant(key, a, s, org, toolIds, server, Array.isArray(assistants) ? assistants : [], voiceCtx);
    log.push(`${a.name}: assistant "${assistant.name}" ${assistant.updated ? "updated" : "created"} (${a.language === "multi" ? "English + Hindi" : a.language === "hi" ? "Hindi" : "English"}, voice ${a.voiceId}).`);

    // 3. This agent's Twilio numbers → Vapi, answered by this agent's assistant
    let phoneIds = splitList(a.vapiPhoneNumbers);
    const numbers = splitList(a.twilioPhoneNumbers);
    if (twilioOk && numbers.length) {
      const sids: Record<string, string> = {};
      for (const n of numbers) {
        const list = await twilio(keys.twilioAccountSid!, keys.twilioAuthToken!, `/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(n)}`);
        const found = (list.incoming_phone_numbers as { sid: string }[] | undefined)?.[0];
        if (!found) throw new Error(`${a.name}: ${n} is not a number on this Twilio account.`);
        sids[n] = found.sid;
      }
      vapiNumbers ??= await vapiApi<PhoneNumber[]>(key, "GET", "/phone-number?limit=100");
      phoneIds = [];
      for (const n of numbers) {
        const match = (Array.isArray(vapiNumbers) ? vapiNumbers : []).find((p) => p.number === n);
        // assistant-request routing: the app picks the agent and checks the wallet on every inbound call.
        const body = { assistantId: null, server, name: `${a.name} ${n}`.slice(0, 40) };
        const pn = match
          ? await vapiApi<PhoneNumber>(key, "PATCH", `/phone-number/${match.id}`, body)
          : await vapiApi<PhoneNumber>(key, "POST", "/phone-number", { provider: "twilio", number: n, twilioAccountSid: keys.twilioAccountSid, twilioAuthToken: keys.twilioAuthToken, smsEnabled: false, ...body });
        phoneIds.push(pn.id);
      }
      log.push(`${a.name}: ${numbers.join(", ")} answered by this agent.`);
      const first = await twilio(keys.twilioAccountSid!, keys.twilioAuthToken!, `/IncomingPhoneNumbers/${sids[numbers[0]]}.json`);
      const voiceUrl = String(first.voice_url ?? "");
      if (/^https:\/\//.test(voiceUrl) && !voiceUrl.startsWith(site)) vapiInboundUrl = voiceUrl;
      // Inbound failover: Twilio → this app → Vapi, or Dograh when Vapi is resting.
      if (s.inboundRouter && keys.dograhApiKey && a.dograhAgentUuid && vapiInboundUrl) {
        for (const n of numbers) await twilio(keys.twilioAccountSid!, keys.twilioAuthToken!, `/IncomingPhoneNumbers/${sids[n]}.json`, { VoiceUrl: `${site}/api/hooks/${org.publicKey}/twilio`, VoiceMethod: "POST" });
        routed += numbers.length;
      }
    } else if (!a.isDemo && !phoneIds.length && !(await org.db.phoneNumber.count({ where: { agentId: a.id, status: "active" } }))) {
      log.push(`${a.name}: no phone number yet — add one on the Phone numbers page (or a Twilio number on this agent).`);
    }
    // Numbers added on the Phone numbers page (Vonage, Telnyx, SIP trunk, Twilio) stay on the agent. Free Vapi
    // numbers are inbound-only, so they are not used to place calls.
    const added = await org.db.phoneNumber.findMany({
      where: { agentId: a.id, status: "active", provider: { not: "vapi" }, vapiPhoneNumberId: { not: null } },
      select: { vapiPhoneNumberId: true },
    });
    phoneIds = [...new Set([...phoneIds, ...added.map((n) => n.vapiPhoneNumberId!).filter(Boolean)])];
    await prisma.agent.update({ where: { id: a.id }, data: { vapiAssistantId: assistant.id, vapiPhoneNumbers: phoneIds.join(",") || null } });
  }
  if (routed) log.push("Inbound calls now go through the failover router (Vapi first, Dograh as backup).");
  if (vapiInboundUrl !== s.vapiInboundUrl) await prisma.settings.update({ where: { organizationId: org.id }, data: { vapiInboundUrl } });
  log.push("Saved. Make a test call from the Test call page.");
  return log;
}

async function upsertAssistant(
  key: string, a: Agent, s: Awaited<ReturnType<typeof getSettings>>, org: Org, toolIds: string[],
  server: Record<string, unknown>, assistants: Assistant[], voiceCtx: VoiceContext,
) {
  const cfg = agentSettings(a, s);
  const knowledge = await knowledgeDigest({ id: org.id, db: org.db }, a.id, 12_000, a.isDemo).catch(() => null);
  // Conversation Intelligence: the agent's questions, recorded live with record_answer.
  const questionnaire = a.questionnaireId ? await loadQuestionnaire(org.db, a.questionnaireId) : null;
  const questions = questionnaire?.fields.length ? questionnairePrompt(questionnaire) : null;
  const inlineTools: Record<string, unknown>[] = [{ type: "endCall" }];
  const destinations = a.isDemo ? [] : transferDestinations(parseTransferTargets(a.transferTargets), a.transferNumber);
  if (destinations.length) inlineTools.push({ type: "transferCall", destinations });
  const name = `${cfg.businessName} · ${a.agentName}`.slice(0, 40);
  const body = {
    name,
    firstMessageMode: "assistant-speaks-first",
    firstMessage: firstMessage(cfg, a.industry, { disclosure: s.recordingDisclosure && !a.isDemo }),
    // Registry settings (Admin → AI models: temperature, max tokens) for this model, when it is registered.
    model: buildModel(cfg, buildSystemPrompt(cfg, a.industry, knowledge, questions), { toolIds, tools: inlineTools, ...(await modelOverrides(a.llmProvider, a.llmModel)) }),
    voice: buildVoice(cfg, voiceCtx),
    transcriber: buildTranscriber(cfg),
    ...buildTurnTaking(),
    // A soft front-desk ambience on phone calls makes the agent feel like a real receptionist.
    backgroundSound: a.isDemo ? "off" : a.backgroundSound === "off" ? "off" : "office",
    server,
    // "transcript": final lines during the call feed live conversation tracking.
    serverMessages: ["status-update", "end-of-call-report", "tool-calls", "transcript"],
    artifactPlan: { recordingEnabled: !a.isDemo },
    // Website demo calls are short: they cost the platform owner's credit.
    maxDurationSeconds: a.isDemo ? 180 : 900,
    metadata: { agentId: a.id, organization: org.publicKey },
    ...(questionnaire?.fields.length ? { analysisPlan: analysisPlanFor(questionnaire) } : {}),
  };
  const current = assistants.find((x) => x.id === a.vapiAssistantId);
  const send = (b: Record<string, unknown>) => (current ? vapiApi<Assistant>(key, "PATCH", `/assistant/${current.id}`, b) : vapiApi<Assistant>(key, "POST", "/assistant", b));
  let assistant: Assistant;
  try {
    assistant = await send(body);
  } catch (e) {
    // The end-of-call analysis is optional: if Vapi rejects its format, connect without it (live answers still work).
    if (!(e instanceof VapiError && e.status === 400 && /analysis/i.test(e.message)) || !("analysisPlan" in body)) throw e;
    const { analysisPlan: _drop, ...rest } = body as Record<string, unknown>;
    void _drop;
    assistant = await send(rest);
  }
  return { id: assistant.id, name, updated: Boolean(current) };
}

// --- Bring-your-own keys inside Vapi ---------------------------------------------------------------------

/** One Vapi credential per provider key saved on the Connections page. */
const CREDENTIAL_KEYS: { provider: string; column: SecretColumn; label: string }[] = [
  ...LLM_PROVIDER_IDS.map((id) => ({ provider: LLM_PROVIDERS[id].vapiCredential, column: LLM_PROVIDERS[id].keyColumn, label: LLM_PROVIDERS[id].label })),
  { provider: "11labs", column: "elevenlabsKeyEnc", label: "ElevenLabs" },
  { provider: "deepgram", column: "deepgramKeyEnc", label: "Deepgram" },
  { provider: "cartesia", column: "cartesiaKeyEnc", label: "Cartesia" },
];

/** What Settings.vapiCredentials holds per provider: the Vapi credential id, or the last error. Never the key. */
export type CredentialState = { id?: string; fp?: string; error?: string; at: string };

/**
 * Creates (or replaces, when the key changed) a Vapi credential for every provider key the workspace saved
 * itself, and removes the ones whose key was deleted. With a credential, Vapi bills that provider's usage
 * to the workspace's own account. Failures are recorded and reported, never thrown.
 */
async function syncCredentials(vapiKey: string, orgId: number, s: Awaited<ReturnType<typeof getSettings>>, log: string[]) {
  const prev = (s.vapiCredentials && typeof s.vapiCredentials === "object" && !Array.isArray(s.vapiCredentials) ? s.vapiCredentials : {}) as Record<string, CredentialState>;
  const next: Record<string, CredentialState> = { ...prev };
  const at = new Date().toISOString();
  let changed = false;
  for (const c of CREDENTIAL_KEYS) {
    const plain = decrypt(s[c.column]);
    const old = prev[c.provider];
    if (!plain) {
      if (old?.id) await vapiApi(vapiKey, "DELETE", `/credential/${old.id}`).catch(() => undefined);
      if (old) {
        delete next[c.provider];
        changed = true;
      }
      continue;
    }
    const fp = sha256(plain).slice(0, 16);
    if (old?.id && old.fp === fp && !old.error) continue;
    if (old?.error && old.fp === fp && Date.now() - Date.parse(old.at) < 10 * 60_000) continue; // just failed with this key
    changed = true;
    try {
      const cred = await vapiApi<{ id?: string }>(vapiKey, "POST", "/credential", { provider: c.provider, apiKey: plain });
      if (!cred?.id) throw new Error("Vapi returned no credential id");
      if (old?.id) await vapiApi(vapiKey, "DELETE", `/credential/${old.id}`).catch(() => undefined);
      next[c.provider] = { id: cred.id, fp, at };
      log.push(`${c.label}: your own key is now used inside Vapi.`);
    } catch (e) {
      const msg = scrub(e instanceof Error ? e.message : "error", plain).slice(0, 200);
      // Keep the previous credential (still valid for the old key) so the next Connect retries the new key.
      next[c.provider] = old?.id ? { id: old.id, fp: old.fp, error: msg, at } : { fp, error: msg, at };
      log.push(`${c.label}: could not add your key to Vapi (${msg}). Calls still work on Vapi's own access.`);
    }
  }
  if (changed) await prisma.settings.update({ where: { organizationId: orgId }, data: { vapiCredentials: next as Prisma.InputJsonValue } });
}

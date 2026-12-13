"use server";

import { z } from "zod";
import {
  LANGUAGES, LLM_MODELS, VAPI_VOICES, VOICE_PRESETS, buildModel, buildSystemPrompt, buildTranscriber, buildTurnTaking, buildVoice, firstMessage,
  type AgentSettings,
} from "@/lib/agent-config";
import { agentById, agentSettings, demoBusinessName } from "@/lib/agents";
import { audit } from "@/lib/audit";
import { requireUser } from "@/lib/auth/guard";
import { PlanRequiredError, requireEntitlement } from "@/lib/billing/entitlement";
import { questionnairePrompt } from "@/lib/intel/prompt";
import { questionnaireForAgent } from "@/lib/intel/questionnaire";
import { knowledgeDigest } from "@/lib/knowledge/search";
import { TEAM } from "@/lib/roles";
import { getSettings } from "@/lib/settings";
import { syncVapiCall, type SyncResult } from "@/lib/call-sync";
import { ensureWebhookSecret, loadOrg, orgKeys, type Org } from "@/lib/org";
import { ensureCall } from "@/lib/calls";
import { siteUrl } from "@/lib/site";
import { vapiApi } from "@/lib/vapi";
import { callAllowance, reserveCallFunds } from "@/lib/wallet";
import { logOps } from "@/lib/ops";

/**
 * Live browser tests with an inline (transient) Vapi assistant built on the server from
 * the agent's real configuration, or from a quick form. No server URL and no tools are attached, so these
 * calls never touch the CRM; afterwards the page saves the call as a browser test (saveBrowserTest). Only the
 * system prompt, voice and model settings go to the browser (no keys).
 */

export type InlineAssistant = Record<string, unknown>;
type BuildResult = { assistant?: InlineAssistant; variables?: Record<string, string>; error?: string };
/** What the browser gets: only the address of the call room (no keys, no prompt, no provider settings). */
export type StartResult = { id?: string; webCallUrl?: string; maxSeconds?: number; error?: string };

const TEST_NOTE = `[Test mode]
This is a live test in the browser. Tools are switched off: do not try to look anything up or book anything;
answer from the facts above, and when you would normally save, book or transfer, just say what you would do.`;

function inline(cfg: AgentSettings, industry: string, system: string, greeting: string): InlineAssistant {
  return {
    name: `Test · ${cfg.agentName}`.slice(0, 40),
    firstMessageMode: "assistant-speaks-first",
    firstMessage: greeting,
    // The agent's own AI provider + model. A Sarvam voice needs the webhook secret, which must not reach the
    // browser, so browser tests of a Sarvam agent use the default natural voice (buildVoice without context).
    model: buildModel(cfg, `${system}\n\n${TEST_NOTE}`),
    voice: buildVoice(cfg),
    transcriber: buildTranscriber(cfg),
    ...buildTurnTaking(),
    backgroundSound: "off",
    maxDurationSeconds: 600,
    // Kept so the saved browser test has its recording (saveBrowserTest reads it back from Vapi).
    artifactPlan: { recordingEnabled: true },
    metadata: { test: true, industry },
  };
}

async function guard() {
  const user = await requireUser(TEAM);
  try {
    await requireEntitlement(user.orgId, "calls");
  } catch (e) {
    return { user, error: e instanceof PlanRequiredError ? e.message : "Recharge your wallet to run test calls." };
  }
  return { user, error: null as string | null };
}

type Guarded = Awaited<ReturnType<typeof guard>>["user"];

/** "With an agent" for an agent that is not connected yet: its real prompt, voice and knowledge. */
async function draftAssistant(user: Guarded, agentId: number): Promise<BuildResult> {
  if (!Number.isSafeInteger(agentId) || agentId <= 0) return { error: "Choose an agent." };
  const agent = await agentById({ db: user.db }, agentId);
  if (!agent) return { error: "Agent not found." };
  const s = await getSettings(user.orgId);
  const cfg = agentSettings(agent, s);
  const [knowledge, questionnaire] = await Promise.all([
    knowledgeDigest({ id: user.orgId, db: user.db }, agent.id, 12_000, agent.isDemo).catch(() => null),
    questionnaireForAgent(user.db, agent.id),
  ]);
  const system = buildSystemPrompt(cfg, agent.industry, knowledge, questionnaire?.fields.length ? questionnairePrompt(questionnaire) : null);
  await audit(user.orgId, user.id, "test_call.draft", "Agent", agent.id);
  return {
    assistant: inline(cfg, agent.industry, system, firstMessage(cfg, agent.industry)),
    variables: { businessName: demoBusinessName(agent) ?? s.businessName, agentName: agent.agentName, customerName: user.name.split(" ")[0], company: "", city: "", notes: "Browser draft test by staff." },
  };
}

const VOICE_IDS = [...VAPI_VOICES.map((v) => `vapi:${v.id}`), ...VOICE_PRESETS.map((v) => `azure:${v.id}`)];

const QuickInput = z.object({
  agentName: z.string().trim().min(1, "Give the test agent a name.").max(60),
  greeting: z.string().trim().min(2, "Write the first sentence the agent says.").max(400),
  instructions: z.string().trim().min(10, "Write a few lines about what the agent should do.").max(4000),
  language: z.enum(LANGUAGES.map((l) => l.id) as [string, ...string[]]),
  voice: z.enum(VOICE_IDS as [string, ...string[]]),
  llmModel: z.enum(LLM_MODELS),
  knowledge: z.string().max(12_000).optional().default(""),
});
export type QuickInputValue = z.input<typeof QuickInput>;

/** "Without an agent": a quick, throw-away assistant from a form (the call itself is saved as a test). */
async function quickAssistant(user: Guarded, input: QuickInputValue): Promise<BuildResult> {
  const parsed = QuickInput.safeParse(input);
  if (!parsed.success) return { error: parsed.error.issues.map((i) => i.message).join(" · ") };
  const d = parsed.data;
  const s = await getSettings(user.orgId);
  const [provider, voiceId] = d.voice.split(":") as [string, string];
  const cfg: AgentSettings = {
    businessName: s.businessName,
    agentName: d.agentName,
    agentInstructions: d.instructions,
    language: d.language,
    voiceProvider: provider,
    voiceId,
    voiceModel: null,
    voiceSpeed: 1,
    llmModel: d.llmModel,
    timezone: s.timezone,
    followUpHours: s.followUpHours,
    transferNumber: null,
    backgroundSound: "off",
  };
  const system = buildSystemPrompt(cfg, "general", d.knowledge.trim() || null, null);
  await audit(user.orgId, user.id, "test_call.quick");
  return {
    assistant: inline(cfg, "general", system, d.greeting),
    variables: { businessName: s.businessName, agentName: d.agentName, customerName: user.name.split(" ")[0], company: "", city: "", notes: "Quick browser test by staff." },
  };
}

/**
 * Saves a finished browser test (transcript + recording) by reading the call back from Vapi, so it is kept
 * even when Vapi's webhook cannot reach this app. Called a few times by the page right after the call ends.
 */
export async function saveBrowserTest(vapiCallId: string, agentId?: number | null): Promise<SyncResult> {
  const user = await requireUser(TEAM);
  const org = await loadOrg(user.orgId);
  if (!org || typeof vapiCallId !== "string") return { status: "missing" };
  const agent = typeof agentId === "number" && Number.isSafeInteger(agentId) && agentId > 0 ? agentId : null;
  try {
    return await syncVapiCall(org, vapiCallId, { agentId: agent, webOnly: true });
  } catch (e) {
    console.warn("[test call save]", user.orgId, e instanceof Error ? e.message : e);
    await logOps("test_call", e, { orgId: user.orgId });
    return { status: "missing", error: "The call could not be saved." };
  }
}

/**
 * Starts a browser test call ON THE SERVER with the platform's private key and returns only the room address
 * the browser joins. Nothing secret reaches the browser, the call is stamped with this workspace (so its
 * webhooks, recording and billing land here) and it is capped at the length the wallet pays for.
 */
export async function startTestCall(req: { agentId?: number; quick?: QuickInputValue }): Promise<StartResult> {
  const { user, error } = await guard();
  if (error) return { error };
  const org = await loadOrg(user.orgId);
  if (!org) return { error: "Workspace not found." };
  const s = await getSettings(user.orgId);
  const keys = await orgKeys(org, s);
  const key = keys.vapiPublicKey;
  if (!key) return { error: org.usePlatformKeys ? "Save your Vapi public key on Voice Accounts or Provider Keys first." : "The voice service is being set up for your workspace. Please contact support." };
  const allowance = await callAllowance(user.orgId, 600, { test: true });
  if (!allowance.ok) return { error: allowance.message };

  const agentId = typeof req.agentId === "number" && Number.isSafeInteger(req.agentId) && req.agentId > 0 ? req.agentId : null;
  const agent = agentId ? await agentById({ db: user.db }, agentId) : null;
  if (agentId && !agent) return { error: "Agent not found." };

  let target: { assistantId: string } | { assistant: InlineAssistant };
  let variables: Record<string, string>;
  if (req.quick) {
    const built = await quickAssistant(user, req.quick);
    if (!built.assistant) return { error: built.error ?? "Could not prepare the test agent." };
    target = { assistant: await withServer(org, built.assistant) };
    variables = built.variables ?? {};
  } else if (agent?.vapiAssistantId) {
    target = { assistantId: agent.vapiAssistantId };
    variables = { businessName: demoBusinessName(agent) ?? s.businessName, agentName: agent.agentName, customerName: user.name.split(" ")[0], company: "", city: "", notes: "Browser test call by staff." };
  } else if (agent) {
    const built = await draftAssistant(user, agent.id);
    if (!built.assistant) return { error: built.error ?? "Could not prepare the agent." };
    target = { assistant: await withServer(org, built.assistant) };
    variables = built.variables ?? {};
  } else {
    return { error: "Choose an agent." };
  }

  let call: { id?: string; webCallUrl?: string };
  try {
    call = await vapiApi<{ id?: string; webCallUrl?: string }>(key, "POST", "/call/web", {
      ...target,
      assistantOverrides: { variableValues: variables, maxDurationSeconds: allowance.maxSeconds, metadata: { orgId: org.id, agentId: agent?.id ?? null, test: true } },
      // Leaving the page ends the call, so nothing keeps running (and billing) in the background.
      roomDeleteOnUserLeaveEnabled: true,
    });
  } catch (e) {
    console.warn("[test call start]", user.orgId, e instanceof Error ? e.message : e);
    await logOps("test_call", e, { orgId: user.orgId });
    return { error: "The test call could not be started. Please try again in a minute." };
  }
  if (!call.id || !call.webCallUrl) return { error: "The test call could not be started." };
  const row = await ensureCall(org, { provider: "vapi", externalId: call.id, direction: "WEB", status: "queued", assistantId: "assistantId" in target ? target.assistantId : null });
  if (row && agent && row.agentId !== agent.id) await user.db.call.update({ where: { id: row.id }, data: { agentId: agent.id } });
  // Hold the money so a parallel call cannot spend it too (the call is already capped at allowance.maxSeconds).
  if (row) await reserveCallFunds(user.orgId, row.id, allowance.maxSeconds, { test: true }).catch((e) => logOps("wallet", e, { orgId: user.orgId }));
  await audit(user.orgId, user.id, "test_call.start", "Agent", agent?.id ?? undefined);
  return { id: call.id, webCallUrl: call.webCallUrl, maxSeconds: allowance.maxSeconds };
}

/** Inline test assistants report to this workspace's webhook (status, transcript, end of call → billing). */
async function withServer(org: Org, assistant: InlineAssistant): Promise<InlineAssistant> {
  const site = siteUrl();
  if (!/^https:\/\//.test(site) || /localhost|127\.0\.0\.1/.test(site)) return assistant;
  const secret = await ensureWebhookSecret(org.id);
  return {
    ...assistant,
    server: { url: `${site}/api/hooks/${org.publicKey}/vapi`, timeoutSeconds: 20, headers: { Authorization: `Bearer ${secret}` } },
    serverMessages: ["status-update", "end-of-call-report", "transcript"],
  };
}

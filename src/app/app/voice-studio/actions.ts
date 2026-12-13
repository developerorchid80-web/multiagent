"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { CARTESIA_MODELS, ELEVENLABS_MODELS, SARVAM_MODELS, SARVAM_SPEAKERS, VAPI_VOICES, VOICE_PRESETS, buildVoice, sarvamLanguage, type AgentSettings } from "@/lib/agent-config";
import { agentSettings } from "@/lib/agents";
import { isPlatformAdmin } from "@/lib/auth/platform";
import { hit } from "@/lib/rate-limit";
import { vapiApi } from "@/lib/vapi";
import { curatedVoice, voiceDisplayName } from "@/lib/white-label";
import { sarvamSpeak } from "@/lib/ai/test-keys";
import { loadOrg, orgKeys } from "@/lib/org";
import { getSettings } from "@/lib/settings";
import { audit } from "@/lib/audit";
import { requireUser } from "@/lib/auth/guard";
import { MANAGERS } from "@/lib/roles";
import { logOps } from "@/lib/ops";

export type VoiceState = { ok?: string; error?: string; at?: number } | undefined;

const Input = z.object({
  agentId: z.coerce.number().int().positive(),
  voiceProvider: z.enum(["vapi", "11labs", "cartesia", "sarvam", "azure"]),
  voiceId: z.string().trim().min(2, "Enter the voice id").max(80).regex(/^[\w.-]+$/, "Voice id: letters, numbers, dots and dashes"),
  voiceModel: z.string().trim().max(40).regex(/^[\w.:-]*$/),
});

/** "Use this voice": sets the agent's voice. Vapi / Azure voices must be from the list; models must match the provider. */
export async function saveVoice(_p: VoiceState, fd: FormData): Promise<VoiceState> {
  const user = await requireUser(MANAGERS);
  const parsed = Input.safeParse({
    agentId: fd.get("agentId"),
    voiceProvider: String(fd.get("voiceProvider") ?? ""),
    voiceId: String(fd.get("voiceId") ?? ""),
    voiceModel: String(fd.get("voiceModel") ?? ""),
  });
  if (!parsed.success) return { error: parsed.error.issues.map((i) => i.message).join(" · "), at: Date.now() };
  const d = parsed.data;
  const platform = await isPlatformAdmin(user);
  // White-label: customers choose from the curated voices only; special voices are set up by the platform team.
  if (!platform && !curatedVoice(`${d.voiceProvider}:${d.voiceId}`)) return { error: "Choose a voice from the list.", at: Date.now() };
  if (d.voiceProvider === "vapi" && !VAPI_VOICES.some((v) => v.id === d.voiceId)) return { error: "Choose a voice from the list.", at: Date.now() };
  if (d.voiceProvider === "azure" && !VOICE_PRESETS.some((v) => v.id === d.voiceId)) return { error: "Choose a voice from the list.", at: Date.now() };
  if (d.voiceProvider === "sarvam" && !SARVAM_SPEAKERS.some((v) => v.id === d.voiceId)) return { error: "Choose a Sarvam voice from the list.", at: Date.now() };
  const models: readonly { id: string }[] = d.voiceProvider === "11labs" ? ELEVENLABS_MODELS : d.voiceProvider === "cartesia" ? CARTESIA_MODELS : d.voiceProvider === "sarvam" ? SARVAM_MODELS : [];
  const voiceModel = models.length ? (models.some((m) => m.id === d.voiceModel) ? d.voiceModel : models[0].id) : null;
  // Tenant-scoped: an agent of another workspace is simply not found.
  const agent = await user.db.agent.findUnique({ where: { id: d.agentId }, select: { id: true, name: true, vapiAssistantId: true } });
  if (!agent) return { error: "Agent not found.", at: Date.now() };
  await user.db.agent.update({ where: { id: agent.id }, data: { voiceProvider: d.voiceProvider, voiceId: d.voiceId, voiceModel } });
  await audit(user.orgId, user.id, "agent.voice", "Agent", agent.id, { voice: `${d.voiceProvider}:${d.voiceId}`, model: voiceModel });
  revalidatePath("/app/voice-studio");
  revalidatePath(`/app/agents/${agent.id}`);
  if (!platform) {
    const name = voiceDisplayName(d.voiceProvider, d.voiceId);
    return {
      ok: agent.vapiAssistantId
        ? `${agent.name} now uses ${name}. Press “Update live agent” on the agent page to apply it to live calls.`
        : `${agent.name} now uses ${name}. Activate the agent on its page to use it on calls.`,
      at: Date.now(),
    };
  }
  return {
    ok: agent.vapiAssistantId
      ? `${agent.name} now uses ${d.voiceId}. Press “Connect / update Vapi” on the agent page to apply it to live calls.`
      : `${agent.name} now uses ${d.voiceId}. Connect the agent to Vapi to use it on calls.`,
    at: Date.now(),
  };
}

export type SampleState = { wav?: string; error?: string };

const SampleInput = z.object({
  agentId: z.coerce.number().int().positive(),
  speaker: z.string().refine((v) => SARVAM_SPEAKERS.some((x) => x.id === v), "Choose a Sarvam voice."),
  model: z.string().refine((v) => SARVAM_MODELS.some((x) => x.id === v), "Choose a Sarvam model."),
});

/**
 * A Sarvam sample, spoken by Sarvam with the workspace's own key (from Connections) and played in the
 * browser. Only the audio reaches the browser, never the key. Text is the agent's fixed sample line.
 */
export async function sarvamSample(input: { agentId: number; speaker: string; model: string }): Promise<SampleState> {
  const user = await requireUser(MANAGERS);
  if (!(await isPlatformAdmin(user))) return { error: "Choose a voice from the list." };
  const parsed = SampleInput.safeParse(input);
  if (!parsed.success) return { error: parsed.error.issues.map((i) => i.message).join(" · ") };
  const org = await loadOrg(user.orgId);
  if (!org) return { error: "Workspace not found." };
  const s = await getSettings(user.orgId);
  const key = (await orgKeys(org, s)).sarvamKey;
  if (!key) return { error: "Save your Sarvam key on the Connections page to play Sarvam voices." };
  const agent = await user.db.agent.findUnique({ where: { id: parsed.data.agentId }, select: { agentName: true, language: true } });
  if (!agent) return { error: "Agent not found." };
  const text = agent.language === "en"
    ? `Hi, thanks for calling ${s.businessName}, this is ${agent.agentName}. How can I help you today?`
    : `नमस्ते! ${s.businessName} में आपका स्वागत है, मेरा नाम ${agent.agentName} है। बताइए, आज मैं आपकी क्या मदद करूँ?`;
  return sarvamSpeak(key, { text, speaker: parsed.data.speaker, model: parsed.data.model, language: sarvamLanguage(agent.language) });
}

/** The sample line in the agent's language (gender-neutral Hindi, so it fits every voice). */
function sampleLine(s: AgentSettings) {
  if (s.language === "en") return `Hi, thanks for calling ${s.businessName}, this is ${s.agentName}. How can I help you today?`;
  return `नमस्ते! ${s.businessName} में आपका स्वागत है, मेरा नाम ${s.agentName} है। बताइए, आज मैं आपकी क्या मदद करूँ?`;
}

export type VoiceSampleResult = { id?: string; webCallUrl?: string; error?: string };

const VoiceSampleInput = z.object({
  agentId: z.coerce.number().int().positive(),
  provider: z.enum(["vapi", "azure", "11labs", "cartesia"]),
  voiceId: z.string().trim().min(2).max(80).regex(/^[\w.-]+$/),
  voiceModel: z.string().trim().max(40).regex(/^[\w.:-]*$/).nullish(),
});

/**
 * A voice sample: a short call created ON THE SERVER with the platform key (an assistant that only says its
 * first line, at most 20 seconds). The browser only joins the room it gets back, listening with the
 * microphone off; no key and no provider settings reach it. Samples are free (no call record, no charge)
 * and limited per person so they cannot be used as free calls.
 */
export async function startVoiceSample(input: { agentId: number; provider: string; voiceId: string; voiceModel?: string | null }): Promise<VoiceSampleResult> {
  const user = await requireUser(MANAGERS);
  const parsed = VoiceSampleInput.safeParse(input);
  if (!parsed.success) return { error: "Choose a voice from the list." };
  const d = parsed.data;
  const platform = await isPlatformAdmin(user);
  if (!platform && !curatedVoice(`${d.provider}:${d.voiceId}`)) return { error: "Choose a voice from the list." };
  if (!hit(`voice-sample:${user.id}`, 30, 10 * 60_000).ok) return { error: "You have played many samples in a short time. Please wait a few minutes." };
  const org = await loadOrg(user.orgId);
  if (!org) return { error: "Workspace not found." };
  const s = await getSettings(user.orgId);
  const key = (await orgKeys(org, s)).vapiPublicKey;
  if (!key) return { error: platform ? "Save your Vapi public key on Voice Accounts or Provider Keys to play samples." : "Voice samples will be available once your calling line is set up." };
  const agent = await user.db.agent.findUnique({ where: { id: d.agentId } });
  if (!agent) return { error: "Agent not found." };
  const settings = agentSettings(agent, s);
  const assistant = {
    firstMessage: sampleLine(settings),
    firstMessageMode: "assistant-speaks-first",
    model: { provider: "openai", model: "gpt-4o-mini", messages: [{ role: "system", content: "Say only your first message." }] },
    voice: buildVoice({ ...settings, voiceProvider: d.provider, voiceId: d.voiceId, voiceModel: d.voiceModel ?? null }),
    maxDurationSeconds: 20,
    artifactPlan: { recordingEnabled: false },
  };
  try {
    const call = await vapiApi<{ id?: string; webCallUrl?: string }>(key, "POST", "/call/web", {
      assistant,
      assistantOverrides: { metadata: { orgId: org.id, sample: true } },
      roomDeleteOnUserLeaveEnabled: true,
    });
    if (!call.id || !call.webCallUrl) return { error: "The sample could not be played. Please try again." };
    return { id: call.id, webCallUrl: call.webCallUrl };
  } catch (e) {
    const msg = e instanceof Error ? e.message : "error";
    console.warn("[voice sample]", user.orgId, msg);
    await logOps("test_call", `voice sample: ${msg}`, { orgId: user.orgId, level: "warn" });
    return { error: platform ? `Could not play the sample: ${msg}` : "The sample could not be played right now. Please try again in a minute." };
  }
}

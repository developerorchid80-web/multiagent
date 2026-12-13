import "server-only";
import { prisma } from "./db";
import { buildModel, buildTranscriber, buildTurnTaking, buildVoice, VAPI_VOICES, type AgentSettings } from "./agent-config";
import { validLlmModel } from "./ai/providers";
import { sha256 } from "./crypto";
import { orgKeys, platformOrgId } from "./org";
import { getSettings } from "./settings";
import { vapiApi } from "./vapi";
import { vapiAccountsFor, withVapiFallback, type ResolvedVapiAccount } from "./providers/accounts";

/**
 * Live voice demo studio (/live): a real-time voice conversation with an AI agent in the browser, configured
 * by the Super Admin. The call is created HERE with the platform's private key and an inline assistant built
 * from the saved settings; the browser receives only the room address and joins with the Vapi Web SDK
 * (WebRTC audio both ways). Nothing secret reaches the browser. Usage is capped per visitor and per day.
 */

export const LIVE_DEMO_DEFAULTS = {
  enabled: false,
  title: "Talk to our AI voice agent",
  agentName: "Ava",
  llmProvider: "openai",
  llmModel: "gpt-4.1-mini",
  voiceProvider: "vapi",
  voiceId: "Naina",
  language: "multi",
  temperature: 0.6,
  systemPrompt:
    "You are Ava, a friendly AI voice agent showing visitors what an AI phone agent can do for their business. " +
    "Keep every reply short (one or two sentences), warm and natural, like a real receptionist. Ask what kind of business they run, " +
    "then show how you would answer their customers' calls, book appointments and qualify leads. Never invent prices or promises.",
  firstMessage: "Hi! I'm Ava, an AI voice agent. What kind of business do you run? I'll show you how I'd answer your customers.",
  maxDurationSec: 180,
  perIpPerHour: 4,
  maxSessionsPerDay: 200,
};

export type LiveDemoConfigInput = typeof LIVE_DEMO_DEFAULTS;

export async function loadLiveDemoConfig() {
  return (await prisma.liveDemoConfig.findUnique({ where: { id: 1 } })) ?? (await prisma.liveDemoConfig.upsert({ where: { id: 1 }, update: {}, create: { id: 1, ...LIVE_DEMO_DEFAULTS } }));
}

export class DemoError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export async function saveLiveDemoConfig(input: LiveDemoConfigInput) {
  if (!validLlmModel(input.llmProvider, input.llmModel)) throw new DemoError("That AI model is not supported by the voice platform.");
  if (!VAPI_VOICES.some((v) => v.id === input.voiceId)) throw new DemoError("Choose one of the listed voices.");
  const data = { ...input, temperature: Math.min(1.5, Math.max(0, input.temperature)) };
  await prisma.liveDemoConfig.upsert({ where: { id: 1 }, update: data, create: { id: 1, ...data } });
}

/** Public view of the demo (no prompt, no model, no keys). */
export async function liveDemoPublic() {
  const c = await loadLiveDemoConfig().catch(() => null);
  return c ? { enabled: c.enabled, title: c.title, agentName: c.agentName, maxDurationSec: c.maxDurationSec } : { enabled: false, title: LIVE_DEMO_DEFAULTS.title, agentName: "Ava", maxDurationSec: 180 };
}

/** The assistant sent to the voice platform for one demo conversation. */
export function demoAssistant(c: Awaited<ReturnType<typeof loadLiveDemoConfig>>): Record<string, unknown> {
  const cfg: AgentSettings = {
    businessName: "MultiVoice", agentName: c.agentName, agentInstructions: null, language: c.language, voiceProvider: "vapi", voiceId: c.voiceId,
    voiceModel: null, voiceSpeed: 1, llmModel: c.llmModel, llmProvider: c.llmProvider, timezone: "Asia/Kolkata", followUpHours: 24, transferNumber: null, backgroundSound: "off",
  } as AgentSettings;
  const model = buildModel(cfg, c.systemPrompt, c.llmProvider === "anthropic" ? {} : { temperature: c.temperature });
  return {
    name: `Live demo · ${c.agentName}`.slice(0, 40),
    firstMessageMode: "assistant-speaks-first",
    firstMessage: c.firstMessage,
    model,
    voice: buildVoice(cfg),
    transcriber: buildTranscriber(cfg),
    ...buildTurnTaking(),
    backgroundSound: "off",
    maxDurationSeconds: c.maxDurationSec,
    // Demo conversations are not recorded.
    artifactPlan: { recordingEnabled: false },
    metadata: { liveDemo: true },
  };
}

/** Platform voice accounts, best first, plus the Connections key as a last resort. */
async function platformAccounts(): Promise<ResolvedVapiAccount[]> {
  const pid = await platformOrgId();
  if (!pid) return [];
  const accounts = await vapiAccountsFor(pid).catch(() => []);
  const s = await getSettings(pid);
  const k = await orgKeys({ usePlatformKeys: true }, s);
  const withPub = accounts.map((a) => ({ ...a, publicKey: a.publicKey ?? k.vapiPublicKey }));
  return k.vapiApiKey && !withPub.some((a) => a.apiKey === k.vapiApiKey)
    ? [...withPub, { id: "", apiKey: k.vapiApiKey, publicKey: k.vapiPublicKey, label: "Connections key" }]
    : withPub;
}

export const hashIp = (ip: string) => sha256(`live-demo:${process.env.AUTH_SECRET ?? ""}:${ip}`);

/**
 * Start one demo conversation for a visitor. Enforces the switch, the per-visitor hourly limit and the daily
 * cap in the database (works across server instances). Falls back to the next platform account on an
 * account-side failure.
 */
export async function startLiveDemo(ip: string, now = new Date()): Promise<{ sessionId: string; id: string; webCallUrl: string; maxSeconds: number }> {
  const c = await loadLiveDemoConfig();
  if (!c.enabled) throw new DemoError("The live demo is switched off right now.", 503);
  const ipHash = hashIp(ip);
  const dayStart = new Date(now.getTime() - 24 * 3_600_000);
  const [mine, today] = await Promise.all([
    prisma.liveDemoSession.count({ where: { ipHash, startedAt: { gte: new Date(now.getTime() - 3_600_000) } } }),
    prisma.liveDemoSession.count({ where: { startedAt: { gte: dayStart } } }),
  ]);
  if (mine >= c.perIpPerHour) throw new DemoError("You have used the live demo a few times this hour. Please try again later.", 429);
  if (today >= c.maxSessionsPerDay) throw new DemoError("The live demo has reached today's limit. Please come back tomorrow.", 429);
  const accounts = await platformAccounts();
  const webAccounts = accounts.filter((a) => a.publicKey);
  if (!webAccounts.length) throw new DemoError("The live demo needs a Vapi public key on the default voice account.", 503);
  // Count the session before calling out, so parallel requests cannot exceed the limits.
  const session = await prisma.liveDemoSession.create({ data: { ipHash } });
  try {
    const assistant = demoAssistant(c);
    const { result } = await withVapiFallback(webAccounts, (a) =>
      vapiApi<{ id?: string; webCallUrl?: string }>(a.publicKey!, "POST", "/call/web", { assistant, roomDeleteOnUserLeaveEnabled: true }),
    );
    if (!result.id || !result.webCallUrl) throw new DemoError("The voice platform did not return a call room.", 502);
    await prisma.liveDemoSession.update({ where: { id: session.id }, data: { vapiCallId: result.id } });
    return { sessionId: session.id, id: result.id, webCallUrl: result.webCallUrl, maxSeconds: c.maxDurationSec };
  } catch (e) {
    await prisma.liveDemoSession.delete({ where: { id: session.id } }).catch(() => undefined);
    throw e instanceof DemoError ? e : new DemoError("The live demo could not start. Please try again in a moment.", 502);
  }
}

/** The visitor ended the conversation: store its length (from the voice platform's own record when available). */
export async function endLiveDemo(sessionId: string): Promise<void> {
  const s = await prisma.liveDemoSession.findUnique({ where: { id: sessionId } });
  if (!s || s.endedAt) return;
  let durationSec: number | null = Math.round((Date.now() - s.startedAt.getTime()) / 1000);
  if (s.vapiCallId) {
    const accounts = await platformAccounts().catch(() => []);
    for (const a of accounts) {
      try {
        const call = await vapiApi<{ startedAt?: string; endedAt?: string }>(a.apiKey, "GET", `/call/${encodeURIComponent(s.vapiCallId)}`);
        if (call.startedAt && call.endedAt) durationSec = Math.max(0, Math.round((Date.parse(call.endedAt) - Date.parse(call.startedAt)) / 1000));
        break;
      } catch {
        /* try the next account */
      }
    }
  }
  await prisma.liveDemoSession.update({ where: { id: sessionId }, data: { endedAt: new Date(), durationSec } });
}

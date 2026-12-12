import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { chatProviders, chatWithFallback, type ChatKeys, type ChatProvider } from "@/lib/ai/chat";
import { cleanHistory, demoReply, sanitizeReply } from "@/lib/demo-bot";
import { DEMO_INDUSTRIES, type DemoIndustry } from "@/lib/demo-content";
import { prisma } from "@/lib/db";
import { emailConfigured, sendEmail } from "@/lib/email";
import { loadOrg, orgKeys, platformOrgId } from "@/lib/org";
import { logOps } from "@/lib/ops";
import { hit, requestIp } from "@/lib/rate-limit";
import { getSettings } from "@/lib/settings";
import { siteUrl } from "@/lib/site";
import { agentById, type ClipId } from "@/lib/voice-demo/agents";
import { indianMobile, parseVoiceAnswer, voiceSystemPrompt } from "@/lib/voice-demo/brain";

/**
 * Public: one turn of the voice demo (/demo). The visitor's words (from the browser's speech recognition)
 * go to the AI with the PLATFORM's keys, tried fastest first: Groq → Gemini → OpenRouter. When every AI is
 * busy or out of free quota, the built-in FAQ bot answers, so the demo never goes silent. A completed booking
 * is saved as a real Consultation in the platform owner's workspace and e-mailed to its owners.
 * No key, provider name or prompt ever reaches the browser.
 */
export const dynamic = "force-dynamic";
export const maxDuration = 20;

const Input = z.object({
  agent: z.string().max(30),
  gender: z.enum(["female", "male"]),
  lang: z.enum(["en", "hi"]),
  messages: z.array(z.unknown()).max(40),
  state: z.unknown().optional(),
});

function sameOrigin(req: NextRequest) {
  const host = req.headers.get("host");
  const source = req.headers.get("origin") || req.headers.get("referer");
  if (!host || !source) return false;
  try {
    return new URL(source).host === host;
  } catch {
    return false;
  }
}

async function platformKeys(): Promise<ChatKeys> {
  const env = { geminiKey: process.env.GEMINI_API_KEY?.trim() || null, groqKey: process.env.GROQ_API_KEY?.trim() || null, openrouterKey: process.env.OPENROUTER_API_KEY?.trim() || null };
  try {
    const id = await platformOrgId();
    const org = id ? await loadOrg(id) : null;
    if (!org) return env;
    const k = await orgKeys(org, await getSettings(org.id));
    return { geminiKey: k.geminiKey ?? env.geminiKey, groqKey: k.groqKey ?? env.groqKey, openrouterKey: k.openrouterKey ?? env.openrouterKey };
  } catch {
    return env;
  }
}

/** Voice needs speed: Groq first, then Gemini, then OpenRouter. A provider that just failed rests for 2 minutes. */
const resting = new Map<string, number>();
function voiceOrder(list: ChatProvider[]): ChatProvider[] {
  const rank: Record<string, number> = { groq: 0, google: 1, openrouter: 2 };
  const now = Date.now();
  const sorted = [...list].sort((a, b) => rank[a.provider] - rank[b.provider]);
  const fresh = sorted.filter((p) => (resting.get(p.provider) ?? 0) < now);
  return fresh.length ? fresh : sorted;
}

async function saveBooking(agentLabel: string, business: string, agentName: string, b: { name: string; phone: string; time: string; topic: string }): Promise<number | false> {
  const orgId = await platformOrgId();
  if (!orgId) return false;
  const c = await prisma.consultation.create({
    data: {
      organizationId: orgId, name: b.name, phone: b.phone, preferredLabel: b.time.slice(0, 80) || null,
      topic: `[Website voice demo · ${agentLabel} · ${business} · ${agentName}] ${b.topic}`.slice(0, 300), status: "interested",
    },
    select: { id: true },
  });
  if (emailConfigured()) {
    const owners = await prisma.user.findMany({ where: { organizationId: orgId, role: "SUPER_ADMIN", active: true }, select: { email: true } });
    const text = `New consultation from the website voice demo (${agentLabel}, ${agentName}).\n\nName: ${b.name}\nMobile: ${b.phone}\nPreferred time: ${b.time || "—"}\nAbout: ${b.topic || "—"}\n\nOpen: ${siteUrl()}/app/consultations`;
    await Promise.all(owners.map((o) => sendEmail(o.email, `New demo lead: ${b.name}`, text).catch(() => false)));
  }
  return c.id;
}

export async function POST(req: NextRequest) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "Not allowed." }, { status: 403 });
  const ip = requestIp(req.headers);
  const limit = hit(`voice-demo:${ip}`, 60, 10 * 60_000);
  if (!limit.ok) return NextResponse.json({ error: "Too many messages. Please wait a few minutes." }, { status: 429 });
  const raw = await req.text();
  if (raw.length > 14_000) return NextResponse.json({ error: "Too large" }, { status: 413 });
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "Bad JSON" }, { status: 400 });
  }
  const parsed = Input.safeParse(parsedBody);
  const agent = parsed.success ? agentById(parsed.data.agent) : undefined;
  if (!parsed.success || !agent) return NextResponse.json({ error: "Invalid request" }, { status: 422 });
  const history = cleanHistory(parsed.data.messages);
  if (!history) return NextResponse.json({ error: "Invalid request" }, { status: 422 });
  const { gender, lang } = parsed.data;
  const persona = agent[gender];
  const t = Date.now();

  // AI turn (daily budget per visitor; free tiers are small).
  const budget = hit(`voice-demo-ai:${ip}`, 200, 24 * 60 * 60_000);
  const providers = budget.ok ? voiceOrder(chatProviders(await platformKeys())) : [];
  if (providers.length) {
    const answer = await chatWithFallback(providers, { system: voiceSystemPrompt(agent, gender, lang), messages: history, maxTokens: 260, temperature: 0.4, deadlineMs: 9000, timeoutMs: 5000 });
    // Mark providers that were skipped because they failed (the winner is first among the rest).
    if (answer) {
      for (const p of providers) {
        if (p.provider === answer.provider) break;
        resting.set(p.provider, Date.now() + 2 * 60_000);
      }
    }
    if (answer) {
      const a = parseVoiceAnswer(answer.text, lang);
      const say = sanitizeReply(a.say);
      if (say) {
        let booked: number | false | null = null;
        if (a.booking) {
          const phone = indianMobile(a.booking.phone);
          if (phone && hit(`voice-demo-book:${ip}`, 3, 60 * 60_000).ok) {
            booked = await saveBooking(agent.label, agent.business, persona.name, { ...a.booking, phone }).catch(async (e) => {
              await logOps("other", `voice demo booking: ${e instanceof Error ? e.message : e}`);
              return false as const;
            });
          }
        }
        return NextResponse.json({ say, clip: a.clip, lang: a.lang, end: a.end, booked: Boolean(booked), booking: booked && a.booking ? { name: a.booking.name, time: a.booking.time } : null, ai: true, ms: Date.now() - t });
      }
    }
  }

  // No AI available: the built-in FAQ bot (industry agents) or a recorded fallback line (general agent).
  if ((DEMO_INDUSTRIES as string[]).includes(agent.id)) {
    const rule = demoReply(agent.id as DemoIndustry, history[history.length - 1].content, parsed.data.state, lang);
    const clip: ClipId | null = rule.intent === "bye" ? "bye" : rule.intent === "unknown" ? "fallback" : null;
    const say = rule.intent === "greeting" ? rule.reply.replace(/\b(Riya|Aarav|Meera|Neha|Kabir|Zara|Diya)\b/, persona.name) : rule.reply;
    return NextResponse.json({ say, clip, lang: rule.lang, end: rule.intent === "bye", booked: false, booking: null, state: rule.state, ai: false, ms: Date.now() - t });
  }
  return NextResponse.json({ say: "", clip: "fallback", lang, end: false, booked: false, booking: null, ai: false, ms: Date.now() - t });
}

/**
 * Writes docs/demo-agents/KNOWLEDGE-BASE.md from src/lib/voice-demo/agents.ts (the single source of truth):
 *   npx tsx scripts/export-demo-kb.ts
 * Each agent section is ready to paste into Google AI Studio as a system instruction / knowledge base.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLIP_IDS, VOICE_AGENTS, clipText } from "../src/lib/voice-demo/agents";

const out: string[] = [
  "# Voice demo agents — knowledge base",
  "",
  "Generated from `src/lib/voice-demo/agents.ts` by `npx tsx scripts/export-demo-kb.ts`. Edit the TS file, not this one.",
  "All businesses are fictional, for the website demo. Each section is ready to paste into Google AI Studio",
  "(System instructions) to test an agent, or to give Gemini TTS the context for a voice.",
  "",
];
for (const a of VOICE_AGENTS) {
  out.push(`---`, "", `## ${a.label} — ${a.business}`, "");
  out.push(`- **Tagline:** ${a.tagline}`, `- **Role:** ${a.role}`, `- **Books:** ${a.booking}`);
  out.push(`- **Female agent:** ${a.female.name} — Gemini voice \`${a.female.geminiVoice}\` — ${a.female.style}`);
  out.push(`- **Male agent:** ${a.male.name} — Gemini voice \`${a.male.geminiVoice}\` — ${a.male.style}`);
  out.push(`- **Try saying:** ${a.hints.map((h) => `“${h}”`).join(", ")}`, "");
  out.push("### System instruction (paste into AI Studio)", "", "```text");
  out.push(
    `You are ${a.female.name} (or ${a.male.name} for the male voice), the AI voice ${a.role.toLowerCase()} for ${a.business}.`,
    "You are on a live phone-style voice call. Speak in 1–2 short, warm sentences. Reply in the caller's language:",
    "English → English; Hindi/Hinglish → Hindi (Devanagari) keeping common English words in English.",
    "Answer ONLY from the knowledge below; if something is missing, offer to have the team call back.",
    `To book a ${a.booking.toLowerCase()}, ask one at a time for: name, 10-digit mobile number (read it back), preferred day and time, and what it is about. Then confirm using their name and the time.`,
    "If the caller interrupts or changes topic, follow the new topic straight away.",
    "",
    a.knowledge.trim(),
  );
  out.push("```", "");
  out.push("### Recorded clip lines", "", "| Clip | English | Hindi (female) |", "|---|---|---|");
  for (const c of CLIP_IDS) out.push(`| ${c} | ${clipText(a, "female", "en", c)} | ${clipText(a, "female", "hi", c)} |`);
  out.push("", `Male Hindi lines use the male verb forms automatically (बोल रहा हूँ, कर सकता हूँ).`, "");
}
const dir = join(process.cwd(), "docs", "demo-agents");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "KNOWLEDGE-BASE.md"), out.join("\n"));
console.log("wrote docs/demo-agents/KNOWLEDGE-BASE.md");

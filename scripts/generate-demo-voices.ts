/**
 * Generates the voice demo's recorded clips with Gemini TTS (one-time, run on your own machine):
 *
 *   GEMINI_API_KEY=... npx tsx scripts/generate-demo-voices.ts                 # everything still missing
 *   GEMINI_API_KEY=... npx tsx scripts/generate-demo-voices.ts --agent real_estate --gender female --lang hi
 *   ... --force                                                                 # re-generate existing files
 *
 * Writes public/demo-voices/<agent>/<gender>/<lang>/<clip>.wav (24 kHz mono) and public/demo-voices/manifest.json,
 * which tells the demo page which clips exist. Lines and voices come from src/lib/voice-demo/agents.ts.
 * Model: GEMINI_TTS_MODEL (default gemini-2.5-flash-preview-tts; use the TTS model shown in Google AI Studio).
 * Your own recorded files work too: drop <clip>.wav or <clip>.mp3 into the same folders and run with --manifest-only.
 */
import { mkdirSync, existsSync, readdirSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { CLIP_IDS, VOICE_AGENTS, clipKey, clipText, type Gender, type Lang } from "../src/lib/voice-demo/agents";

const args = process.argv.slice(2);
const opt = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const KEY = process.env.GEMINI_API_KEY?.trim();
const MODEL = process.env.GEMINI_TTS_MODEL?.trim() || "gemini-2.5-flash-preview-tts";
const ROOT = join(process.cwd(), "public", "demo-voices");
const force = args.includes("--force");
const manifestOnly = args.includes("--manifest-only");

function wav(pcm: Buffer, rate = 24000): Buffer {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVE", 8); h.write("fmt ", 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function tts(text: string, voice: string, style: string): Promise<Buffer> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": KEY! },
      body: JSON.stringify({
        contents: [{ parts: [{ text: `${style}\nSay exactly this, nothing else:\n${text}` }] }],
        generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } },
      }),
    });
    if (res.status === 429 || res.status >= 500) { await sleep(5000 * (attempt + 1)); continue; }
    const body = (await res.json()) as { candidates?: { content?: { parts?: { inlineData?: { data?: string; mimeType?: string } }[] } }[]; error?: { message?: string } };
    if (!res.ok) throw new Error(`Gemini TTS ${res.status}: ${body.error?.message ?? "error"}`);
    const part = body.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
    if (!part?.inlineData?.data) throw new Error("Gemini TTS returned no audio");
    const rate = Number(/rate=(\d+)/.exec(part.inlineData.mimeType ?? "")?.[1] ?? 24000);
    return wav(Buffer.from(part.inlineData.data, "base64"), rate);
  }
  throw new Error("Gemini TTS kept rate-limiting; run the script again later (it continues where it stopped).");
}

function writeManifest() {
  const manifest: Record<string, string> = {};
  for (const a of VOICE_AGENTS) for (const g of ["female", "male"] as Gender[]) for (const l of ["en", "hi"] as Lang[]) {
    const dir = join(ROOT, a.id, g, l);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) {
      const m = /^([a-z_0-9]+)\.(wav|mp3|ogg)$/.exec(f);
      if (m && (CLIP_IDS as string[]).includes(m[1]) && statSync(join(dir, f)).size > 1000) manifest[clipKey(a.id, g, l, m[1] as never)] = `/demo-voices/${a.id}/${g}/${l}/${f}`;
    }
  }
  mkdirSync(ROOT, { recursive: true });
  writeFileSync(join(ROOT, "manifest.json"), JSON.stringify(manifest, null, 2));
  console.log(`manifest.json: ${Object.keys(manifest).length} clips`);
}

async function main() {
  if (manifestOnly) return writeManifest();
  if (!KEY) throw new Error("Set GEMINI_API_KEY (Google AI Studio → Get API key). It is only used on this machine.");
  const agents = VOICE_AGENTS.filter((a) => !opt("agent") || a.id === opt("agent"));
  const genders = (["female", "male"] as Gender[]).filter((g) => !opt("gender") || g === opt("gender"));
  const langs = (["en", "hi"] as Lang[]).filter((l) => !opt("lang") || l === opt("lang"));
  let made = 0, skipped = 0;
  for (const a of agents) for (const g of genders) for (const l of langs) {
    const dir = join(ROOT, a.id, g, l);
    mkdirSync(dir, { recursive: true });
    for (const c of CLIP_IDS) {
      const file = join(dir, `${c}.wav`);
      if (!force && (existsSync(file) || existsSync(join(dir, `${c}.mp3`)))) { skipped++; continue; }
      const text = clipText(a, g, l, c);
      const p = a[g];
      process.stdout.write(`${a.id}/${g}/${l}/${c} (${p.geminiVoice}) … `);
      writeFileSync(file, await tts(text, p.geminiVoice, `Voice: ${p.style} Language: ${l === "hi" ? "Hindi (Indian accent)" : "Indian English"}.`));
      made++;
      console.log("ok");
      await sleep(1500); // stay under free-tier requests per minute
    }
  }
  console.log(`done: ${made} generated, ${skipped} already there`);
  writeManifest();
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });

# Voice demo (/demo) — ElevenLabs-style, free stack

| Layer | What | Cost |
|---|---|---|
| Listen | Browser speech recognition (Chrome, Edge, Safari), English or Hindi | free |
| Think | `/api/demo/voice`: Groq → Gemini → OpenRouter (free tiers); built-in FAQ bot when all are busy | free tiers |
| Speak | Recorded Gemini TTS clips when one fits, otherwise the browser's natural voice | free (clips one-time) |
| Interrupt | Mic stays on while the agent talks; speaking stops it (echo of its own voice is ignored) | free |
| Book | Name, mobile, time → saved as a Consultation in the platform workspace + e-mail to the owners | free |

## Files

- `src/lib/voice-demo/agents.ts`: the 8 agents (personas, voices, colours, knowledge, clip lines). Edit here.
- `KNOWLEDGE-BASE.md`: generated from the file above. Regenerate with `npx tsx scripts/export-demo-kb.ts`.
- `TTS-SCRIPTS.md`: 2–3 minute two-speaker showcase scripts for Google AI Studio.
- `src/app/(site)/demo/AgentStudio.tsx`: the UI. `src/app/api/demo/voice/route.ts`: the brain.

## Setup

1. **Keys.** Get one free key from each provider (your own account each):
   - Groq: console.groq.com
   - Gemini: aistudio.google.com → Get API key
   - OpenRouter: openrouter.ai/keys

   Put them in Admin → AI models, or in the server environment as `GROQ_API_KEY`, `GEMINI_API_KEY` and `OPENROUTER_API_KEY`.
2. **Optional model overrides:** `DEMO_GROQ_MODEL`, `DEMO_GEMINI_MODEL`, `DEMO_OPENROUTER_MODEL`. Free model ids change from time to time.
3. **Recorded voice clips** (one-time, on your machine):
   ```powershell
   $env:GEMINI_API_KEY="..."; $env:GEMINI_TTS_MODEL="gemini-2.5-flash-preview-tts"; npx tsx scripts/generate-demo-voices.ts
   ```
   - This makes 384 clips (8 agents × 2 voices × 2 languages × 12 lines) in `public/demo-voices/` and writes `manifest.json`.
   - If the free quota runs out, run it again; it continues where it stopped.
   - Change voices per agent in `agents.ts` (`geminiVoice`).
   - **Your own recordings:** put `<clip>.wav` or `.mp3` files in `public/demo-voices/<agent>/<female|male>/<en|hi>/`, then run the generator with `--manifest-only`.
4. **E-mail alerts for demo bookings:** set `RESEND_API_KEY` and `EMAIL_FROM`. Bookings always appear in the platform workspace under **Consultations**.

## Limits

- **Visitors:** 60 turns per 10 minutes, 200 AI turns per day, and 3 bookings per hour per visitor. Calls end after 3 minutes.
- **Language and browsers:**
  - Speech recognition listens in one language at a time. The agent switches the recognition language when the visitor changes language, and there is an English/हिंदी toggle.
  - Firefox has no speech recognition; visitors can type instead.
- **Interruptions:** best with headphones. On speakers the agent's own voice is filtered out, but very loud rooms can still trigger a stop.

# MultiVoice — AI voice agents for every business

A multi-tenant SaaS: any business signs up, gets a **private workspace** and an AI phone agent built for
its industry. The agent answers inbound calls 24/7, makes consented outbound calls, answers from the
business's own documents, books appointments and callbacks, and logs every call (transcript, recording,
summary, outcome, cost) in a built-in CRM.

**Industry agents:** Real estate · Travel agency · Doctor & clinic appointments · Household services ·
Field service booking · Marketing agency · General business.

## Stack
- **Next.js 15 + React 19 + Tailwind 4** on **Vercel** (portal, website, webhooks)
- **Supabase Postgres + Prisma** (all data; every row belongs to one organization)
- **Vapi** (speech-to-text, AI model, voice; browser test calls) with **Dograh** as automatic backup
- **Twilio** phone numbers (imported into Vapi with one click)

## What is in it
- **Accounts & security:** one sign-up for every business (no industry question; the owner picks what the first
  agent does in a welcome step after sign-in), open sign-up (or invite-only), one workspace per business, roles (Owner/Admin,
  Manager, Agent, Viewer), team invites, password reset by e-mail (Resend) or by the owner. Tenant isolation
  is enforced in one place (`src/lib/tenant.ts`) and tested against a real database. Provider keys are
  AES-256-GCM encrypted per workspace; each workspace has its own webhook URL and secret.
- **Several agents per workspace (Agents page):** e.g. a real-estate desk *and* a travel desk. Each agent has
  its own industry template, name, caller language (English, Hindi, English+Hindi), voice (natural Vapi
  voices Naina/Sagar by default, ElevenLabs, Cartesia, or Azure), office background ambience, AI model, hand-over number, extra instructions, Twilio numbers, Vapi assistant and
  optional own knowledge. Calls are routed to the agent that owns the number called; contacts can be assigned
  to an agent for outbound calls; the default agent takes everything else. **Connect / update Vapi** creates
  the tools once and one assistant per agent.
- **Conversation Intelligence & Data Automation** (`/app/intelligence`): question builder (11 answer types,
  required, choices, validation, conditions, templates, scoring rules) assigned to agents; the agent records each
  answer live (`record_answer` tool) with type validation; after the call every answer is checked against the
  customer's own words (never invented), the lead is scored with reasons, and summary / intent / objections / next
  action are saved. Extracted-data table, live tracking, Excel/CSV exports, Google Sheets sync (service account
  or Google sign-in), n8n / webhooks (signed, retried, logged) and a REST API with tokens (`/api/v1`,
  OpenAPI at `/api/v1/openapi.json`). Design: docs/CONVERSATION-INTELLIGENCE.md · API: docs/API.md ·
  Integrations: docs/INTEGRATIONS.md.
- **SaaS billing:** 14-day free trial with every feature at sign-up, then Starter ₹1,999 / Growth ₹4,999 / Pro
  ₹9,999 per month (yearly = 10 months), paid with Razorpay (UPI, cards, netbanking) or Stripe (international
  cards). Expired workspaces keep their data; calls, the dialer and integrations pause. Setup: docs/BILLING.md.
- **Website demo (`/demo`, "Talk to the bot"):** visitors talk (browser speech recognition + spoken replies) or
  type to a demo agent for 6 industries, in English, Hindi or Hinglish. Works with no keys and no cost (built-in
  example businesses, nothing stored, rate-limited). Optional **live AI voice call**: mark agents of the owner
  workspace "Use in website demo" and connect them — visitors then get a real Vapi web call (3 min max).
- **Human-like voice:** natural Indian-accented voices, a conversational prompt (short sentences, varied
  acknowledgements, everyday Hinglish instead of formal Hindi, empathy, the caller's name), Deepgram Nova-3
  `multi`, sentence chunking, denoising, noise-proof interruptions (see `src/lib/agent-config.ts`).
- **Knowledge base:** PDFs of any length (100+ pages tested), Word, Excel, PowerPoint, HTML, CSV, JSON,
  Markdown. Sheets are read row by row; Hinglish ↔ Hindi matching and typo tolerance; an upload self-test;
  small knowledge bases are given to the agent in full (updated automatically after changes).
- **CRM:** dashboard + setup checklist, contacts (CSV import, industry details the agent collected), calls
  (transcript, recording), follow-ups ("teach the agent"), appointments, campaigns/dialer with consent,
  calling hours, retries, budget and provider failover.
- **Design (MultiVoice design list):** dark premium website (forest #071C16 / #0B2119, mint highlights), light
  enterprise dashboard (#F8FAFC, white cards, emerald #059669 actions, active #E8F5EE), Inter, cards 12 px,
  buttons and inputs 8 px, call-state colours (connected, ringing, in progress, completed, failed, missed,
  transferred; inbound emerald, outbound blue). All colours are tokens in `src/app/globals.css`.
- **Live calls** (near-real-time, refreshes every few seconds), **Analytics** (Recharts), **Phone numbers**,
  **Voice Studio** (voice cards with real samples played through a short Vapi web call) and a **recording player**
  with waveform (Wavesurfer.js, streamed through an access-checked same-origin proxy).
- **Website:** SEO home, 6 industry solution pages, features, AI receptionist, outbound, integrations,
  security, FAQ; JSON-LD, Open Graph, sitemap, robots and `/llms.txt` for AI search (GEO).

- **SaaS hierarchy & billing engine:** Super Admin → merchants → sub-merchants (resellers set their own prices),
  minute packages with 30-day expiry and auto-renewal, per-minute and manual billing, concurrency-safe call
  reservations, an append-only ledger, multiple Vapi accounts with tests/assignment/fallback, an AI model
  registry, a live real-time voice demo at `/live`, and a platform audit log. See docs/SAAS-PLATFORM.md.

## Quick start
```bash
npm install
npm run setup      # Supabase URLs → .env with fresh secrets, tables, owner workspace + admin
npm run dev        # http://localhost:3000  →  /signup or /login
```
Then deploy (docs/DEPLOY.md) and, in the portal, **Settings → Integrations** → paste Vapi/Twilio keys →
**Connect / update Vapi** (docs/VAPI-SETUP.md).

## Scripts
| Command | |
|---|---|
| `npm run dev` / `npm run build` / `npm start` | develop / build / serve |
| `npm test` | unit tests (tenancy rules, agent prompt & voice settings, failover, knowledge incl. a 100-page PDF, crypto, phone, dialer rules) |
| `TEST_DATABASE_URL=… npm run test:db` | tenant isolation on a real (test) database |
| `npm run typecheck` / `npm run lint` | checks |
| `npm run db:deploy` / `npm run db:rls` / `npm run db:seed` | migrations / RLS lock / owner workspace |

## Layout
```
src/app/(site)/…                  public website (SEO pages, /solutions/<industry>)
src/app/signup, login, …          accounts
src/app/app/…                     the CRM portal (scoped to the signed-in workspace)
src/app/api/hooks/<org>/…         per-workspace webhooks: vapi, dograh, dograh/tools/<name>, twilio
src/lib/tenant.ts                 tenant-scoped database client (isolation)
src/lib/industries.ts             industry agent templates
src/lib/agent-config.ts           agent prompt + voice / transcriber / turn-taking settings
src/lib/vapi-sync.ts              "Connect / update Vapi"
src/lib/calls.ts, dialer.ts       call events, tools, outbound dialer with failover
src/lib/knowledge/                document reading and search
```

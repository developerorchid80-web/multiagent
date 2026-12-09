# SaaS platform: hierarchy, billing engine, voice accounts, AI models, live demo

This adds a three-level reseller hierarchy and a production billing engine on top of the existing
multi-tenant CRM, prepaid wallet and Vapi/Dograh calling. Everything is additive: existing workspaces keep
working as per-minute "merchants".

## 1. Role hierarchy

| Level | Who | What they manage | Where |
|---|---|---|---|
| Super Admin | Owner/Admin of the platform workspace (`usePlatformKeys`, `kind = platform`) | Every merchant and sub-merchant, platform packages, prices, credit limits, voice accounts, AI models, live demo, audit log | `/app/admin/*`, `/app/manage/*` |
| Merchant admin | Owner/Admin of a `kind = merchant` workspace | Only **its own** sub-merchants (`parentId = merchant`) and the packages it sells them | `/app/manage/*` |
| Sub-merchant | Users of a `kind = sub_merchant` workspace | Only its own workspace: agents, contacts, campaigns, calls, its billing page | the normal portal |

Rules live in one pure, unit-tested file (`src/lib/hierarchy-rules.ts`) and are enforced on the server by
`managedOrg()` (`src/lib/hierarchy.ts`), which re-reads both workspaces from the database on every request.
An id the actor may not manage gets the same "Workspace not found" as one that does not exist (no
enumeration). Customer data is still read only through `forOrg()` (tenant-scoped Prisma client).

## 2. Billing engine (`src/lib/billing/engine.ts`, math in `engine-math.ts`)

* **Per-minute**: the workspace's rate → its merchant's default for sub-merchants → platform default.
* **Packages**: e.g. Starter, 1,000 min, ₹3,000, 30 days. Sold by the platform (to merchants) or by a merchant
  (to its sub-merchants). A sale copies the name, minutes and price; editing a package never changes what was
  sold. Minutes are used earliest-expiry first, before the wallet. In `package` billing mode the wallet is
  used only when *overage* is on. Expiry and auto-renewal run on the jobs tick (`/api/jobs/tick`).
* **Manual**: add / deduct / promo / refund / payment-received, each with a reason, the admin's id, and the
  balance before and after. A deduction can never go below `−creditLimit` (0 = strictly prepaid); the check
  and the update are one SQL statement.
* **Reseller legs**: a sub-merchant's call is billed twice in one transaction: the sub-merchant pays its
  price; its merchant pays the platform's price for the same seconds (ledger kind `resale`).
* **Concurrency**:
  - Every call start holds money and package seconds (`Call.reservation`) under a row lock on the paying
    workspaces, taken in ascending id order so it cannot deadlock. Parallel calls can never spend the same
    balance.
  - Settlement claims the call row first, and the ledger has a unique `(organizationId, callId)`. A webhook,
    a sync and a reconcile racing each other bill once.
* **Ledger**: `WalletTransaction` is append-only. A database trigger rejects every UPDATE. Money is integer
  paise. Every row carries `currency` (INR today).
* **Provider cost vs selling price**: `Call.costCents` (USD, from Vapi) is kept separate from
  `Call.billedPaise` (what the customer paid). The admin dashboard shows both.

## 3. Voice accounts (multiple Vapi keys), `/app/admin/voice-accounts`

* Add any number of Vapi accounts. Keys are AES-256-GCM encrypted with `ENCRYPTION_KEY` and only shown as
  `••••1a2b`.
* **Save & test** makes real Vapi API calls (list assistants and phone numbers) and records latency, counts
  and status.
* Assign accounts to merchants or sub-merchants with a priority. Resolution order: own → merchant's →
  default account → Provider Keys page.
* Usage and error counters per account; `Call.providerAccountId` stamps the account each call used.
* **Fallback:** inline-assistant calls (live demo) fall back to the next account automatically on
  credits/key/outage errors. Calls using a *synced* assistant stay on the account that holds that
  assistant: assistants and numbers exist inside one Vapi account. After moving a workspace to another key,
  run **Activate agents** for it.

## 4. AI models, `/app/admin/ai-models`

Providers: OpenAI, Anthropic, Google Gemini, Groq, OpenRouter, DeepSeek. Saving a key immediately calls the
provider's real "list models" endpoint. A model is accepted only if:

1. Vapi supports it for that provider, and
2. when a key is saved, the provider lists it for that key.

You can set temperature, max tokens, prices and a default, and limit each workspace to certain models
(sub-merchants inherit). Registry settings are applied to assistants on **Activate agents**. Usage per model
comes from `Call.llmModel`.

## 5. Live demo studio, `/live` (configured at `/app/admin/live-demo`)

Real-time voice in the browser. The server creates a Vapi web call with an inline assistant (model, voice,
prompt, temperature, language, max length), and the browser joins the room with the Vapi Web SDK (WebRTC).
Nothing secret reaches the browser. It shows:

* an animated orb driven by the agent's real output level and the visitor's microphone
* status, timer, mute, end, and a live transcript

Limits are enforced in the database: per visitor per hour, per day, and the maximum length. It is
same-origin only. It is off until you switch it on.

## 6. API and credential requirements

| Provider | What is needed | Purpose | Where to get it | Where it goes | Status |
|---|---|---|---|---|---|
| Postgres (Supabase) | `DATABASE_URL`, `DIRECT_URL` | All data | Supabase → Connect → ORMs → Prisma | env | **Needed for deploy.** Tested locally on Postgres 18 |
| App secrets | `AUTH_SECRET`, `ENCRYPTION_KEY` (32+ chars each) | Sessions; encryption of every saved key | `npm run setup` generates them | env | **Needed.** Never change `ENCRYPTION_KEY` after keys are saved |
| Vapi | Private API key (+ optional public key), one per account | Calls, assistants, web calls, live demo | dashboard.vapi.ai → Organization → API Keys | Admin → Voice accounts (or `VAPI_API_KEY` env) | **Pending: no key provided.** Integration built; live test blocked |
| Vapi webhook | Public HTTPS `APP_URL` | Call status, transcripts, billing | Your deployed URL | env `APP_URL` | Needed in production (localhost cannot receive webhooks) |
| Telephony | Twilio SID + token, or a Vapi/SIP number | Outbound / inbound phone calls | console.twilio.com | Provider Keys / Phone Numbers | Pending |
| LLM | Optional per provider (OpenAI `sk-…`, Anthropic `sk-ant-…`, Gemini `AIza…`, Groq `gsk_…`, OpenRouter, DeepSeek) | Bring-your-own model billing and key tests. Without a key, Vapi's own model access is used | Each provider's console | Admin → AI models | Optional. Pending |
| Voice (TTS) | None for Vapi voices; optional ElevenLabs / Cartesia / Sarvam keys | Speech | Provider consoles | Provider Keys | Optional |
| Payments | `RAZORPAY_KEY_ID/SECRET/WEBHOOK_SECRET` (and/or Stripe) | Customer self-recharge | dashboard.razorpay.com | env | Optional (manual top-ups work without it) |
| Cron | `CRON_SECRET` | Dialer, unbilled-call charging, **package expiry/renewal** | You choose | env + Vercel Cron | Needed in production |
| Recordings | None (Vapi stores them; streamed through an access-checked proxy) | Call recordings | none | none | Existing |

## 7. Deploy

```bash
npm install
npm run db:deploy     # applies 20261209000000_saas_hierarchy_billing (additive; backfills kind=platform)
npm run db:rls        # RLS on the new tables
npm run build
```

Then, as the Super Admin:

1. Admin → **Voice accounts**: add the Vapi key and press Save & test.
2. Admin → **AI models**: optionally add providers and models.
3. **Packages**: create packages.
4. **Merchants & billing**: create merchants.
5. Admin → **Live demo**: configure and switch on.

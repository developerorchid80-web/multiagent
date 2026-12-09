# SaaS release: what changed, QA prompt, manual work

Status (9 Dec 2026): all changes are **saved in the working tree on `main`, not committed**.
52 files: 25 modified (+689 / −261 lines) and 27 new (~3,900 lines).

Verified before handover:
- **Tests:** 330 passed (53 files), including every real-database test, run on a local Postgres 18.
- **Checks:** `tsc` clean, ESLint clean, `next build` OK.
- **In the browser:** the merchant, package, balance and sub-merchant flows, and the access checks.

---

## A. What was updated

### Database: `prisma/migrations/20261209000000_saas_hierarchy_billing/`

The migration only adds things; existing data keeps working.

**`Organization`, new fields:**
- `kind` (platform / merchant / sub_merchant) and `parentId`
- `billingMode` and `packageOverage`
- `childRatePaisePerMin`, `maxConcurrentCalls`
- `billingNotes`, `suspendedAt`

**`Call`, new fields:** `reservedSeconds`, `reservation`, `providerAccountId`, `llmModel`

**`WalletTransaction`:**
- New fields: `balanceBeforePaise`, `packageSeconds`, `packageAssignmentId`, `currency`
- The uniqueness rule on `callId` became `(organizationId, callId)`.

**New tables:**
- `Package`, `PackageAssignment`
- `ProviderAccount`, `ProviderAccountAssignment`
- `LlmProvider`, `LlmModel`, `LlmModelAssignment`
- `LiveDemoConfig`, `LiveDemoSession`

**Database-level safeguards:**
- CHECK constraints on kind, billing mode, credit limit, package values and package seconds.
- A trigger that blocks any UPDATE to `WalletTransaction`, which makes the ledger immutable.
- The backfill sets `kind = platform` on the owner's workspace.

### New backend (`src/lib`)

| File | What it does |
|---|---|
| `billing/engine-math.ts` | Pure billing math: limits per paying workspace, reservations, package use, settlement, rate resolution |
| `billing/engine.ts` | Database side of billing: row-locked reservations, settlement that charges each call once, package assignment / cancel / expiry / auto-renew, package summary |
| `billing/sellers.ts` | Whose packages a workspace can buy (its merchant's, or the platform's) |
| `hierarchy-rules.ts` | Pure role rules: who manages whom, who sells packages |
| `hierarchy.ts` | Server-side guard (`managedOrg`, `requireMerchantAdmin`, `orgKindOf`) |
| `manage-queries.ts` | Date ranges, usage per workspace, billing detail, platform totals, calls per day |
| `providers/accounts.ts` | Multiple Vapi accounts: encrypted keys, live test, assignment, resolution order, fallback, usage counters |
| `ai/registry.ts`, `ai/registry-parse.ts` | AI provider and model registry, live key test, per-workspace allowed models, model settings, usage |
| `live-demo.ts` | Live demo config, inline assistant, limits, session start/end |

### Changed backend

| File | Change |
|---|---|
| `wallet.ts` | Charging goes through the engine (packages, reseller billing). Deductions can't go below the allowed floor. Ledger rows record the balance before. The balance summary counts package minutes. |
| `billing/entitlement.ts` | Whether a workspace can call is decided by the engine (packages, merchant balance, money held by running calls) |
| `dialer.ts` | Holds money for each call before dialing. Releases the hold if the dial fails. Stamps `llmModel` on the call. |
| `hooks.ts` | Inbound calls hold money atomically |
| `org.ts` | Vapi key comes from the assigned voice account. AI keys from the registry override the Connections page keys. |
| `vapi-sync.ts` | Registry temperature and max tokens are sent to assistants |
| `signup.ts` | Can create merchants and sub-merchants (sub-merchants get no welcome credit) |
| `tenant.ts` | `PackageAssignment` is tenant-scoped |
| `prisma/seed.ts` | The seeded owner workspace gets `kind = platform` |

### New pages and API routes

**Pages:**
- `/app/manage`: merchant list; for a merchant, its sub-merchants, usage and the create form
- `/app/manage/[id]`: settings, balance, packages, ledger and recent calls for one workspace
- `/app/manage/packages`: create, edit and delete packages
- `/app/admin/voice-accounts`
- `/app/admin/ai-models`
- `/app/admin/live-demo`
- `/app/admin/audit`
- `/live`: public real-time voice demo

**API routes:**
- `POST /api/live-demo/start`
- `POST /api/live-demo/end`

### Changed pages

- `/app/admin`: date-range filter, platform totals, calls-per-day chart, system health
- `/app/billing`: a "Minute packages" card with buy-from-wallet, and the new transaction types
- Sidebar (`Nav.tsx`, `layout.tsx`): a Merchant section, and the new Platform links
- `/app/admin` "assign model" action: respects each workspace's allowed models
- `next.config.ts`: voice Content-Security-Policy for `/live`
- `/api/jobs/tick`: runs package expiry and auto-renewal

### Bugs fixed

- `vitest.config.mts`: the `@/` path alias was broken, so 3 test files never ran.
- `/api/demo/call`: the rate limit was never enforced, because the check tested an object instead of `.ok`.
- Concurrent calls could each spend the full balance. They now use reservations.
- Two flaky tests: a timing bound, and leftovers in the global automation queue.

### New tests

| File | What it covers |
|---|---|
| `test/billing-engine-math.test.ts` | Billing math |
| `test/hierarchy.test.ts` | Role rules, including merchant A vs merchant B |
| `test/billing-engine-db.test.ts` | Scenarios 1, 2, 3 and 5, reservations, reseller billing |
| `test/saas-db.test.ts` | Isolation, sub-merchant creation, voice accounts, model registry, live demo limits |

Docs: `docs/SAAS-PLATFORM.md` (architecture and credentials table) and this file.

---

## B. QA context prompt: check every API and page

Copy everything inside the block into a new agent session (Claude Code or similar) opened in this repository.

```text
You are the QA engineer for "MultiVoice", a multi-tenant AI voice-calling SaaS (Next.js 15 App Router, React 19,
Prisma + Postgres, Vapi voice platform, Dograh backup, Twilio numbers). Your job: verify every page and API works,
is protected correctly and shows real data. Do not change product code unless I approve; report findings.

## Read first
- README.md, docs/SAAS-PLATFORM.md, docs/RELEASE-CHECKLIST.md, docs/API.md, docs/SECURITY.md
- src/lib/hierarchy-rules.ts (who manages whom), src/lib/billing/engine.ts (billing), src/lib/tenant.ts (isolation)

## Roles (hierarchy)
- Super Admin = Owner/Admin (role SUPER_ADMIN) of the platform workspace (Organization.usePlatformKeys = true, kind = platform)
- Merchant admin = SUPER_ADMIN of a kind = merchant workspace; manages ONLY sub-merchants whose parentId = its workspace
- Sub-merchant = users of a kind = sub_merchant workspace; sees only its own workspace
- Inside any workspace: SUPER_ADMIN (owner), MANAGER, AGENT, VIEWER

## Environment
- Use a TEST database only (never production). Set DATABASE_URL, DIRECT_URL, TEST_DATABASE_URL to it,
  plus AUTH_SECRET and ENCRYPTION_KEY (32+ chars). Run: npx prisma migrate deploy; npx tsx prisma/seed.ts
  with SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD (12+ chars) to create the Super Admin.
- Automated checks first: npx vitest run --no-file-parallelism ; npx tsc --noEmit ; npx eslint src test ; npx next build
  Expected: 330+ tests pass, no type or lint errors, build OK. Report the exact counts.
- Start the app (npm run dev) and test in a browser.

## Test accounts to create through the UI (record them in a local scratch file, not in the repo)
1. Sign in as the Super Admin → /app/manage → create Merchant A and Merchant B (₹4/min, opening balance ₹1,000).
2. /app/manage/packages → create "Starter": 1,000 minutes, ₹3,000, 30 days.
3. Sign in as Merchant A → /app/manage → create Sub-merchant A1 (₹5/min, ₹500). Same for Merchant B → B1.

## Pages to check (for each: loads without error, correct role access, real numbers, empty/loading/error states, mobile width 375px)
Public: / , /features, /pricing, /faq, /security, /integrations, /solutions, /solutions/[slug], /inbound-call-answering,
  /outbound-calling, /demo, /live, /login, /signup, /forgot-password, /reset-password, /llms.txt, /robots.txt, /sitemap.xml
Workspace (any member): /app, /app/analytics, /app/crm, /app/contacts, /app/contacts/[id], /app/leads, /app/follow-ups,
  /app/appointments, /app/consultations, /app/live, /app/calls, /app/calls/[id], /app/test-call, /app/agents,
  /app/agents/[id], /app/knowledge, /app/numbers, /app/intelligence, /app/intelligence/conversations,
  /app/intelligence/conversations/[callId], /app/intelligence/exports, /app/support, /app/account, /app/welcome
Managers/owners: /app/campaigns, /app/voice-studio, /app/intelligence/questionnaires(/[id]), /app/intelligence/integrations,
  /app/automations, /app/settings, /app/users, /app/billing, /app/developers
Merchant admin + Super Admin: /app/manage, /app/manage/[id], /app/manage/packages
Super Admin only: /app/admin, /app/admin/workspaces, /app/admin/workspaces/[id], /app/admin/pricing, /app/admin/health,
  /app/admin/support, /app/admin/demo-bots, /app/admin/voice-accounts, /app/admin/ai-models, /app/admin/live-demo,
  /app/admin/audit, /app/connections
Downloads: /app/billing/transactions.csv, /app/consultations/export.xlsx

## API routes to check (status codes, auth, validation, no secrets in responses)
- REST API (Bearer mv_… token from /app/developers; read vs write scopes; 401 without token, 403 read-only token on writes,
  429 after rate limit, 402 when the workspace may not use it): GET /api/v1/openapi.json, /api/v1/calls, /api/v1/contacts,
  POST /api/v1/contacts, /api/v1/contacts/[id]/callback, /api/v1/conversations(/[id], /answers, /verify), /api/v1/answers/[id],
  /api/v1/questionnaires(/[id]), /api/v1/exports(/[id], /download), /api/v1/integrations(/logs, /google/connect, /n8n/configure),
  /api/v1/conversation-intelligence/overview and /analytics. A token of workspace X must never return workspace Y's data.
- Webhooks (must reject a wrong or missing secret with 401 and never write data): /api/hooks/[org]/vapi, /api/hooks/[org]/dograh,
  /api/hooks/[org]/dograh/tools/[name], /api/hooks/[org]/twilio, /api/vapi/webhook, /api/dograh/webhook, /api/dograh/tools/[name],
  /api/twilio/voice, /api/voice/sarvam/[org], /api/billing/razorpay/webhook, /api/billing/stripe/webhook (bad signature → rejected,
  same event twice → credited once).
- Cron (Authorization: Bearer CRON_SECRET, else 401): /api/dialer/tick, /api/jobs/tick (response includes "packages": expired/renewed).
- Public: /api/health, /api/demo/chat, /api/demo/ask, /api/demo/call (4 per IP per hour), /api/live-demo/start (503 when off or
  no voice account; 429 over limits; 403 from another origin), /api/live-demo/end (only a UUID accepted).
- OAuth: /api/auth/google(+/callback), /api/integrations/google/oauth/start(+/callback): state checked, redirects stay on-site.
- /api/recordings/[id]: only the call's own workspace can stream it.

## Must-pass scenarios
1. Package: assign Starter to Merchant A paid from wallet with ₹1,000 → refused "Not enough balance". Add ₹2,000 → assign →
   balance ₹0, package 1,000 min, expiry 30 days later, ledger shows ₹3,000 → ₹0.
2. Per-minute: ₹5/min, a 10-minute billed call costs ₹50 exactly; ledger row has balance before/after, rate and billed seconds.
3. Manual: Super Admin adds ₹1,000 with a reason → balance, ledger row (createdById, reason) and /app/admin/audit entry appear.
   Deducting more than the balance (credit limit 0) is refused and changes nothing.
4. Isolation: as Merchant A open /app/manage/<B1 id>, /app/manage/<Merchant B id>, /app/manage/<platform id> → "Page not found".
   Merchant A cannot open /app/admin/*. Sub-merchant A1 cannot open /app/manage. A token/API call of A1 never shows B1 data.
5. Concurrency: covered by test/billing-engine-db.test.ts (20 calls settled twice in parallel → billed once each, exact balance;
   parallel reservations never exceed the balance). Re-run and confirm.
6. Reseller: a call of A1 bills A1 at its price and Merchant A at Merchant A's price (ledger kind "resale"). If Merchant A's balance is empty,
   A1 sees "Calling is paused for your account" and the merchant's balance is never shown to A1.
7. Expiry: set a package's expiresAt in the past (test DB), call /api/jobs/tick with the cron secret → status "expired"; package-only
   workspace can no longer call.
8. Keys: on /app/admin/voice-accounts and /app/admin/ai-models, a saved key is never shown again (only ••••last4), not in HTML,
   not in network responses, not in the audit log.

## Live provider tests (only if keys are configured; otherwise mark BLOCKED, never fake a pass)
- Vapi: Admin → Voice accounts → Save & test → status "Connected" with assistant/number counts. Activate agents on a workspace.
- Browser test call (/app/test-call) and /live demo (switch on in /app/admin/live-demo): audio both ways, transcript, timer, end,
  session counted, wallet charged after the call (test calls are billed if "bill test calls" is on).
- Outbound call to a consenting test number: status updates, recording, transcript, outcome, cost, billing row.
- AI provider key test on /app/admin/ai-models.

## Report format
A table per area: Page/API | Role | Expected | Actual | PASS / FAIL / BLOCKED (reason) | Evidence (status code, screenshot, test name).
Then: list of FAILs ordered by severity (security > money > data > UI), each with steps to reproduce and the file/line you suspect.
Never claim a pass you did not observe.
```

---

## C. Manual work needed (only you can do these)

### 1. Credentials and accounts (blocking for live use)

| # | Task | Where | Required? |
|---|---|---|---|
| 1 | Create a Supabase project; copy the pooled `DATABASE_URL` (6543, `pgbouncer=true`) and the direct `DIRECT_URL` (5432) | supabase.com → Connect → ORMs → Prisma | **Yes** |
| 2 | Generate `AUTH_SECRET` and `ENCRYPTION_KEY` (32+ random characters each; `npm run setup` can do it). **Back up `ENCRYPTION_KEY`**: losing or changing it makes every saved key unreadable. | `.env` / Vercel env | **Yes** |
| 3 | Set `APP_URL` to your public **https** address (Vapi webhooks cannot reach localhost) | Vercel env | **Yes** |
| 4 | Set `CRON_SECRET` | Vercel env | **Yes** |
| 5 | Get a Vapi **private API key** (and the public key), for each Vapi account you want to test | dashboard.vapi.ai → Organization → API Keys | **Yes**, for calls |
| 6 | Get phone numbers: Twilio SID + auth token (or a Vapi / SIP number) | console.twilio.com | Yes, for phone calls |
| 7 | AI provider keys (OpenAI / Anthropic / Gemini / Groq / OpenRouter / DeepSeek), only if you want calls billed to your own AI accounts and key tests | Each provider's console | Optional |
| 8 | Razorpay keys + webhook secret (and/or Stripe), for customer self-recharge | dashboard.razorpay.com | Optional |
| 9 | `RESEND_API_KEY` + `EMAIL_FROM`, for password-reset and low-balance e-mails | resend.com | Optional |
| 10 | Google OAuth client, for Google sign-in / Sheets | console.cloud.google.com | Optional |

### 2. Deploy

1. **Commit and push.** Review the diff first; nothing has been committed. A new branch plus a pull request is recommended.
2. **Back up the production database** before migrating.
3. **Migrate:** `npm run db:deploy`, then `npm run db:rls` (or deploy on Vercel, where `vercel-build` runs both).
4. **Seed if the database is new:** `npm run db:seed` with `SEED_ADMIN_EMAIL` and `SEED_ADMIN_PASSWORD`.
5. **Set up crons.** In `vercel.json`, `/api/dialer/tick` and `/api/jobs/tick` run **once a day**, the maximum on the Vercel Hobby plan.
   - Expired packages are already refused at call time.
   - Auto-renewal and unbilled-call charging, though, wait for the daily tick.
   - Use Vercel Pro or an external scheduler (e.g. cron-job.org) every 5–15 minutes with `Authorization: Bearer CRON_SECRET`.

### 3. First setup inside the app (as Super Admin)

1. **Admin → Voice accounts:** add the Vapi key and press **Save & test**. Mark one account as **Default**.
2. **Admin → AI models** (optional): add providers and keys, then add the models you allow, and limit them per merchant if needed.
3. **Admin → Pricing & Wallet:** set the default per-minute price, the billing step, the low-balance alert and the welcome credit.
4. **Packages:** create your packages (e.g. Starter: 1,000 min, ₹3,000, 30 days).
5. **Merchants & billing:** create merchants, set each one's price, credit limit, billing model and default price for its sub-merchants.
6. **Workspaces → [merchant] → Activate agents:** creates their assistants in the right Vapi account. Repeat after every key change.
7. **Phone Numbers:** connect numbers and assign them to agents.
8. **Admin → Live demo:** set the prompt, model, voice and limits, switch it on, then open `/live` and talk to it.

### 4. Live tests I could not run (no keys)

- Vapi key test, browser test call, live demo with a real microphone, and an outbound call to your own consenting number.
- Check after each call: status, recording, transcript, billing, and Vapi webhooks arriving at `APP_URL`.
- Run the QA prompt (section B) on the deployed preview.

### 5. Decisions and known gaps to finish

- **Per-account concurrency limit:** `ProviderAccount.maxConcurrent` is stored but not yet enforced in the dialer. Only the per-workspace limit and the dialer's own limit are enforced.
- **Switching a workspace to another Vapi key:** requires **Activate agents**. Automatic fallback across keys only applies to inline assistants (the live demo).
- **Invoices:** the ledger and CSV exist, but there is no PDF / GST invoice generation yet. Decide whether you need GST invoices.
- **Merchant self-recharge:** a merchant's own recharge uses Razorpay (when configured). Sub-merchant top-ups are manual by their merchant; decide whether sub-merchants should pay merchants online.
- **Currency:** INR only. A `currency` column is stored per ledger row, ready for more currencies later.
- **Live demo:** conversations are not recorded, by design. Change this if you want recordings.

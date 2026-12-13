# Initial Security Audit Report

## Architecture summary

- Framework: Next.js 15.5.29 on Node.js 20+, React 19.
- Backend: Next.js server actions and route handlers.
- Database: PostgreSQL through Supabase, accessed by Prisma 6.19.3.
- Authentication: bcrypt password hashes, signed HTTP-only session cookies, Google OIDC, optional TOTP recovery, and workspace API tokens.
- Authorization: server-side roles plus organization-scoped Prisma clients.
- Deployment: Vercel, with provider webhooks and scheduled jobs.

## Status table

| Security Area | Current Status | Vulnerability | Risk Level | Recommended Fix |
|---|---|---|---|---|
| Server-Side Validation | PARTIAL | REST payload schemas exist, but numerous server actions rely on manual trimming and limits. | Medium | Centralize strict Zod schemas for server actions. |
| Rate Limiting | PASS | Login, signup and password reset use instance limits plus database-backed audit counts across instances. | Low | Preserve monitoring and alert thresholds. |
| Account Lockout | PASS | 5 failures per account and 20 per IP in 15 minutes, plus bcrypt timing protection and a temporary delay. | Low | Preserve and monitor audit events. |
| Password Hashing | PASS | bcrypt cost 12 and 12-character minimum; passwords are not stored plaintext. | Low | Continue with 12+ byte-aware validation. |
| Generic Authentication Errors | PASS | Login and reset responses are generic; dummy bcrypt work prevents account-existence timing differences. | Low | Keep login timing and status consistent. |
| Authentication Provider | PASS | Existing Google OIDC implementation validates issuer, audience, nonce, expiry and signature. | Low | Retain; do not migrate without a business requirement. |
| JWT Security | PASS | Session JWT uses HS256, issuer, audience and expiry, with algorithm allowlisting. | Low | Preserve a dedicated session audience. |
| HTTPS Enforcement | PASS | HSTS and Secure cookies are configured, and production middleware redirects HTTP via 308. | Low | Verify proxy `x-forwarded-proto` is trusted and set. |
| SQL Injection Prevention | PASS | Prisma and parameterized tagged SQL are used; no unsafe raw SQL calls found. | Low | Continue parameterization. |
| Authorization & RBAC | PASS | Protected pages and APIs re-check users and roles; tenant Prisma clients add organization filters. | Low | Add route-level IDOR tests for critical resources. |
| CORS Configuration | PASS | There is no permissive CORS policy; browser API writes require same-origin checks. | Low | Preserve; ensure reverse-proxy headers are trusted. |
| Secure Cookie Configuration | PASS | Session and OAuth cookies are HTTP-only; production is Secure and OAuth/session SameSite is appropriate. | Low | None. |
| CSRF Protection | PASS | API mutations require same-origin/Origin and Next server actions use framework protection. | Low | Maintain Origin and Referer checks. |
| Secrets Management | PASS | `.env` is ignored and provider keys are AES-256-GCM encrypted at rest. | Medium | Rotate any credential actually exposed outside this environment. |
| Security Logging & Monitoring | PARTIAL | Authentication and authorization actions are audited, but no dedicated alerting pipeline is present. | Medium | Export audit logs to an external SIEM or monitoring service. |
| Dependency Security | FAIL | `npm audit --omit=dev` reports 11 vulnerabilities. | High | Upgrade compatible packages; investigate major-version fixes without breaking Prisma/ExcelJS behavior. |
| Input Sanitization & XSS | PASS | React output escaping, HTML sanitization for uploaded HTML, and CSP headers are in place. | Low | Keep CSP and upload restrictions. |
| Database Security | PARTIAL | Tenant scoping and encrypted credentials are strong; database network privileges and backups require deployment verification. | Medium | Apply least privilege and verify backups externally. |

## Baseline evidence

- Vitest: 41 test files passed, 13 skipped; 308 tests passed, 30 skipped.
- TypeScript: `tsc --noEmit` passed.
- ESLint: 0 errors and 4 unrelated warnings in `.github/modernize/.runtime/agent-hooks/guardModernizeDelegation.mjs`.
- Production build: compiled successfully, then showed Edge-runtime warnings from `jose` compression APIs and an `unpdf` critical-dependency warning.
- Raw SQL: all found queries use Prisma tagged templates or parameterized values.
- Secrets: `.env` is ignored; no real secret value is included in this report.

## Confirmed high-priority work

1. Make password-reset abuse limits database-backed so they survive server instances.
2. Add an explicit session JWT audience claim.
3. Explicitly redirect HTTP requests in production.
4. Update or document dependency vulnerabilities after compatible upgrades are validated.

## Security implementation summary

- Session JWTs now require issuer `multivoice`, audience `multivoice-session`, HS256, and a valid expiry.
- Production middleware performs a 308 HTTP-to-HTTPS redirect when `x-forwarded-proto` is `http`.
- Password-reset requests retain IP and account throttles in memory and also count audit events in PostgreSQL for cross-instance enforcement.
- Logout now increments `sessionVersion` so the previous session is rejected server-side.

## Modified files

- `src/lib/auth/session.ts`
- `src/middleware.ts`
- `src/app/actions.ts`
- `test/security-audit.test.ts`
- `SECURITY_AUDIT.md`

## Test results

### Before implementation

- Vitest: 308 passed, 30 skipped.
- Typecheck: passed.
- ESLint: 0 errors, 4 unrelated warnings.
- Production build: passed with build warnings.

### After implementation

- Vitest: 328 passed, 30 skipped.
- Typecheck: passed.
- ESLint: 0 errors, 4 unrelated warnings.
- Production build: passed; existing framework dependency warnings remain for `jose` Edge APIs and `unpdf`.

## Remaining risks and deployment checklist

- Dependency audit remains unresolved until compatible package upgrades are tested; `npm audit --omit=dev` reported 11 findings.
- Verify database least privilege, public network restrictions and encrypted backup restoration outside the application.
- Export audit and rate-limit events to a monitored SIEM or alerting service.
- Deploy behind a proxy that sets `x-forwarded-proto`; do not accept a client-controlled proxy header in a directly exposed deployment.
- Rotate any credentials that may have been exposed outside this environment.

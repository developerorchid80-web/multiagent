import "server-only";
import { callAllowance, reserveCallFunds } from "./wallet";
import { NextResponse, type NextRequest } from "next/server";
import { ensureCall, fromVapi, onEndOfCall, onLiveTranscript, onStatusUpdate, runTool, type CallRef } from "./calls";
import { clean, parseTranscript, readDograhPayload, readReport } from "./call-logic";
import { prisma } from "./db";
import { defaultAgent, resolveAgent } from "./agents";
import { loadOrg, orgKeys, type Org } from "./org";
import { dograhExternalId } from "./providers/dograh";
import { activeProviders, recordSuccess } from "./providers/state";
import { badSecret, blocked, requestIp } from "./rate-limit";
import { getSettings } from "./settings";
import { redirectTo, sayAndHangUp, twilioValid } from "./twilio";
import { webhookAuthorized, type VapiCall } from "./vapi";
import { logOps } from "./ops";

/**
 * Provider webhooks for one organization. URLs: /api/hooks/<org public key>/{vapi,dograh,dograh/tools/<name>,twilio}.
 * Each request must carry that organization's webhook secret (or, for Twilio, a valid signature made with
 * that organization's Twilio auth token), and everything it touches is scoped to that organization.
 */

const json = (body: unknown, status = 200) => NextResponse.json(body, { status });
const xml = (body: string) => new NextResponse(body, { headers: { "Content-Type": "text/xml; charset=utf-8", "Cache-Control": "no-store" } });

/** The organization's webhook secret, plus the platform secret for the owner's organization (old URLs). */
async function secretsFor(org: Org, platformEnv?: string) {
  const s = await getSettings(org.id);
  const own = (await orgKeys(org, s)).webhookSecret;
  const platform = org.usePlatformKeys && platformEnv ? process.env[platformEnv]?.trim() : null;
  return [own, platform].filter((x): x is string => Boolean(x));
}

async function authorize(req: NextRequest, org: Org | null, platformEnv?: string) {
  const ip = requestIp(req.headers);
  if (blocked(ip)) return json({ error: "Too many requests" }, 429);
  if (!org) {
    badSecret(ip);
    return json({ error: "Unknown account" }, 404);
  }
  const ok = (await secretsFor(org, platformEnv)).some((s) => webhookAuthorized(req.headers, s));
  if (!ok) {
    badSecret(ip);
    return json({ error: "Unauthorized" }, 401);
  }
  return null;
}

async function readJson(req: NextRequest, max: number): Promise<Record<string, unknown> | NextResponse> {
  const length = Number(req.headers.get("content-length") ?? 0);
  if (length > max) return json({ error: "Too large" }, 413);
  const raw = await req.text();
  if (raw.length > max) return json({ error: "Too large" }, 413);
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    return json({ error: "Bad JSON" }, 400);
  }
}

const FALLBACK = JSON.stringify({ error: "The system could not do that right now. Offer a callback from the team instead." });
type ToolCall = { id?: string; type?: string; function?: { name?: string; arguments?: unknown }; name?: string; arguments?: unknown };

// ---------------------------------------------------------------- Vapi

export async function vapiHook(req: NextRequest, org: Org | null) {
  const denied = await authorize(req, org, "VAPI_WEBHOOK_SECRET");
  if (denied || !org) return denied!;
  const body = await readJson(req, 1_000_000);
  if (body instanceof NextResponse) return body;
  const message = body.message as (Record<string, unknown> & { type?: string; call?: VapiCall }) | undefined;
  if (!message?.type) return json({ ok: true });
  const call = fromVapi((message.call ?? {}) as VapiCall);
  try {
    switch (message.type) {
      case "assistant-request": {
        // The number that was called decides which agent answers.
        const row = await ensureCall(org, call);
        const agent = row?.agentId ? await resolveAgent(org, { agentId: row.agentId }) : await resolveAgent(org, { phoneNumberId: call?.phoneNumberId, businessNumber: call?.businessNumber });
        const assistantId = agent.vapiAssistantId ?? (await defaultAgent(org)).vapiAssistantId;
        if (!assistantId) return json({ error: "No assistant configured. Please call again later." });
        // Prepaid wallet: an empty wallet takes no calls; otherwise the call is capped at what it pays for.
        // Atomic hold on the row (parallel inbound calls cannot spend the same balance); fall back to the
        // read-only check when the call row could not be written.
        const allowance = row ? await reserveCallFunds(org.id, row.id, 900) : await callAllowance(org.id, 900);
        if (!allowance.ok) return json({ error: "Sorry, this line is not available right now. Please try again later." });
        return json({ assistantId, assistantOverrides: { maxDurationSeconds: allowance.maxSeconds, metadata: { orgId: org.id } } });
      }
      case "status-update":
        if (message.status === "in-progress") await recordSuccess(org, "vapi");
        await onStatusUpdate(org, call, String(message.status ?? ""));
        return json({ ok: true });
      case "end-of-call-report":
        await onEndOfCall(org, call, readReport(message));
        return json({ ok: true });
      case "transcript":
        // Live tracking: only final lines are stored (partials change every few hundred ms).
        if (message.transcriptType === "final" && typeof message.transcript === "string") {
          await onLiveTranscript(org, call, String(message.role ?? ""), message.transcript);
        }
        return json({ ok: true });
      case "tool-calls": {
        const list = ((message.toolCallList ?? message.toolCalls ?? []) as ToolCall[]).slice(0, 10);
        const results = [];
        for (const t of list) {
          const name = t.function?.name ?? t.name ?? "";
          let result: string;
          try {
            result = await runTool(org, call, name, t.function?.arguments ?? t.arguments);
          } catch (e) {
            console.error("[vapi tool]", org.id, name, e instanceof Error ? e.message : e);
            void logOps("tool", `${name}: ${e instanceof Error ? e.message : e}`, { orgId: org.id });
            result = FALLBACK;
          }
          results.push({ name, toolCallId: t.id ?? "", result });
        }
        return json({ results });
      }
      default:
        return json({ ok: true });
    }
  } catch (e) {
    console.error("[vapi webhook]", org.id, message.type, e instanceof Error ? e.message : e);
    await logOps("webhook", `${message.type}: ${e instanceof Error ? e.message : e}`, { orgId: org.id });
    return json({ error: "Server error" }, 500);
  }
}

// ---------------------------------------------------------------- Dograh

/** Fetch the transcript only from Dograh's own hosts (no requests to arbitrary URLs). */
async function fetchTranscript(url: string, base: string, apiKey: string | null) {
  try {
    const u = new URL(url);
    const allowed = new Set(["app.dograh.com", "api.dograh.com", new URL(base).host]);
    if (u.protocol !== "https:" || !allowed.has(u.host) || !apiKey) return [];
    const res = await fetch(u, { headers: { "X-API-Key": apiKey }, signal: AbortSignal.timeout(6000), cache: "no-store", redirect: "error" });
    if (!res.ok) return [];
    return parseTranscript((await res.text()).slice(0, 400_000));
  } catch {
    return [];
  }
}

export async function dograhHook(req: NextRequest, org: Org | null) {
  const denied = await authorize(req, org, "DOGRAH_WEBHOOK_SECRET");
  if (denied || !org) return denied!;
  const body = await readJson(req, 1_000_000);
  if (body instanceof NextResponse) return body;
  const ev = readDograhPayload(body);
  if (!ev.runId) return json({ error: "run_id missing" }, 422);
  try {
    const ref: CallRef = { provider: "dograh", externalId: dograhExternalId(org.id, ev.runId), direction: ev.direction ?? "INBOUND", customerNumber: ev.phone, startedAt: ev.report.startedAt, dograhAgentUuid: ev.agentUuid };
    if (String(body.event ?? "call_ended") === "call_started") {
      await recordSuccess(org, "dograh");
      const row = await ensureCall(org, ref);
      await onStatusUpdate(org, ref, "in-progress");
      if (!row?.reservation) {
        const allowance = row ? await reserveCallFunds(org.id, row.id, 900) : await callAllowance(org.id, 900);
        if (!allowance.ok) return json({ ok: false, error: allowance.message, maxDurationSeconds: 0 });
        return json({ ok: true, maxDurationSeconds: allowance.maxSeconds });
      }
      return json({ ok: true });
    }
    if (!ev.report.messages.length && ev.transcriptUrl) {
      const s = await getSettings(org.id);
      ev.report.messages = await fetchTranscript(ev.transcriptUrl, s.dograhBaseUrl, (await orgKeys(org, s)).dograhApiKey);
    }
    if (ev.report.messages.some((m) => m.role === "user")) ev.report.customerSpoke = true;
    await recordSuccess(org, "dograh");
    await onEndOfCall(org, ref, ev.report);
    return json({ ok: true });
  } catch (e) {
    console.error("[dograh webhook]", org.id, e instanceof Error ? e.message : e);
    await logOps("webhook", e, { orgId: org.id });
    return json({ error: "Server error" }, 500);
  }
}

export async function dograhToolHook(req: NextRequest, org: Org | null, name: string) {
  const denied = await authorize(req, org, "DOGRAH_WEBHOOK_SECRET");
  if (denied || !org) return denied!;
  const body = await readJson(req, 100_000);
  if (body instanceof NextResponse) return body;
  const runId = clean(body.workflow_run_id ?? body.run_id, 60);
  const { workflow_run_id: _a, run_id: _b, phone, direction, ...args } = body;
  void _a;
  void _b;
  const dir = String(clean(direction) ?? "").toLowerCase();
  const ref: CallRef | null =
    runId && /^[\w-]{1,60}$/.test(runId)
      ? { provider: "dograh", externalId: dograhExternalId(org.id, runId), direction: dir.startsWith("out") ? "OUTBOUND" : "INBOUND", customerNumber: clean(phone, 30) }
      : null;
  try {
    return json(JSON.parse(await runTool(org, ref, name.slice(0, 40), args)));
  } catch (e) {
    console.error("[dograh tool]", org.id, name, e instanceof Error ? e.message : e);
    void logOps("tool", `${name}: ${e instanceof Error ? e.message : e}`, { orgId: org.id });
    return json(JSON.parse(FALLBACK));
  }
}

// ---------------------------------------------------------------- Twilio inbound router

export async function twilioHook(req: NextRequest, org: Org | null, signedUrl: string) {
  const ip = requestIp(req.headers);
  if (blocked(ip)) return new NextResponse("Too many requests", { status: 429 });
  const raw = await req.text();
  if (raw.length > 20_000) return new NextResponse("Too large", { status: 413 });
  if (!org) return new NextResponse("Not found", { status: 404 });
  const params = Object.fromEntries(new URLSearchParams(raw));
  const s = await getSettings(org.id);
  if (!twilioValid((await orgKeys(org, s)).twilioAuthToken ?? undefined, req.headers.get("x-twilio-signature"), signedUrl, params)) {
    badSecret(ip);
    return new NextResponse("Forbidden", { status: 403 });
  }
  // The agent that owns the called number decides which providers are ready.
  const agent = await resolveAgent(org, { businessNumber: String(params.To ?? "").slice(0, 20) || null });
  for (const p of await activeProviders(org, new Date(), agent)) {
    const target = p === "vapi" ? s.vapiInboundUrl : s.dograhInboundUrl;
    if (target && /^https:\/\//.test(target)) {
      await org.db.auditLog.create({ data: { action: "inbound.route", entity: "Provider", entityId: p, detail: { to: String(params.To ?? "").slice(-4), callSid: String(params.CallSid ?? "").slice(0, 40) } } as never });
      return xml(redirectTo(target));
    }
  }
  return xml(sayAndHangUp(`Sorry, ${s.businessName} cannot take your call right now. Please try again later.`));
}

/** Old single-account URLs (/api/vapi/webhook …) belong to the platform owner's organization. */
export async function platformOrg(): Promise<Org | null> {
  const o = await prisma.organization.findFirst({ where: { usePlatformKeys: true, active: true }, orderBy: { id: "asc" }, select: { id: true } });
  return o ? loadOrg(o.id) : null;
}

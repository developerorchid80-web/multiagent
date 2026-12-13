import "server-only";
import { timingSafeEqual } from "node:crypto";
import { ProviderError, classifyFailure } from "./providers/failover";

/**
 * Vapi runs the conversation (speech-to-text, the AI model, the voice) and the phone line (a Twilio number
 * imported into Vapi). Each organization uses its own Vapi key (encrypted in Settings); calls are placed
 * through Vapi's API and every call event arrives on /api/hooks/<org public key>/vapi.
 */

/** VAPI_API_BASE: only for tests against a mock server. */
const BASE = process.env.VAPI_API_BASE?.trim() || "https://api.vapi.ai";


export type VapiCustomer = { number?: string; name?: string };
export type VapiCall = {
  id?: string;
  type?: string; // inboundPhoneCall | outboundPhoneCall | webCall
  status?: string;
  phoneNumberId?: string;
  assistantId?: string;
  customer?: VapiCustomer;
  phoneNumber?: { number?: string };
  startedAt?: string;
  endedAt?: string;
  cost?: number;
};

/** Vapi failures carry a kind (credits, auth, rate, down, request) so the next provider can take over. */
export class VapiError extends ProviderError {
  constructor(message: string, status: number) {
    super(message, "vapi", classifyFailure(status, message), status);
  }
}

/** Place an outbound call. Returns the Vapi call id. */
export async function createVapiCall(input: {
  apiKey: string | null;
  assistantId: string;
  phoneNumberId: string;
  customer: { number: string; name?: string };
  variableValues?: Record<string, string>;
  name?: string;
  /** Longest the call may run (the wallet pays for this much). */
  maxDurationSeconds?: number;
  metadata?: Record<string, unknown>;
}): Promise<{ id: string; status?: string }> {
  const key = input.apiKey?.trim();
  if (!key) throw new VapiError("The voice service is not set up yet", 401);
  let res: Response;
  try {
    res = await fetch(`${BASE}/call`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        assistantId: input.assistantId,
        phoneNumberId: input.phoneNumberId,
        customer: { number: input.customer.number, ...(input.customer.name ? { name: input.customer.name.slice(0, 40) } : {}) },
        ...(input.variableValues || input.maxDurationSeconds || input.metadata
          ? { assistantOverrides: { ...(input.variableValues ? { variableValues: input.variableValues } : {}), ...(input.maxDurationSeconds ? { maxDurationSeconds: input.maxDurationSeconds } : {}), ...(input.metadata ? { metadata: input.metadata } : {}) } }
          : {}),
        ...(input.name ? { name: input.name.slice(0, 40) } : {}),
      }),
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
    });
  } catch (e) {
    throw new VapiError(`Vapi unreachable: ${e instanceof Error ? e.message : "network error"}`, 0);
  }
  const text = await res.text();
  let j: { id?: string; status?: string; message?: string | string[] } = {};
  try {
    j = JSON.parse(text);
  } catch {
    /* non-JSON error page */
  }
  if (!res.ok || !j.id) {
    const msg = Array.isArray(j.message) ? j.message.join("; ") : j.message ?? text.slice(0, 200);
    throw new VapiError(`Vapi ${res.status}: ${msg}`, res.ok ? 400 : res.status);
  }
  return { id: j.id, status: j.status };
}

export const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
};

/**
 * Webhook authentication: the provider must send this organization's secret as `Authorization: Bearer …`
 * (or `x-vapi-secret` / `x-api-key`). Compared in constant time. No secret configured → refused.
 */
export function webhookAuthorized(headers: Headers, secret: string | null | undefined): boolean {
  const want = secret?.trim();
  if (!want || want.length < 24) return false;
  const auth = headers.get("authorization") ?? "";
  const bearer = /^bearer\s+/i.test(auth) ? auth.replace(/^bearer\s+/i, "").trim() : "";
  return same(bearer, want) || same(headers.get("x-vapi-secret") ?? "", want) || same(headers.get("x-api-key") ?? "", want);
}

/** Vapi REST call with an organization's key (assistants, tools, phone numbers). */
export async function vapiApi<T = unknown>(apiKey: string, method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, {
      method,
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
      cache: "no-store",
    });
  } catch (e) {
    throw new VapiError(`Vapi unreachable: ${e instanceof Error ? e.message : "network error"}`, 0);
  }
  const text = await res.text();
  let j: unknown = {};
  try {
    j = text ? JSON.parse(text) : {};
  } catch {
    j = { message: text.slice(0, 300) };
  }
  if (!res.ok) {
    const m = (j as { message?: string | string[] }).message;
    throw new VapiError(`Vapi ${method} ${path} → ${res.status}: ${Array.isArray(m) ? m.join("; ") : m ?? text.slice(0, 200)}`, res.status);
  }
  return j as T;
}

/**
 * Vapi's `GET /call/{id}` returns unsigned `r2.cloudflarestorage.com/hipaa-recordings/...` URLs for
 * private storage buckets. Calling `/call/{id}/mono-recording` (or `/stereo-recording`) with the
 * Private API Key returns a 302 redirect to a short-lived pre-signed download URL.
 */
export async function vapiSignedRecordingUrl(apiKey: string, externalId: string): Promise<string | null> {
  for (const kind of ["mono-recording", "stereo-recording"] as const) {
    try {
      const res = await fetch(`${BASE}/call/${encodeURIComponent(externalId)}/${kind}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(10_000),
        redirect: "manual",
        cache: "no-store",
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (loc && /^https:\/\//.test(loc)) return loc;
      }
    } catch {
      // Try the next recording variant.
    }
  }
  return null;
}

import { createHmac } from "node:crypto";
import { NextRequest } from "next/server";
import { SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api/auth", () => ({
  apiAuth: vi.fn().mockResolvedValue({
    orgId: 1,
    db: {},
    userId: 1,
    role: "SUPER_ADMIN",
    via: "session",
  }),
}));

vi.mock("@/lib/demo-voice", () => ({
  startDemoCall: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/lib/live-demo", () => ({
  endLiveDemo: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/ops", () => ({
  logOps: vi.fn().mockResolvedValue(undefined),
}));

import { GET as getConversation } from "@/app/api/v1/conversations/[id]/route";
import { GET as getConversationAnswers } from "@/app/api/v1/conversations/[id]/answers/route";
import { POST as verifyConversation } from "@/app/api/v1/conversations/[id]/verify/route";
import { POST as postDemoCall } from "@/app/api/demo/call/route";
import { POST as postLiveDemoEnd } from "@/app/api/live-demo/end/route";
import {
  MAX_PASSWORD_BYTES,
  MIN_PASSWORD_LENGTH,
  hashPassword,
  passwordProblem,
  verifyPassword,
} from "@/lib/auth/password";
import { signSession, verifySession } from "@/lib/auth/session";
import { assertPublicHttpsUrl, checkUrlFormat, isPrivateAddress, UnsafeUrlError } from "@/lib/automation/safe-url";
import { verifyRazorpayPayment, verifyRazorpayWebhook, verifyStripeSignature } from "@/lib/billing/signatures";
import { TENANT_MODELS, forOrg, scopeArgs } from "@/lib/tenant";
import { webhookAuthorized } from "@/lib/vapi";

const TEST_AUTH_SECRET = "test-auth-secret-at-least-32-characters-long-123456";
const prevAuthSecret = process.env.AUTH_SECRET;

beforeAll(() => {
  process.env.AUTH_SECRET = TEST_AUTH_SECRET;
});

afterAll(() => {
  if (prevAuthSecret === undefined) delete process.env.AUTH_SECRET;
  else process.env.AUTH_SECRET = prevAuthSecret;
});

describe("Password hashing & policy", () => {
  it("enforces 12-character minimum and 72-byte maximum", async () => {
    expect(MIN_PASSWORD_LENGTH).toBe(12);
    expect(MAX_PASSWORD_BYTES).toBe(72);

    expect(passwordProblem("short123456")).not.toBeNull();
    await expect(hashPassword("short123456")).rejects.toThrow(/12/);

    const tooLongAscii = "a".repeat(73);
    expect(passwordProblem(tooLongAscii)).not.toBeNull();
    await expect(hashPassword(tooLongAscii)).rejects.toThrow(/72/);

    // 19 4-byte emojis = 19 chars (>= 12) but 76 UTF-8 bytes (> 72)
    const tooLongUtf8 = "🔑".repeat(19);
    expect(tooLongUtf8.length).toBe(38);
    expect(Buffer.byteLength(tooLongUtf8, "utf8")).toBe(76);
    expect(passwordProblem(tooLongUtf8)).not.toBeNull();
    await expect(hashPassword(tooLongUtf8)).rejects.toThrow(/72/);
  });

  it("hashes valid passwords with bcrypt and verifies correctly", async () => {
    const plain = "ValidPassw0rd!2026";
    expect(passwordProblem(plain)).toBeNull();
    const hash = await hashPassword(plain);
    expect(hash).toMatch(/^\$2[aby]\$12\$/);
    await expect(verifyPassword(plain, hash)).resolves.toBe(true);
    await expect(verifyPassword("WrongPassw0rd!2026", hash)).resolves.toBe(false);
  });
});

describe("JWT session security", () => {
  it("signs and verifies valid session tokens", async () => {
    const token = await signSession({ sub: "42", org: 7, role: "SUPER_ADMIN", name: "Alice", v: 3 });
    const verified = await verifySession(token);
    expect(verified).toEqual({ sub: "42", org: 7, role: "SUPER_ADMIN", name: "Alice", v: 3 });
  });

  it("rejects tampered tokens", async () => {
    const token = await signSession({ sub: "42", org: 7, role: "SUPER_ADMIN", name: "Alice", v: 1 });
    const parts = token.split(".");
    const tamperedSig = parts[2].slice(0, -4) + (parts[2].endsWith("AAAA") ? "BBBB" : "AAAA");
    await expect(verifySession(`${parts[0]}.${parts[1]}.${tamperedSig}`)).resolves.toBeNull();
  });

  it("rejects alg: none tokens", async () => {
    const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    const payload = Buffer.from(
      JSON.stringify({
        sub: "42",
        org: 7,
        role: "SUPER_ADMIN",
        name: "Alice",
        v: 1,
        typ: "session",
        iss: "multivoice",
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
    ).toString("base64url");
    await expect(verifySession(`${header}.${payload}.`)).resolves.toBeNull();
  });

  it("rejects expired tokens", async () => {
    const expiredToken = await signSession({ sub: "42", org: 7, role: "SUPER_ADMIN", name: "Alice", v: 1 }, -10);
    await expect(verifySession(expiredToken)).resolves.toBeNull();
  });

  it("rejects tokens with wrong issuer", async () => {
    const key = new TextEncoder().encode(TEST_AUTH_SECRET);
    const wrongIssuerToken = await new SignJWT({ org: 7, role: "SUPER_ADMIN", name: "Alice", v: 1, typ: "session" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("42")
      .setAudience("multivoice-session")
      .setIssuedAt()
      .setExpirationTime("1h")
      .setIssuer("evil-issuer")
      .sign(key);
    await expect(verifySession(wrongIssuerToken)).resolves.toBeNull();
  });

  it("rejects tokens with the wrong audience", async () => {
    const key = new TextEncoder().encode(TEST_AUTH_SECRET);
    const wrongAudienceToken = await new SignJWT({ org: 7, role: "SUPER_ADMIN", name: "Alice", v: 1, typ: "session" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("42")
      .setAudience("another-service")
      .setIssuedAt()
      .setExpirationTime("1h")
      .setIssuer("multivoice")
      .sign(key);
    await expect(verifySession(wrongAudienceToken)).resolves.toBeNull();
  });
});

describe("Tenant isolation", () => {
  it("includes ProviderAccountAssignment and LlmModelAssignment in TENANT_MODELS", () => {
    expect(TENANT_MODELS.has("ProviderAccountAssignment")).toBe(true);
    expect(TENANT_MODELS.has("LlmModelAssignment")).toBe(true);
  });

  it("scopes reads and writes for ProviderAccountAssignment and LlmModelAssignment", () => {
    expect(scopeArgs("ProviderAccountAssignment", "findMany", { where: { active: true } }, 12)).toEqual({
      where: { active: true, organizationId: 12 },
    });
    expect(scopeArgs("LlmModelAssignment", "create", { data: { modelId: "gpt-4o" } }, 12)).toEqual({
      data: { modelId: "gpt-4o", organizationId: 12 },
    });
  });

  it("strips organizationId from update and upsert.update data", () => {
    expect(
      scopeArgs("ProviderAccountAssignment", "update", {
        where: { id: 5, organizationId: 999 },
        data: { organizationId: 999, isDefault: true },
      }, 12),
    ).toEqual({
      where: { id: 5, organizationId: 12 },
      data: { isDefault: true },
    });

    expect(
      scopeArgs("LlmModelAssignment", "updateMany", {
        where: {},
        data: { organizationId: 999, enabled: false },
      }, 12),
    ).toEqual({
      where: { organizationId: 12 },
      data: { enabled: false },
    });
  });

  it("rejects invalid organization ids in forOrg", () => {
    expect(() => forOrg(0)).toThrow("Invalid organization");
    expect(() => forOrg(-5)).toThrow("Invalid organization");
    expect(() => forOrg(1.5)).toThrow("Invalid organization");
  });
});

describe("Webhook signature verification", () => {
  const hmac = (secret: string, data: string) => createHmac("sha256", secret).update(data, "utf8").digest("hex");

  it("verifies Stripe signatures with timing-safe checks and rejects invalid/expired ones", () => {
    const body = '{"id":"evt_sec","type":"invoice.paid"}';
    const now = 1_800_000_000;
    const secret = "whsec_test_stripe_secret";
    const validHeader = `t=${now},v1=${hmac(secret, `${now}.${body}`)}`;

    expect(verifyStripeSignature(body, validHeader, secret, now)).toEqual({ ok: true });
    expect(verifyStripeSignature(body, `t=${now},v1=${hmac("wrong_secret", `${now}.${body}`)}`, secret, now)).toEqual({
      ok: false,
      reason: "mismatch",
    });
    expect(verifyStripeSignature(body, validHeader, secret, now + 301)).toEqual({ ok: false, reason: "expired" });
    expect(verifyStripeSignature(body, null, secret, now)).toEqual({ ok: false, reason: "missing" });
  });

  it("verifies Razorpay payment and webhook signatures", () => {
    const paymentSig = hmac("rzp_secret", "pay_123|sub_456");
    expect(verifyRazorpayPayment("pay_123", "sub_456", paymentSig, "rzp_secret")).toBe(true);
    expect(verifyRazorpayPayment("pay_123", "sub_456", paymentSig.slice(0, -1) + "0", "rzp_secret")).toBe(false);

    const rawBody = '{"event":"payment.captured"}';
    const webhookSig = hmac("rzp_wh_secret", rawBody);
    expect(verifyRazorpayWebhook(rawBody, webhookSig, "rzp_wh_secret")).toBe(true);
    expect(verifyRazorpayWebhook(rawBody, "deadbeef", "rzp_wh_secret")).toBe(false);
  });

  it("verifies Vapi webhook secret in constant time", () => {
    const secret = "vapi-webhook-secret-with-enough-length-32chars";
    expect(webhookAuthorized(new Headers({ authorization: `Bearer ${secret}` }), secret)).toBe(true);
    expect(webhookAuthorized(new Headers({ "x-vapi-secret": secret }), secret)).toBe(true);
    expect(webhookAuthorized(new Headers({ "x-vapi-secret": "wrong-secret-with-enough-length-32chars" }), secret)).toBe(false);
    expect(webhookAuthorized(new Headers({ "x-vapi-secret": "too-short" }), "too-short")).toBe(false);
  });
});

describe("SSRF URL validation", () => {
  it("rejects localhost, 127.0.0.1, 169.254.169.254, and http://", async () => {
    for (const bad of [
      "https://localhost/hook",
      "https://127.0.0.1/hook",
      "https://169.254.169.254/latest/meta-data/",
      "http://example.com/hook",
      "https://[::1]/hook",
    ]) {
      expect(() => checkUrlFormat(bad)).toThrow(UnsafeUrlError);
      await expect(assertPublicHttpsUrl(bad)).rejects.toThrow(UnsafeUrlError);
    }

    expect(isPrivateAddress("127.0.0.1")).toBe(true);
    expect(isPrivateAddress("169.254.169.254")).toBe(true);
    expect(isPrivateAddress("::1")).toBe(true);
    expect(isPrivateAddress("8.8.8.8")).toBe(false);
  });

  it("allows valid public HTTPS IP literal", async () => {
    const u = await assertPublicHttpsUrl("https://8.8.8.8/webhook");
    expect(u.hostname).toBe("8.8.8.8");
  });
});

describe("Route & payload validation checks", () => {
  it("returns 404 for non-numeric /api/v1/conversations/:id routes", async () => {
    for (const badId of ["abc", "0", "-1", "1.5"]) {
      const ctx = { params: Promise.resolve({ id: badId }) };

      const r1 = await getConversation(new NextRequest(`http://localhost/api/v1/conversations/${badId}`), ctx);
      expect(r1.status).toBe(404);

      const r2 = await getConversationAnswers(new NextRequest(`http://localhost/api/v1/conversations/${badId}/answers`), ctx);
      expect(r2.status).toBe(404);

      const r3 = await verifyConversation(
        new NextRequest(`http://localhost/api/v1/conversations/${badId}/verify`, { method: "POST" }),
        ctx,
      );
      expect(r3.status).toBe(404);
    }
  });

  it("returns 413 for oversized body and 400 for invalid JSON on /api/demo/call", async () => {
    const oversized = JSON.stringify({ industry: "x".repeat(17_000) });
    const req413 = new NextRequest("http://localhost/api/demo/call", {
      method: "POST",
      headers: { "x-forwarded-for": "203.0.113.10", "content-type": "application/json" },
      body: oversized,
    });
    const res413 = await postDemoCall(req413);
    expect(res413.status).toBe(413);

    const req400 = new NextRequest("http://localhost/api/demo/call", {
      method: "POST",
      headers: { "x-forwarded-for": "203.0.113.11", "content-type": "application/json" },
      body: "{bad-json",
    });
    const res400 = await postDemoCall(req400);
    expect(res400.status).toBe(400);
  });

  it("returns 413 for oversized body and 400 for invalid JSON on /api/live-demo/end", async () => {
    const oversized = JSON.stringify({ sessionId: "x".repeat(17_000) });
    const req413 = new NextRequest("https://example.com/api/live-demo/end", {
      method: "POST",
      headers: {
        host: "example.com",
        origin: "https://example.com",
        "x-forwarded-for": "203.0.113.12",
        "content-type": "application/json",
      },
      body: oversized,
    });
    const res413 = await postLiveDemoEnd(req413);
    expect(res413.status).toBe(413);

    const req400 = new NextRequest("https://example.com/api/live-demo/end", {
      method: "POST",
      headers: {
        host: "example.com",
        origin: "https://example.com",
        "x-forwarded-for": "203.0.113.13",
        "content-type": "application/json",
      },
      body: "{bad-json",
    });
    const res400 = await postLiveDemoEnd(req400);
    expect(res400.status).toBe(400);
  });
});

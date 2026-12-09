import "server-only";
import { Prisma } from "@prisma/client";
import { customerMessage } from "./white-label";
import { agentById, defaultAgent, listAgents, splitList, type Agent } from "./agents";
import { callsAllowed, orgEntitlement } from "./billing/entitlement";
import { prisma } from "./db";
import { loadOrg, orgKeys, type Org } from "./org";
import { getSettings, type AppSettings } from "./settings";
import { minutesIn, startOfDay } from "./util";
import { createVapiCall } from "./vapi";
import { callAllowance, reserveCallFunds } from "./wallet";
import { insideWindow, pickNumber, shouldDial } from "./dialer-rules";
import { createDograhCall, dograhExternalId } from "./providers/dograh";
import { PROVIDER_LABEL, ProviderError, isOurSide, type FailureKind, type ProviderId } from "./providers/failover";
import { activeProviders, providerSetup, recordFailure, recordSuccess } from "./providers/state";
import { emitEvent } from "./automation/events";
import { kickAutomation } from "./automation/deliver";
import { activeNumberIds } from "./telephony/vapi-numbers";

/**
 * Automatic outbound calling. Runs on each tick (Vercel Cron, "Run now", or the live-dialing toggle):
 * checks the rules, then places up to `maxConcurrent - live` calls. Each call goes to the first healthy
 * provider (Settings → provider order); if that one fails on our side (credits, key, outage) the next one
 * takes the same call straight away. Each contact is called by its own agent (or the default agent), with
 * that agent's assistant, voice and phone numbers.
 */

const LIVE = ["queued", "ringing", "in-progress", "forwarding"];

/** A call with no "ended" webhook for 45 minutes is closed so it stops counting as live. */
export async function closeStaleCalls(org: Org, now = new Date()) {
  const cutoff = new Date(now.getTime() - 45 * 60_000);
  const res = await org.db.call.updateMany({
    where: { endedAt: null, startedAt: { lt: cutoff } },
    data: { status: "ended", endedAt: now, outcome: "FAILED", endedReason: "no-end-report", reservation: Prisma.DbNull, billedPaise: 0, billedSeconds: 0 },
  });
  return res.count;
}

export async function monthSpendCents(org: Org, s: AppSettings, now = new Date()) {
  const today = startOfDay(s.timezone, now);
  const monthStart = new Date(today.getTime() - (Number(new Intl.DateTimeFormat("en-GB", { day: "numeric", timeZone: s.timezone }).format(now)) - 1) * 86_400_000);
  const r = await org.db.call.aggregate({ _sum: { costCents: true }, where: { startedAt: { gte: monthStart } } });
  return r._sum.costCents ?? 0;
}

export type DialerStatus = {
  ready: boolean;
  reasons: string[];
  live: number;
  free: number;
  spentCents: number;
  budgetCents: number;
  inWindow: boolean;
};

export async function dialerStatus(org: Org, now = new Date()): Promise<DialerStatus & { providers: ProviderId[] }> {
  const s = await getSettings(org.id);
  const reasons: string[] = [];
  // No calls once the trial / subscription has ended.
  const ent = await orgEntitlement(org.id, now);
  if (!callsAllowed(ent)) reasons.push(ent.message ?? "Recharge your wallet to continue calling.");
  // Ready when at least one agent can call through at least one provider.
  const agents = await listAgents(org);
  const perAgent = await Promise.all(agents.map((a) => activeProviders(org, now, a)));
  const providers = [...new Set(perAgent.flat())] as ProviderId[];
  const setup = await providerSetup(org);
  if (!providers.length) {
    const why = (Object.keys(setup) as ProviderId[]).map((p) => (setup[p].configured ? `${PROVIDER_LABEL[p]} is resting after an error` : `${PROVIDER_LABEL[p]} needs ${setup[p].missing.join(", ")}`));
    reasons.push(`No voice provider available: ${why.join("; ")}.`);
  }
  if (!s.outboundEnabled) reasons.push("Automatic calling is switched off in Settings.");
  const inWindow = insideWindow(minutesIn(s.timezone, now), s.callingStart, s.callingEnd);
  if (!inWindow) reasons.push(`Outside calling hours (${s.callingStart}–${s.callingEnd}, ${s.timezone}).`);
  const [live, spentCents] = await Promise.all([
    org.db.call.count({ where: { endedAt: null, status: { in: LIVE }, isTest: false } }),
    monthSpendCents(org, s, now),
  ]);
  // The USD provider budget is the platform owner's own safety limit; customer workspaces are limited by
  // their prepaid wallet instead (checked above through the entitlement).
  const budgetCents = org.usePlatformKeys ? s.monthlyBudgetUsd * 100 : Number.MAX_SAFE_INTEGER;
  if (spentCents >= budgetCents) reasons.push("Monthly budget reached.");
  const free = Math.max(0, s.maxConcurrent - live);
  return { ready: reasons.length === 0, reasons, live, free, spentCents, budgetCents, inWindow, providers };
}

/** Contacts the dialer would call now, oldest first, callbacks first. */
export async function dueContacts(org: Org, limit: number, now = new Date()) {
  const s = await getSettings(org.id);
  const dnc = new Set((await org.db.doNotCall.findMany({ select: { phone: true } })).map((d) => d.phone));
  const pool = await org.db.contact.findMany({
    where: {
      status: { notIn: ["DNC", "LOST", "WON", "APPOINTMENT"] },
      attempts: { lt: s.maxAttempts },
      // A due callback, or a contact with consent and nothing scheduled.
      OR: [{ nextCallAt: { lte: now } }, { nextCallAt: null, consentAt: { not: null } }],
      // Nobody with a live call right now.
      calls: { none: { endedAt: null, status: { in: LIVE } } },
    },
    orderBy: [{ nextCallAt: { sort: "asc", nulls: "last" } }, { lastAttemptAt: { sort: "asc", nulls: "first" } }, { id: "asc" }],
    take: Math.max(limit * 5, 25),
    include: { calls: { where: { isTest: false }, orderBy: { startedAt: "desc" }, take: 1, select: { outcome: true } } },
  });
  return pool
    .filter((c) => !dnc.has(c.phone))
    .filter((c) => shouldDial({ ...c, lastOutcome: c.calls[0]?.outcome ?? null }, s, now))
    .slice(0, limit);
}

/**
 * Call one contact. The Call row is written first (so the webhook always finds it). Providers are tried in
 * order; a provider that fails on our side rests and the next one takes the call. If every provider fails,
 * the row is marked FAILED and, when the cause is ours, the contact's attempt is given back.
 */
export async function dialContact(org: Org, contactId: number, opts: { manual?: boolean; agentId?: number } = {}) {
  const s = await getSettings(org.id);
  const ent = await orgEntitlement(org.id);
  if (!callsAllowed(ent)) throw new DialError(ent.message ?? "Recharge your wallet to continue calling.", "auth");
  // The call is capped at the length the wallet pays for.
  const allowance = await callAllowance(org.id, 900);
  if (!allowance.ok) throw new DialError(allowance.message, "auth");
  const contact = await org.db.contact.findUnique({ where: { id: contactId } });
  if (!contact) throw new Error("Contact not found.");
  const chosen = await agentById(org, opts.agentId ?? contact.agentId);
  const agent = chosen?.active ? chosen : await defaultAgent(org);
  const providers = await activeProviders(org, new Date(), agent);
  if (!providers.length) throw new DialError(`No voice provider is ready for the agent "${agent.name}" (connect it in Agents, or check Settings → Voice providers).`, "auth");
  if (await org.db.doNotCall.findUnique({ where: { organizationId_phone: { organizationId: org.id, phone: contact.phone } } })) throw new Error("This number is on the Do-Not-Call list.");
  if (contact.status === "DNC") throw new Error("This contact asked not to be called.");
  const callbackDue = Boolean(contact.nextCallAt && contact.nextCallAt <= new Date());
  if (!opts.manual && !contact.consentAt && !callbackDue) throw new Error("No calling consent recorded.");

  // Atomic claim: if two ticks pick the same contact at once, only one of them places the call.
  const claim = await org.db.contact.updateMany({
    where: { id: contactId, attempts: contact.attempts },
    // A due callback is consumed by this attempt; a fresh one is set if they ask again.
    data: { attempts: { increment: 1 }, lastAttemptAt: new Date(), ...(callbackDue ? { nextCallAt: null } : {}) },
  });
  if (claim.count !== 1) throw new Error("This contact is already being called.");
  const row = await org.db.call.create({ data: { direction: "OUTBOUND", provider: providers[0], contactId, agentId: agent.id, toNumber: contact.phone, status: "queued", llmModel: `${agent.llmProvider}/${agent.llmModel}`.slice(0, 100) } as never });
  // Hold the money for this call atomically: parallel calls can never spend the same balance twice.
  const held = await reserveCallFunds(org.id, row.id, allowance.maxSeconds);
  if (!held.ok) {
    await org.db.call.update({ where: { id: row.id }, data: { status: "ended", endedAt: new Date(), outcome: "FAILED", endedReason: "insufficient-balance", billedPaise: 0, billedSeconds: 0 } });
    await org.db.contact.update({ where: { id: contactId }, data: { attempts: contact.attempts, lastAttemptAt: contact.lastAttemptAt, nextCallAt: contact.nextCallAt } });
    throw new DialError(held.message, "auth");
  }

  const context = {
    customerName: contact.name ?? "",
    businessName: s.businessName,
    agentName: agent.agentName,
    company: contact.company ?? "",
    city: contact.city ?? "",
    notes: (contact.notes ?? "").slice(0, 500),
  };
  const errors: { provider: ProviderId; kind: FailureKind; message: string }[] = [];
  for (const provider of providers) {
    try {
      if (row.provider !== provider) await org.db.call.update({ where: { id: row.id }, data: { provider } });
      const placed = await placeWith(org, provider, s, agent, contact.phone, contact.name, contact.id, context, held.maxSeconds);
      // The webhook may have attached the id already (it can be faster than this response).
      const externalId = provider === "dograh" ? dograhExternalId(org.id, placed.id) : placed.id;
      await org.db.call.updateMany({ where: { id: row.id, externalId: null }, data: { externalId } });
      await recordSuccess(org, provider);
      return { ...row, provider, failedOver: errors.length > 0 };
    } catch (e) {
      const pe = e instanceof ProviderError ? e : new ProviderError(e instanceof Error ? e.message : "error", provider, "down");
      errors.push({ provider, kind: pe.kind, message: pe.message });
      await recordFailure(org, provider, pe.kind, pe.message);
      // A problem with this customer's number would fail everywhere: do not burn the other provider.
      if (pe.kind === "request" && providers.length > 1 && /number|phone|e\.?164|invalid customer/i.test(pe.message)) break;
    }
  }
  const reason = errors.map((x) => `${PROVIDER_LABEL[x.provider]}: ${x.message}`).join(" | ");
  // Not placed: release the hold at once (if a provider did connect after all, its end report still bills it).
  await org.db.call.update({ where: { id: row.id }, data: { status: "ended", endedAt: new Date(), outcome: "FAILED", endedReason: reason.slice(0, 80), reservation: Prisma.DbNull, billedPaise: 0, billedSeconds: 0 } });
  await emitEvent(org, "call.failed", { callId: row.id, direction: "OUTBOUND", contactId, agentId: agent.id, outcome: "FAILED", reason: customerMessage(reason, "The call could not be placed.").slice(0, 300), stage: "dial" }, `${row.id}`).catch(() => 0);
  kickAutomation();
  const ours = errors.every((x) => isOurSide(x.kind));
  if (ours) {
    // Credits, keys or an outage, not the customer: give the attempt and the callback back.
    await org.db.contact.update({ where: { id: contactId }, data: { attempts: contact.attempts, lastAttemptAt: contact.lastAttemptAt, nextCallAt: contact.nextCallAt } });
  }
  throw new DialError(reason || "The call could not be placed.", ours ? errors[errors.length - 1].kind : "request");
}

async function placeWith(org: Org, provider: ProviderId, s: AppSettings, agent: Agent, phone: string, name: string | null, contactId: number, context: Record<string, string>, maxSeconds: number) {
  const keys = (await orgKeys(org, s));
  if (provider === "vapi") {
    // Spread this agent's calls over its numbers (its own list plus numbers added on the Numbers page).
    const numbers = [...new Set([...splitList(agent.vapiPhoneNumbers), ...(await activeNumberIds(org, agent.id))])];
    const callsSoFar = await org.db.call.count({ where: { direction: "OUTBOUND", provider: "vapi", agentId: agent.id } });
    return createVapiCall({
      apiKey: keys.vapiApiKey,
      maxDurationSeconds: maxSeconds,
      metadata: { orgId: org.id, agentId: agent.id, contactId },
      assistantId: agent.vapiAssistantId!,
      phoneNumberId: pickNumber(numbers, callsSoFar)!,
      customer: { number: phone, name: name ?? undefined },
      variableValues: context,
      name: `contact-${contactId}`,
    });
  }
  return createDograhCall({
    apiKey: keys.dograhApiKey,
    baseUrl: s.dograhBaseUrl,
    agentUuid: agent.dograhAgentUuid!,
    phoneNumber: phone,
    context: { ...context, phone_number: phone, direction: "outbound", contact_id: String(contactId), agent_id: String(agent.id) },
    telephonyConfigId: s.dograhTelephonyConfigId,
    fromNumberId: s.dograhFromNumberId,
  });
}

/** Every provider failed. `kind` tells the dialer whether to stop the round (our side) or go on. */
export class DialError extends Error {
  constructor(message: string, readonly kind: FailureKind) {
    super(message);
  }
}

/** One dialer round. Safe to run often; never exceeds the concurrency limit or the budget. */
export async function runDialer(org: Org, now = new Date()) {
  const closed = await closeStaleCalls(org, now);
  const status = await dialerStatus(org, now);
  if (!status.ready || status.free === 0) return { placed: 0, failed: 0, closed, status };
  const due = await dueContacts(org, Math.min(status.free, 10), now);
  let placed = 0;
  let failed = 0;
  for (const c of due) {
    try {
      await dialContact(org, c.id);
      placed++;
    } catch (e) {
      failed++;
      // No provider can take calls right now: stop instead of failing every contact in the queue.
      if (e instanceof DialError && isOurSide(e.kind) && !(await dialerStatus(org)).providers.length)
        return { placed, failed, closed, status: { ...status, ready: false, reasons: [`All voice providers are resting: ${e.message}`] } };
    }
  }
  return { placed, failed, closed, status };
}

/**
 * The cron tick: one round for every active organization that has automatic calling switched on.
 * Organizations are independent — one account's failure never stops another's dialer.
 */
export async function runAllDialers(now = new Date()) {
  const rows = await prisma.settings.findMany({ where: { outboundEnabled: true, organization: { active: true } }, select: { organizationId: true } });
  const results: { org: number; placed: number; failed: number; reasons: string[] }[] = [];
  for (const r of rows) {
    const org = await loadOrg(r.organizationId);
    if (!org) continue;
    try {
      const out = await runDialer(org, now);
      results.push({ org: org.id, placed: out.placed, failed: out.failed, reasons: out.status.reasons });
    } catch (e) {
      results.push({ org: org.id, placed: 0, failed: 0, reasons: [e instanceof Error ? e.message : "error"] });
    }
  }
  return results;
}

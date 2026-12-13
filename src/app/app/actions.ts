"use server";

import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { audit } from "@/lib/audit";
import { requireUser } from "@/lib/auth/guard";
import { isPlatformAdmin, requirePlatformAdmin } from "@/lib/auth/platform";
import { customerMessage, customerSyncLog } from "@/lib/white-label";
import { hashPassword, passwordProblem, verifyPassword } from "@/lib/auth/password";
import { SESSION_COOKIE, sessionCookieOptions, signSession } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { dialContact, runDialer } from "@/lib/dialer";
import { KNOWLEDGE_MIN_CONFIDENCE, answerText, ingestFile, ingestText, invalidateKnowledge, searchKnowledge } from "@/lib/knowledge/search";
import { cleanPdfPages, parseCsv } from "@/lib/knowledge/loaders";
import { toE164 } from "@/lib/phone";
import { ADMINS, MANAGERS, ROLES, TEAM, type RoleValue } from "@/lib/roles";
import { clearRest } from "@/lib/providers/state";
import { loadOrg } from "@/lib/org";
import { getSettings } from "@/lib/settings";
import { encrypt, randomToken } from "@/lib/crypto";
import { syncVapi } from "@/lib/vapi-sync";
import { after } from "next/server";
import { orgEntitlement, requireEntitlement } from "@/lib/billing/entitlement";
import { withinLimit } from "@/lib/billing/plans";
import { hit } from "@/lib/rate-limit";
import { logOps } from "@/lib/ops";

export type ActionState = { ok?: string; error?: string; at?: number } | undefined;

const ok = (msg: string): ActionState => ({ ok: msg, at: Date.now() });
const fail = (msg: string): ActionState => ({ error: msg, at: Date.now() });
const str = (fd: FormData, k: string, max = 500) => String(fd.get(k) ?? "").trim().slice(0, max);
/** A record id from a form: a positive whole number, or the action stops (tampered forms do nothing). */
const idOf = (fd: FormData, k = "id") => {
  const n = Number(str(fd, k, 12));
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error("Invalid id");
  return n;
};
/**
 * An agent id from a form ("" = none). It must be an agent of the signed-in user's own workspace: the
 * tenant client only finds this organization's agents, so a tampered id from another account fails.
 */
async function ownAgentId(db: Awaited<ReturnType<typeof requireUser>>["db"], raw: string): Promise<number | null> {
  if (!raw) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error("Invalid agent");
  const a = await db.agent.findUnique({ where: { id: n }, select: { id: true } });
  if (!a) throw new Error("Invalid agent");
  return a.id;
}
/** What the upload check found, in one line for the page. */
function qualityNote(doc: { quality?: { selfTest: { asked: number; found: number }; warnings: string[] } }) {
  const q = doc.quality;
  if (!q) return "";
  const test = q.selfTest.asked ? ` Self-test: ${q.selfTest.found} of ${q.selfTest.asked} topics found.` : "";
  return `${test}${q.warnings.length ? ` Note: ${q.warnings.join(" ")}` : ""}`;
}

/**
 * Connected agents carry small knowledge bases inside their instructions: after a knowledge change, update
 * them in Vapi in the background (the page does not wait; a failure only leaves the old copy until Connect).
 */
async function refreshConnectedAgents(orgId: number) {
  const connected = await prisma.agent.count({ where: { organizationId: orgId, active: true, vapiAssistantId: { not: null } } });
  if (!connected) return;
  after(async () => {
    try {
      const org = await loadOrg(orgId);
      if (org) await syncVapi(org);
    } catch (e) {
      console.warn("[knowledge] agent refresh skipped:", e instanceof Error ? e.message : e);
    }
  });
}

const tags = (s: string) => [...new Set(s.split(",").map((t) => t.trim().toLowerCase().slice(0, 30)).filter(Boolean))].slice(0, 10);

// --- Contacts ---------------------------------------------------------------------

const STATUSES = ["NEW", "CONTACTED", "INTERESTED", "APPOINTMENT", "WON", "LOST", "DNC"] as const;
const email = z.string().email().max(160);

export async function addContact(_p: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireUser(TEAM);
  const db = user.db;
  const s = await getSettings(user.orgId);
  const phone = toE164(str(fd, "phone", 30), s.defaultCountry);
  if (!phone) return fail("Enter a valid phone number (with country code, e.g. +14155550123).");
  const mail = str(fd, "email", 160);
  if (mail && !email.safeParse(mail).success) return fail("That email address does not look right.");
  if (await db.contact.findFirst({ where: { phone } })) return fail("A contact with this number already exists.");
  const agentId = await ownAgentId(db, str(fd, "agentId", 12));
  const c = await db.contact.create({
    data: {
      phone,
      agentId,
      name: str(fd, "name", 120) || null,
      email: mail || null,
      company: str(fd, "company", 120) || null,
      city: str(fd, "city", 80) || null,
      tags: tags(str(fd, "tags")),
      source: "manual",
      ownerId: user.id,
      consentAt: fd.get("consent") === "on" ? new Date() : null,
    } as never,
  });
  await audit(user.orgId, user.id, "contact.create", "Contact", c.id);
  revalidatePath("/app/contacts");
  return ok("Contact added.");
}

/** CSV with a header row: name, phone, email, company, city, tags, consent (yes/no). */
export async function importContacts(_p: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireUser(TEAM);
  const db = user.db;
  const s = await getSettings(user.orgId);
  const file = fd.get("file");
  if (!(file instanceof File) || file.size === 0) return fail("Choose a CSV file.");
  if (file.size > 2_000_000) return fail("CSV is too large (max 2 MB).");
  const rows = parseCsv((await file.text()).replace(/^﻿/, "")).filter((r) => r.some((c) => c.trim()));
  if (rows.length < 2) return fail("The CSV needs a header row and at least one contact.");
  const head = rows[0].map((h) => h.trim().toLowerCase().replace(/\s+/g, "_"));
  const col = (row: string[], name: string) => (row[head.indexOf(name)] ?? "").trim();
  if (!head.includes("phone")) return fail('The header row must include a "phone" column.');
  const agentId = await ownAgentId(db, str(fd, "agentId", 12));
  const MAX_ROWS = 5000;
  const truncated = Math.max(0, rows.length - 1 - MAX_ROWS);
  const seen = new Set<string>();
  const data: Omit<Prisma.ContactCreateManyInput, "organizationId">[] = [];
  let skipped = 0;
  for (const row of rows.slice(1, MAX_ROWS + 1)) {
    const phone = toE164(col(row, "phone"), s.defaultCountry);
    if (!phone || seen.has(phone)) {
      skipped++;
      continue;
    }
    seen.add(phone);
    const mail = col(row, "email").slice(0, 160);
    data.push({
      phone,
      name: col(row, "name").slice(0, 120) || null,
      email: mail && email.safeParse(mail).success ? mail : null,
      company: col(row, "company").slice(0, 120) || null,
      city: col(row, "city").slice(0, 80) || null,
      tags: tags(col(row, "tags").replace(/;/g, ",")),
      source: "csv",
      ownerId: user.id,
      agentId,
      consentAt: /^(y|yes|true|1)$/i.test(col(row, "consent")) ? new Date() : null,
    });
  }
  let added = 0;
  for (let i = 0; i < data.length; i += 500) added += (await db.contact.createMany({ data: data.slice(i, i + 500) as never, skipDuplicates: true })).count;
  skipped += data.length - added;
  await audit(user.orgId, user.id, "contact.import", "Contact", undefined, { added, skipped, truncated });
  revalidatePath("/app/contacts");
  return ok(`Imported ${added} contact${added === 1 ? "" : "s"}${skipped ? `, skipped ${skipped} (duplicate or invalid number)` : ""}${truncated ? `; ${truncated} row(s) after the first 5000 were NOT imported, split the file` : ""}.`);
}

export async function updateContact(_p: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireUser(TEAM);
  const db = user.db;
  const id = idOf(fd);
  const status = STATUSES.find((x) => x === str(fd, "status"));
  if (!status) return fail("Choose a valid status.");
  const mail = str(fd, "email", 160);
  if (mail && !email.safeParse(mail).success) return fail("That email address does not look right.");
  const before = await db.contact.findUnique({ where: { id } });
  if (!before) return fail("Contact not found.");
  const consent = fd.get("consent") === "on";
  const agentId = fd.has("agentId") ? await ownAgentId(db, str(fd, "agentId", 12)) : undefined;
  const c = await db.contact.update({
    where: { id },
    data: {
      status,
      ...(agentId !== undefined ? { agentId } : {}),
      name: str(fd, "name", 120) || null,
      email: mail || null,
      company: str(fd, "company", 120) || null,
      city: str(fd, "city", 80) || null,
      tags: tags(str(fd, "tags")),
      notes: str(fd, "notes", 5000) || null,
      consentAt: consent ? before.consentAt ?? new Date() : null,
      ...(status === "DNC" ? { nextCallAt: null } : {}),
    },
  });
  if (status === "DNC")
    await db.doNotCall.upsert({ where: { organizationId_phone: { organizationId: user.orgId, phone: c.phone } }, update: {}, create: { phone: c.phone, reason: "marked by staff" } as never });
  else if (before.status === "DNC" && MANAGERS.includes(user.role)) await db.doNotCall.deleteMany({ where: { phone: c.phone } });
  await audit(user.orgId, user.id, "contact.update", "Contact", id, { status });
  revalidatePath(`/app/contacts/${id}`);
  revalidatePath("/app/contacts");
  return ok("Saved.");
}

export async function deleteContact(fd: FormData) {
  const user = await requireUser(MANAGERS);
  const db = user.db;
  const id = idOf(fd);
  await db.contact.delete({ where: { id } });
  await audit(user.orgId, user.id, "contact.delete", "Contact", id);
  revalidatePath("/app/contacts");
  redirect("/app/contacts");
}

/** "Call now": dials this contact straight away (Do-Not-Call still applies). */
export async function callNow(_p: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireUser(TEAM);
  const id = idOf(fd);
  let via = "";
  try {
    const agentId = (await ownAgentId(user.db, str(fd, "agentId", 12))) ?? undefined;
    const r = await dialContact((await loadOrg(user.orgId))!, id, { manual: true, agentId });
    via = `${r.provider === "dograh" ? "Dograh" : "Vapi"}${r.failedOver ? " (the first provider failed, so the backup took over)" : ""}`;
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Could not start the call.";
    return fail((await isPlatformAdmin(user)) ? msg : customerMessage(msg, "The call could not be placed right now. Please try again in a minute or contact support."));
  }
  await audit(user.orgId, user.id, "contact.call_now", "Contact", id, { via });
  revalidatePath("/app/calls");
  revalidatePath(`/app/contacts/${id}`);
  return ok((await isPlatformAdmin(user)) ? `Calling via ${via}… the phone rings in a few seconds.` : "Calling… the phone rings in a few seconds.");
}

// --- Campaign / dialer --------------------------------------------------------------

export async function runDialerNow(): Promise<ActionState> {
  const user = await requireUser(MANAGERS);
  const r = await runDialer((await loadOrg(user.orgId))!);
  await audit(user.orgId, user.id, "dialer.run", undefined, undefined, { placed: r.placed, failed: r.failed });
  revalidatePath("/app/campaigns");
  if (!r.status.ready) return fail((await safeReasons(user, r.status.reasons)).join(" "));
  if (!r.status.free) return ok("All lines are busy, the next round starts when a call ends.");
  return ok(r.placed || r.failed ? `Placed ${r.placed} call${r.placed === 1 ? "" : "s"}${r.failed ? `, ${r.failed} failed (see Calls)` : ""}.` : "No contacts are due right now.");
}

/** Called by the live-dialing toggle on the campaign page while it is open. */
export async function dialerPulse(): Promise<{ placed: number; ready: boolean; reasons: string[] }> {
  const user = await requireUser(MANAGERS);
  const r = await runDialer((await loadOrg(user.orgId))!);
  return { placed: r.placed, ready: r.status.ready, reasons: await safeReasons(user, r.status.reasons) };
}

/** Dialer reasons for a customer: anything naming a provider becomes one generic line. */
async function safeReasons(user: { orgId: number; role: string }, reasons: string[]) {
  if (await isPlatformAdmin(user)) return reasons;
  return [...new Set(reasons.map((r) => customerMessage(r, "The calling line is not ready yet. Our team has been notified; please contact support if this continues.")))];
}

export async function setOutbound(fd: FormData) {
  const user = await requireUser(MANAGERS);
  const db = user.db;
  const on = str(fd, "on") === "1";
  await db.settings.update({ where: { organizationId: user.orgId }, data: { outboundEnabled: on } });
  await audit(user.orgId, user.id, on ? "dialer.on" : "dialer.off");
  revalidatePath("/app/campaigns");
  revalidatePath("/app/settings");
}

// --- Follow-ups and appointments ------------------------------------------------------

export async function updateTask(_p: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireUser(TEAM);
  const db = user.db;
  const id = idOf(fd);
  const status = z.enum(["OPEN", "IN_PROGRESS", "DONE"]).safeParse(str(fd, "status"));
  if (!status.success) return fail("Choose a valid status.");
  const resolution = str(fd, "resolution", 5000);
  if (status.data === "DONE" && !resolution) return fail("Write what the customer was told before closing.");
  const assignee = str(fd, "assigneeId", 12);
  if (assignee && !/^\d+$/.test(assignee)) return fail("Choose a valid team member.");
  const task = await db.task.update({
    where: { id },
    data: { status: status.data, resolution: resolution || null, doneAt: status.data === "DONE" ? new Date() : null, assigneeId: assignee ? Number(assignee) : null },
  });
  // Teach the agent: the team's answer becomes a knowledge passage (managers only — it is what callers will hear).
  if (status.data === "DONE" && fd.get("addToKnowledge") === "on" && resolution && MANAGERS.includes(user.role)) {
    const title = `Team answer: ${task.title.slice(0, 80)}`;
    const exists = await db.knowledgeDocument.findFirst({ where: { title, status: "ACTIVE" }, select: { id: true } });
    if (!exists) {
      await ingestText({ id: user.orgId, db }, { title, category: "faq", text: `## ${(task.details || task.title).replace(/\s+/g, " ").slice(0, 200)}\n${resolution}`, userId: user.id, kind: "md" });
      await refreshConnectedAgents(user.orgId);
    }
  }
  await audit(user.orgId, user.id, "task.update", "Task", id, { status: status.data });
  revalidatePath("/app/follow-ups");
  return ok("Saved.");
}

export async function setAppointmentStatus(fd: FormData) {
  const user = await requireUser(TEAM);
  const db = user.db;
  const id = idOf(fd);
  const status = z.enum(["BOOKED", "DONE", "CANCELLED"]).safeParse(str(fd, "status"));
  if (!status.success) return;
  await db.appointment.update({ where: { id }, data: { status: status.data } });
  await audit(user.orgId, user.id, "appointment.status", "Appointment", id, { status: status.data });
  revalidatePath("/app/appointments");
}

// --- Knowledge -------------------------------------------------------------------

export async function uploadKnowledge(_p: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireUser(MANAGERS);
  const db = user.db;
  const file = fd.get("file");
  const text = String(fd.get("text") ?? "").trim().slice(0, 500_000);
  const title = str(fd, "title", 200);
  const category = str(fd, "category", 40) || "general";
  if (!title) return fail("Give the document a title.");
  try {
    const agentId = await ownAgentId(db, str(fd, "agentId", 12));
    let doc;
    if (file instanceof File && file.size > 0) {
      if (file.size > 4_000_000) return fail("File is too large for the server (max 4 MB). PDFs of any size work: they are read in your browser. Split other files, or paste the text.");
      doc = await ingestFile({ id: user.orgId, db }, file, { title, category, userId: user.id, agentId });
    } else if (text) {
      doc = await ingestText({ id: user.orgId, db }, { title, category, text, userId: user.id, agentId, kind: /^#{1,3}\s/m.test(text) ? "md" : "txt" });
    } else return fail("Choose a file or paste some text.");
    await audit(user.orgId, user.id, "knowledge.add", "KnowledgeDocument", doc.id);
    revalidatePath("/app/knowledge");
    await refreshConnectedAgents(user.orgId);
    return ok(`Added "${doc.title}"${doc.pages ? `: ${doc.pages} pages` : ""} → ${doc._count.chunks} passages. Calls use it within seconds.${qualityNote(doc)}`);
  } catch (e) {
    return fail(e instanceof Error ? e.message : "Could not read this file.");
  }
}

export type KnowledgeTestResult = { found: boolean; ms: number; passages: { title: string; question: string | null; text: string; confidence: number }[] };

/** Knowledge page: run an agent's search for a question (shared documents + that agent's own). */
export async function testKnowledge(question: string, agent?: number | null): Promise<KnowledgeTestResult> {
  const user = await requireUser();
  const t = Date.now();
  const agentId = await ownAgentId(user.db, agent ? String(agent) : "");
  const hits = await searchKnowledge({ id: user.orgId, db: user.db }, String(question).slice(0, 300), 3, agentId);
  const good = hits.filter((h) => h.confidence >= KNOWLEDGE_MIN_CONFIDENCE);
  return { found: good.length > 0, ms: Date.now() - t, passages: (good.length ? good : hits.slice(0, 1)).map((h) => ({ title: h.title, question: h.heading, text: answerText(h.text), confidence: h.confidence })) };
}

/** Big PDFs are read in the browser (no upload size limit); the pages' text comes here. */
export async function uploadKnowledgePages(_p: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireUser(MANAGERS);
  const db = user.db;
  const title = str(fd, "title", 200);
  const category = str(fd, "category", 40) || "general";
  const fileName = str(fd, "fileName", 200) || null;
  if (!title) return fail("Give the document a title.");
  let pages: string[];
  try {
    const parsed = JSON.parse(String(fd.get("pages") ?? "[]")) as unknown;
    if (!Array.isArray(parsed) || !parsed.every((x) => typeof x === "string")) throw new Error();
    pages = parsed.slice(0, 3000);
  } catch {
    return fail("Could not read the pages sent by the browser.");
  }
  try {
    const agentId = await ownAgentId(db, str(fd, "agentId", 12));
    const text = cleanPdfPages(pages);
    const doc = await ingestText({ id: user.orgId, db }, { title, category, text, fileName: fileName ?? undefined, userId: user.id, agentId, kind: "pdf", pages: pages.length });
    await audit(user.orgId, user.id, "knowledge.add", "KnowledgeDocument", doc.id, { pages: pages.length, via: "browser" });
    revalidatePath("/app/knowledge");
    await refreshConnectedAgents(user.orgId);
    return ok(`Added "${doc.title}": ${pages.length} pages → ${doc._count.chunks} passages. Calls use it within seconds.${qualityNote(doc)}`);
  } catch (e) {
    return fail(e instanceof Error ? e.message : "Could not read this file.");
  }
}

export async function deleteDocument(fd: FormData) {
  const user = await requireUser(MANAGERS);
  const db = user.db;
  const id = idOf(fd);
  await db.knowledgeDocument.delete({ where: { id } });
  invalidateKnowledge(user.orgId);
  await refreshConnectedAgents(user.orgId);
  await audit(user.orgId, user.id, "knowledge.delete", "KnowledgeDocument", id);
  revalidatePath("/app/knowledge");
}

export async function setDocumentStatus(fd: FormData) {
  const user = await requireUser(MANAGERS);
  const db = user.db;
  const id = idOf(fd);
  const status = str(fd, "status") === "ARCHIVED" ? "ARCHIVED" : "ACTIVE";
  await db.knowledgeDocument.update({ where: { id }, data: { status } });
  invalidateKnowledge(user.orgId);
  await refreshConnectedAgents(user.orgId);
  await audit(user.orgId, user.id, "knowledge.status", "KnowledgeDocument", id, { status });
  revalidatePath("/app/knowledge");
}

// --- Settings ---------------------------------------------------------------------

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const timezone = z.string().refine((tz) => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}, "Unknown time zone (use e.g. Asia/Kolkata, America/New_York)");
const parse = <T extends z.ZodRawShape>(schema: z.ZodObject<T>, fd: FormData) =>
  schema.safeParse(Object.fromEntries(Object.keys(schema.shape).map((k) => [k, String(fd.get(k) ?? "").trim().slice(0, 4000)])));
const issues = (e: z.ZodError) => e.issues.map((i) => i.message).join(" · ");

const BusinessInput = z.object({
  businessName: z.string().trim().min(1, "Business name is required").max(120),
  followUpHours: z.coerce.number().int().min(1).max(168),
  defaultCountry: z.string().regex(/^\+\d{1,3}$/, "Default country code like +91 or +1"),
  timezone,
});

/** Business details shared by every agent (agents themselves are edited on the Agents page). */
export async function saveBusiness(_p: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireUser(MANAGERS);
  const parsed = parse(BusinessInput, fd);
  if (!parsed.success) return fail(issues(parsed.error));
  await user.db.settings.update({ where: { organizationId: user.orgId }, data: parsed.data });
  await prisma.organization.update({ where: { id: user.orgId }, data: { name: parsed.data.businessName } });
  await audit(user.orgId, user.id, "settings.business");
  revalidatePath("/app/settings");
  revalidatePath("/app", "layout");
  return ok("Business details saved. Press “Activate / update all agents” on the Agents page to send the new name to your live agents.");
}

const RulesInput = z.object({
  callingStart: hhmm,
  callingEnd: hhmm,
  maxAttempts: z.coerce.number().int().min(1).max(10),
  retryGapMinutes: z.coerce.number().int().min(15).max(10_080),
  maxConcurrent: z.coerce.number().int().min(1).max(200),
  monthlyBudgetUsd: z.coerce.number().int().min(0).max(1_000_000),
});

export async function saveCallingRules(_p: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireUser(MANAGERS);
  // The provider-spend budget (USD) is a platform setting: customers spend from their prepaid wallet.
  if (!fd.has("monthlyBudgetUsd") || !(await isPlatformAdmin(user))) fd.set("monthlyBudgetUsd", String((await getSettings(user.orgId)).monthlyBudgetUsd));
  const parsed = parse(RulesInput, fd);
  if (!parsed.success) return fail(issues(parsed.error));
  await user.db.settings.update({ where: { organizationId: user.orgId }, data: { ...parsed.data, outboundEnabled: fd.get("outboundEnabled") === "on" } });
  await audit(user.orgId, user.id, "settings.rules");
  revalidatePath("/app/settings");
  revalidatePath("/app/campaigns");
  return ok("Calling rules saved.");
}

const IntegrationsInput = z.object({
  vapiApiKey: z.string().trim().max(200),
  vapiPublicKey: z.string().trim().max(80).regex(/^[\w-]*$/, "Vapi public key: letters, numbers and dashes"),
  vapiInboundUrl: z.string().trim().max(300).refine((u) => !u || /^https:\/\/[^\s]+$/.test(u), "Vapi inbound URL must start with https://"),
  twilioAccountSid: z.string().trim().max(60).refine((v) => !v || /^AC[0-9a-fA-F]{32}$/.test(v), "Twilio Account SID starts with AC followed by 32 characters"),
  twilioAuthToken: z.string().trim().max(100),
  dograhApiKey: z.string().trim().max(200),
  dograhBaseUrl: z.string().trim().url().max(200).refine((u) => /^https:\/\//.test(u) || /^http:\/\/localhost/.test(u), "Dograh base URL must start with https://"),
  dograhInboundUrl: z.string().trim().url().max(300).refine((u) => /^https:\/\//.test(u), "Dograh inbound URL must start with https://"),
  dograhTelephonyConfigId: z.string().trim().regex(/^\d{0,9}$/, "Telephony configuration id: a number"),
  dograhFromNumberId: z.string().trim().regex(/^\d{0,9}$/, "From-number id: a number"),
  providerOrder: z.enum(["vapi,dograh", "dograh,vapi", "vapi", "dograh"]),
});

/**
 * Provider keys (owner/admin only). Secret fields are write-only: an empty field keeps the saved key,
 * "-" removes it. Keys are encrypted before they are stored and never sent back to the browser.
 */
export async function saveIntegrations(_p: ActionState, fd: FormData): Promise<ActionState> {
  // Provider keys belong to the platform (white-label): only the platform owner saves them.
  const user = await requirePlatformAdmin();
  const parsed = parse(IntegrationsInput, fd);
  if (!parsed.success) return fail(issues(parsed.error));
  const d = parsed.data;
  const secret = (v: string) => (v === "-" ? null : v ? encrypt(v) : undefined);
  await user.db.settings.update({
    where: { organizationId: user.orgId },
    data: {
      vapiApiKeyEnc: secret(d.vapiApiKey),
      twilioAuthTokenEnc: secret(d.twilioAuthToken),
      dograhApiKeyEnc: secret(d.dograhApiKey),
      vapiPublicKey: d.vapiPublicKey || null,
      vapiInboundUrl: d.vapiInboundUrl || null,
      twilioAccountSid: d.twilioAccountSid || null,
      dograhBaseUrl: d.dograhBaseUrl.replace(/\/$/, ""),
      dograhInboundUrl: d.dograhInboundUrl,
      dograhTelephonyConfigId: d.dograhTelephonyConfigId ? Number(d.dograhTelephonyConfigId) : null,
      dograhFromNumberId: d.dograhFromNumberId ? Number(d.dograhFromNumberId) : null,
      providerOrder: d.providerOrder,
      inboundRouter: fd.get("inboundRouter") === "on",
    },
  });
  await audit(user.orgId, user.id, "settings.integrations", undefined, undefined, {
    changed: ["vapiApiKey", "twilioAuthToken", "dograhApiKey"].filter((k) => (d as Record<string, string>)[k]),
  });
  revalidatePath("/app/settings");
  return ok("Integrations saved. Keys are stored encrypted.");
}

export type SyncState = { ok?: string; error?: string; log?: string[]; at?: number } | undefined;

/** "Connect / update Vapi": builds this account's tools, one assistant per agent, and its phone numbers in its Vapi account. */
export async function connectVapi(): Promise<SyncState> {
  const user = await requireUser(ADMINS);
  try {
    await requireEntitlement(user.orgId);
    const log = await syncVapi((await loadOrg(user.orgId))!);
    await audit(user.orgId, user.id, "vapi.sync");
    revalidatePath("/app/settings");
    revalidatePath("/app/agents");
    if (!(await isPlatformAdmin(user))) return { ok: "Your agents are live.", log: customerSyncLog(log), at: Date.now() };
    return { ok: "Vapi is connected.", log, at: Date.now() };
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Could not connect Vapi.";
    if (!(await isPlatformAdmin(user))) {
      console.warn("[agents activate]", user.orgId, msg);
      await logOps("sync", msg, { orgId: user.orgId });
      return { error: customerMessage(msg, "Your agents could not be activated right now. Please try again in a minute or contact support."), at: Date.now() };
    }
    return { error: msg, at: Date.now() };
  }
}

/** New webhook secret (old one stops working at once): use after a leak, then press Connect again. */
export async function rotateWebhookSecret() {
  const user = await requirePlatformAdmin();
  await user.db.settings.update({ where: { organizationId: user.orgId }, data: { webhookSecretEnc: encrypt(randomToken(32)) } });
  await audit(user.orgId, user.id, "settings.webhook_secret_rotated");
  revalidatePath("/app/settings");
}

/** "Use again": end a provider's rest early (after adding credits / fixing the key). */
export async function useProviderAgain(fd: FormData) {
  const user = await requirePlatformAdmin();
  const p = str(fd, "provider");
  if (p !== "vapi" && p !== "dograh") return;
  await clearRest((await loadOrg(user.orgId))!, p);
  await audit(user.orgId, user.id, "provider.reset", "Provider", p);
  revalidatePath("/app/settings");
  revalidatePath("/app/campaigns");
}

// --- Users ----------------------------------------------------------------------------

export async function createUser(_p: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireUser(ADMINS);
  const db = user.db;
  const mail = str(fd, "email", 160).toLowerCase();
  const name = str(fd, "name", 120);
  const password = String(fd.get("password") ?? "");
  const role = ROLES.find((r) => r === str(fd, "role"));
  if (!name || !email.safeParse(mail).success) return fail("Enter a name and a valid email.");
  const problem = passwordProblem(password);
  if (problem) return fail(problem);
  if (!role) return fail("Choose a role.");
  // E-mail addresses are unique across all accounts (one login = one workspace).
  if (await prisma.user.findUnique({ where: { email: mail }, select: { id: true } })) return fail("A user with this email already exists.");
  const ent = await orgEntitlement(user.orgId);
  if (!ent.active) return fail(ent.message ?? "Choose a plan to add team members.");
  if (!withinLimit(ent.limits.users, await db.user.count({ where: { active: true } }))) return fail(`Your plan includes ${ent.limits.users} team member(s). Upgrade in Billing to add more.`);
  const created = await db.user.create({ data: { email: mail, name, role, passwordHash: await hashPassword(password) } as never });
  await audit(user.orgId, user.id, "user.create", "User", created.id, { role });
  revalidatePath("/app/users");
  return ok(`Created ${name}. Share the temporary password with them securely; they can change it in My account.`);
}

export async function setUserRole(fd: FormData) {
  const admin = await requireUser(ADMINS);
  const db = admin.db;
  const id = idOf(fd);
  const role = ROLES.find((r) => r === str(fd, "role"));
  if (!role || id === admin.id) return;
  await db.user.update({ where: { id }, data: { role, sessionVersion: { increment: 1 } } });
  await audit(admin.orgId, admin.id, "user.role", "User", id, { role });
  revalidatePath("/app/users");
}

export async function toggleUser(fd: FormData) {
  const user = await requireUser(ADMINS);
  const db = user.db;
  const id = idOf(fd);
  if (id === user.id) return; // never lock yourself out
  const target = await db.user.findUniqueOrThrow({ where: { id } });
  await db.user.update({ where: { id }, data: { active: !target.active, sessionVersion: { increment: 1 } } });
  await audit(user.orgId, user.id, target.active ? "user.deactivate" : "user.activate", "User", id);
  revalidatePath("/app/users");
}

/** Owner/admin sets a new temporary password for a team member (e.g. forgot password, no e-mail set up). */
export async function setMemberPassword(_p: ActionState, fd: FormData): Promise<ActionState> {
  const admin = await requireUser(ADMINS);
  const id = idOf(fd);
  const password = String(fd.get("password") ?? "");
  const problem = passwordProblem(password);
  if (problem) return fail(problem);
  if (id === admin.id) return fail("Change your own password in My account.");
  await admin.db.user.update({ where: { id }, data: { passwordHash: await hashPassword(password), sessionVersion: { increment: 1 } } });
  await audit(admin.orgId, admin.id, "user.password_set", "User", id);
  return ok("New password set. The member was signed out everywhere.");
}

// --- My account ---------------------------------------------------------------------

export async function changeOwnPassword(_p: ActionState, fd: FormData): Promise<ActionState> {
  const me = await requireUser();
  const db = me.db;
  const since = new Date(Date.now() - 15 * 60_000);
  const limit = hit(`pwchange:${me.id}`, 5, 15 * 60_000);
  const recentFailures = await prisma.auditLog.count({
    where: { action: "password_change.failed", userId: me.id, at: { gte: since } },
  });
  if (!limit.ok || recentFailures >= 5) {
    return fail("Too many attempts. Try again in 15 minutes.");
  }
  const current = String(fd.get("current") ?? "");
  const next = String(fd.get("next") ?? "");
  const confirm = String(fd.get("confirm") ?? "");
  const user = await db.user.findUniqueOrThrow({ where: { id: me.id } });
  if (!(await verifyPassword(current, user.passwordHash))) {
    await audit(me.orgId, me.id, "password_change.failed", "User", me.id);
    return fail("Current password is wrong.");
  }
  const problem = passwordProblem(next);
  if (problem) return fail(problem);
  if (next !== confirm) return fail("The new passwords do not match.");
  if (next === current) return fail("Choose a password you have not used here.");
  // New password → every other signed-in browser is signed out; this one gets a fresh session.
  const updated = await db.user.update({ where: { id: me.id }, data: { passwordHash: await hashPassword(next), sessionVersion: { increment: 1 } } });
  await reissueSession({ ...updated, organizationId: me.orgId });
  await audit(me.orgId, me.id, "user.password_changed", "User", me.id);
  return ok("Password changed. Other devices were signed out.");
}

async function reissueSession(u: { id: number; organizationId: number; role: RoleValue; name: string; sessionVersion: number }) {
  const token = await signSession({ sub: String(u.id), org: u.organizationId, role: u.role, name: u.name, v: u.sessionVersion });
  (await cookies()).set(SESSION_COOKIE, token, sessionCookieOptions);
}

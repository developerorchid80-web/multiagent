import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import ExcelJS from "exceljs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/lib/db";
import { emitEvent } from "../src/lib/automation/events";
import { __setDeliveryOverridesForTests, processAutomationQueue } from "../src/lib/automation/deliver";
import { createExportJob, readExportFile, runPendingExports } from "../src/lib/exports/jobs";
import { exportRows } from "../src/lib/exports/rows";
import { sealConfig } from "../src/lib/integrations/config";
import { listIntegrations, saveWebhookIntegration } from "../src/lib/integrations/store";
import { verifySignature } from "../src/lib/integrations/webhook";
import { forOrg } from "../src/lib/tenant";

/**
 * Real-database test (runs only when TEST_DATABASE_URL is set): outbox → signed delivery to a local HTTP
 * server, idempotency, retry scheduling on failure, and an Excel export that another workspace cannot read.
 */
const run = Boolean(process.env.TEST_DATABASE_URL);

describe.skipIf(!run)("automation and exports on a real database", () => {
  const orgIds: number[] = [];
  let server: Server;
  let url = "";
  let mode: "ok" | "fail" = "ok";
  const received: { headers: Record<string, string | string[] | undefined>; body: string }[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        received.push({ headers: req.headers, body });
        res.statusCode = mode === "ok" ? 200 : 503;
        res.end("ok");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
    // The local server is http on 127.0.0.1: allowed only through the test-only switch.
    __setDeliveryOverridesForTests({ allowPrivate: true });
  });

  afterAll(async () => {
    __setDeliveryOverridesForTests({ allowPrivate: false });
    server?.close();
    if (orgIds.length) await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.$disconnect();
  });

  async function makeOrg(name: string) {
    const o = await prisma.organization.create({ data: { name, publicKey: `${name.replace(/\W/g, "")}${Date.now()}`.padEnd(20, "x").slice(0, 40) } });
    orgIds.push(o.id);
    return { id: o.id, db: forOrg(o.id) };
  }

  it("rejects unsafe URLs at save and never returns secrets in listings", async () => {
    const org = await makeOrg("AutoA");
    await expect(saveWebhookIntegration(org, { name: "x", url: "http://example.com/h", events: ["call.completed"], active: true })).rejects.toThrow(/https/);
    await expect(saveWebhookIntegration(org, { name: "x", url: "https://169.254.169.254/latest", events: ["call.completed"], active: true })).rejects.toThrow(/public/);
    const saved = await saveWebhookIntegration(org, { name: "n8n", url: "https://n8n.example.com/webhook/abc", events: ["call.completed"], active: true });
    expect(saved.secret).toMatch(/^[\w-]{40,}$/);
    const again = await saveWebhookIntegration(org, { id: saved.id, name: "n8n renamed", url: "https://n8n.example.com/webhook/abc", events: ["call.completed"], active: true });
    expect(again.secret).toBeUndefined();
    const views = await listIntegrations(org.db);
    expect(JSON.stringify(views)).not.toContain(saved.secret!);
    expect(views[0]).toMatchObject({ name: "n8n renamed", target: "n8n.example.com/•••", webhook: { secretSet: true } });
  });

  it("queues each event once, delivers it signed, and retries failures with back-off", async () => {
    const org = await makeOrg("AutoB");
    const secret = "test-secret-1234567890";
    const integ = await org.db.integration.create({
      data: { type: "n8n", name: "local", events: ["lead.qualified", "call.completed"], active: true, mapping: {}, configEnc: sealConfig({ kind: "webhook", url, secret }) } as never,
    });
    // Same idempotency key twice → one row.
    expect(await emitEvent(org, "lead.qualified", { callId: 1, leadStatus: "hot" }, "call-1")).toBe(1);
    expect(await emitEvent(org, "lead.qualified", { callId: 1, leadStatus: "hot" }, "call-1")).toBe(0);
    // Not subscribed → nothing queued.
    expect(await emitEvent(org, "export.requested", { exportId: "x" }, "e-1")).toBe(0);

    mode = "ok";
    received.length = 0;
    await processAutomationQueue(50);
    const mine = received.filter((r) => r.headers["x-multivoice-delivery"] === "lead.qualified:call-1");
    expect(mine).toHaveLength(1);
    const h = mine[0].headers;
    expect(h["x-multivoice-event"]).toBe("lead.qualified");
    expect(verifySignature(secret, String(h["x-multivoice-timestamp"]), mine[0].body, String(h["x-multivoice-signature"]))).toBe(true);
    expect(JSON.parse(mine[0].body)).toMatchObject({ event: "lead.qualified", data: { callId: 1, leadStatus: "hot" } });
    const ok = await org.db.automationLog.findFirst({ where: { integrationId: integ.id } });
    expect(ok).toMatchObject({ status: "success", attempts: 1, responseCode: 200 });
    // Processing again sends nothing new.
    await processAutomationQueue(50);
    expect(received.filter((r) => r.headers["x-multivoice-delivery"] === "lead.qualified:call-1")).toHaveLength(1);

    mode = "fail";
    await emitEvent(org, "call.completed", { callId: 2 }, "call-2");
    const before = Date.now();
    // The queue is global and oldest-first: rows left by other test files on the same database come first.
    // (The test database must run in UTC, like Supabase: the queue's nextAttemptAt uses the database clock.)
    await processAutomationQueue(200);
    const failed = await org.db.automationLog.findFirst({ where: { integrationId: integ.id, event: "call.completed" } });
    expect(failed).toMatchObject({ status: "retrying", attempts: 1, responseCode: 503 });
    expect(failed!.nextAttemptAt.getTime() - before).toBeGreaterThanOrEqual(55_000);
    const i = await org.db.integration.findUnique({ where: { id: integ.id } });
    expect(i?.lastError).toMatch(/503/);
  });

  it("exports analysed calls to Excel, readable only by the same workspace", async () => {
    const a = await makeOrg("AutoC");
    const b = await makeOrg("AutoD");
    const q = await a.db.questionnaire.create({ data: { name: "Buyer", fields: { create: [{ key: "budget", label: "Budget", prompt: "What is your budget?", type: "short_text", position: 0, organizationId: a.id }] } } as never, include: { fields: true } });
    const contact = await a.db.contact.create({ data: { phone: "+919800011111", name: "Asha" } as never });
    const call = await a.db.call.create({ data: { direction: "INBOUND", contactId: contact.id, status: "ended", endedAt: new Date(), recordingUrl: "https://storage.example.com/r.wav" } as never });
    await a.db.callAnalysis.create({ data: { callId: call.id, questionnaireId: q.id, status: "analyzed", leadStatus: "hot", leadScore: 80, summary: "Wants a 2 BHK" } as never });
    await a.db.extractedAnswer.create({ data: { callId: call.id, contactId: contact.id, questionnaireId: q.id, fieldId: q.fields[0].id, fieldKey: "budget", originalText: "around 80 lakh", normalizedValue: "80 lakh", confidence: 0.9, status: "verified", source: "live" } as never });

    const { columns, rows } = await exportRows(a.db, {});
    expect(columns.map((c) => c.key)).toContain("q_budget");
    expect(rows[0]).toMatchObject({ call_id: call.id, customer_name: "Asha", lead_status: "hot", lead_score: 80, verification: "verified", q_budget: "80 lakh" });
    expect(String(rows[0].recording)).toMatch(new RegExp(`/api/recordings/${call.id}$`));
    expect((await exportRows(b.db, {})).rows).toHaveLength(0);

    const job = await createExportJob(a, 1, { format: "xlsx", report: "qa", filters: { leadStatus: "hot" } });
    for (let i = 0; i < 20; i++) {
      await runPendingExports(5);
      const j = await a.db.exportJob.findUnique({ where: { id: job.id }, select: { status: true } });
      if (j?.status === "done") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const file = await readExportFile(a.db, job.id);
    expect(file?.fileName).toMatch(/^multivoice-export-\d{8}-\d{4}\.xlsx$/);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(file!.data as unknown as ArrayBuffer);
    expect(wb.getWorksheet("Records")!.getRow(2).getCell(1).value).toBe(call.id);
    expect(wb.getWorksheet("Answers")!.rowCount).toBe(2);
    // Another workspace cannot read it, even with the id.
    expect(await readExportFile(b.db, job.id)).toBeNull();
    await expect(createExportJob(b, 1, { format: "csv", report: "records", filters: {} })).rejects.toThrow(/No conversations/);
  });
});

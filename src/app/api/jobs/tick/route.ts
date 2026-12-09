import { timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { processAutomationQueue } from "@/lib/automation/deliver";
import { chargeUnbilledCalls } from "@/lib/wallet";
import { expirePackages } from "@/lib/billing/engine";
import { applyRetention } from "@/lib/automation/retention";
import { expireExports, runPendingExports } from "@/lib/exports/jobs";
import { badSecret, blocked, requestIp } from "@/lib/rate-limit";
import { prisma } from "@/lib/db";
import { analyzeCall } from "@/lib/intel/analyze";
import { loadOrg } from "@/lib/org";
import { logOps, pruneOps } from "@/lib/ops";

/** Post-call analysis normally runs right after the end-of-call webhook; this catches any that did not finish. */
async function analyzeLeftovers(limit = 10) {
  const rows = await prisma.callAnalysis.findMany({
    where: { status: { in: ["live", "analyzing", "failed"] }, call: { endedAt: { not: null, lt: new Date(Date.now() - 2 * 60_000) } }, updatedAt: { gt: new Date(Date.now() - 2 * 86_400_000) } },
    select: { callId: true, organizationId: true },
    orderBy: { updatedAt: "asc" },
    take: limit,
  });
  let done = 0;
  for (const r of rows) {
    const org = await loadOrg(r.organizationId);
    if (!org) continue;
    try {
      await analyzeCall(org, r.callId);
      done++;
    } catch (e) {
      console.error("[jobs] analysis", r.callId, e instanceof Error ? e.message : e);
      await logOps("analysis", e, { orgId: r.organizationId, callId: r.callId });
    }
  }
  return done;
}

/**
 * Background jobs heartbeat: n8n / webhook / Google Sheets deliveries and retries, Excel / CSV exports,
 * expiring old export files and the data-retention clean-up. Called with `Authorization: Bearer CRON_SECRET`
 * by Vercel Cron (daily on Hobby plans) or any external scheduler (e.g. every minute; see docs/INTEGRATIONS.md).
 */
export const dynamic = "force-dynamic";
export const maxDuration = 60;

function authorized(req: NextRequest) {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret || secret.length < 16) return false;
  const got = Buffer.from((req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, ""));
  const want = Buffer.from(secret);
  return got.length === want.length && timingSafeEqual(got, want);
}

async function tick(req: NextRequest) {
  const ip = requestIp(req.headers);
  if (blocked(ip)) return NextResponse.json({ error: "Too many requests" }, { status: 429 });
  if (!authorized(req)) {
    badSecret(ip);
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const analyzed = await analyzeLeftovers();
  const automation = await processAutomationQueue(100);
  const exportsBuilt = await runPendingExports(5);
  const exportsExpired = await expireExports();
  const retention = await applyRetention();
  // Calls that ended but were never charged (lost webhook): charge them from the provider's record.
  const charged = await chargeUnbilledCalls(50).catch(() => 0);
  // Minute packages past their validity expire; auto-renewing ones are renewed from the wallet.
  const packages = await expirePackages().catch(() => ({ expired: 0, renewed: 0, failedRenewals: 0 }));
  await pruneOps(30);
  return NextResponse.json({ analyzed, deliveries: automation.processed, exportsBuilt, exportsExpired, retentionCalls: retention.calls, charged, packages });
}

export const GET = tick;
export const POST = tick;

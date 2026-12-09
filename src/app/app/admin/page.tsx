import type { Metadata } from "next";
import Link from "@/components/PortalLink";
import { Activity, AlertTriangle, BarChart3, Building2, Clock, HeartPulse, Inbox, IndianRupee, LogIn, Megaphone, Package, PhoneCall, PhoneOff, Receipt, ShieldAlert, Store, TrendingUp, UserCheck, Wallet } from "lucide-react";
import { callsPerDay, parseRange, platformTotals } from "@/lib/manage-queries";
import { RangeFilter } from "../_components/RangeFilter";
import { getLoginMetrics } from "@/lib/admin/login-metrics";
import { activeRatio, failedLoginsElevated } from "@/lib/admin/login-math";
import { platformOverview } from "@/lib/admin/queries";
import { requirePlatformAdmin } from "@/lib/auth/platform";
import { prisma } from "@/lib/db";
import { formatDateTime } from "@/lib/util";
import { formatPaise } from "@/lib/wallet-math";
import { Badge, Card, CardHeader, Empty, PageTitle, Stat } from "../_components/ui";
import { KIND } from "./kinds";

export const metadata: Metadata = { title: "Admin console" };
export const dynamic = "force-dynamic";

const usd = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Platform owner overview: money in (recharges), money earned (call charges), provider cost and margin. */
export default async function AdminOverview({ searchParams }: { searchParams: Promise<{ range?: string; from?: string; to?: string }> }) {
  await requirePlatformAdmin();
  const sp = await searchParams;
  const range = parseRange(sp);
  const [d, lm, openTickets, tot, trend, voiceAccounts, llmProviders] = await Promise.all([
    platformOverview(), getLoginMetrics(), prisma.supportTicket.count({ where: { status: "open" } }),
    platformTotals(range), callsPerDay(range),
    prisma.providerAccount.groupBy({ by: ["status"], where: { active: true }, _count: { _all: true } }),
    prisma.llmProvider.groupBy({ by: ["status"], where: { active: true }, _count: { _all: true } }),
  ]);
  const vaCount = (s: string) => voiceAccounts.find((v) => v.status === s)?._count._all ?? 0;
  const llmErr = llmProviders.find((v) => v.status === "error")?._count._all ?? 0;
  const peak = Math.max(1, ...trend.map((t) => t.calls));
  const n = (v: number) => v.toLocaleString("en-IN");
  const failedHigh = failedLoginsElevated(lm.failedLogins24h, lm.logins24h);
  const month = d.since.toLocaleDateString("en-IN", { month: "long", year: "numeric", timeZone: "Asia/Kolkata" });

  return (
    <>
      <PageTitle eyebrow="Platform" title="Admin console" sub={`Your SaaS business at a glance — ${month}. Customers never see providers, keys or these numbers.`}>
        <Link href="/app/admin/workspaces" className="btn btn-sm"><Building2 size={15} /> Workspaces</Link>
        <Link href="/app/admin/pricing" className="btn btn-ghost btn-sm"><IndianRupee size={15} /> Pricing</Link>
        <Link href="/app/admin/support?status=open" className="btn btn-ghost btn-sm" title="Open support tickets"><Inbox size={15} /> Open support tickets {openTickets > 0 ? <Badge tone="amber">{n(openTickets)}</Badge> : <span className="text-muted">0</span>}</Link>
      </PageTitle>

      <section aria-labelledby="platform-totals" className="mb-8">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <h2 id="platform-totals" className="text-lg font-bold">Platform · {range.label}</h2>
          <RangeFilter path="/app/admin" current={range.key} from={sp.from} to={sp.to} />
        </div>
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          <Stat label="Merchants" value={n(tot.merchants)} hint={`${n(tot.subMerchants)} sub-merchants`} icon={Store} />
          <Stat label="Active users" value={n(tot.activeUsers)} hint={`signed in · ${n(tot.agents)} voice agents`} icon={UserCheck} />
          <Stat label="Calls" value={n(tot.calls)} hint={`${n(tot.talkMinutes)} talk min · ${n(tot.billedMinutes)} billed min`} icon={PhoneCall} />
          <Stat label="Failed calls" value={n(tot.failedCalls)} hint={tot.calls ? `${Math.round((tot.failedCalls / tot.calls) * 100)}% of calls` : "—"} icon={PhoneOff} alert={tot.calls > 10 && tot.failedCalls / tot.calls > 0.25} />
          <Stat label="Revenue" value={formatPaise(tot.revenuePaise)} hint={`calls + packages · provider cost ${usd(tot.providerCostCents)}`} icon={IndianRupee} />
          <Stat label="Package sales" value={n(tot.packageSales)} hint={formatPaise(tot.packageSalesPaise)} icon={Package} />
          <Stat label="Outstanding balance" value={formatPaise(tot.outstandingPaise)} hint={`${n(tot.outstandingAccounts)} workspaces below zero`} icon={Wallet} alert={tot.outstandingPaise > 0} />
          <Stat label="Active campaigns" value={n(tot.activeCampaigns)} hint="workspaces with auto-dialing on" icon={Megaphone} />
        </div>
        <div className="mt-4 grid grid-cols-1 gap-4 xl:grid-cols-3">
          <Card className="xl:col-span-2">
            <CardHeader title="Calls per day" sub="Bars = calls; label = billed minutes" icon={BarChart3} />
            {trend.length ? (
              <div className="flex h-40 items-end gap-1" role="img" aria-label="Calls per day">
                {trend.map((t) => (
                  <div key={t.day} className="group relative flex-1" title={`${t.day}: ${t.calls} calls, ${t.minutes} min`}>
                    <div className="rounded-t bg-primary/80 transition-colors group-hover:bg-primary" style={{ height: `${Math.max(3, (t.calls / peak) * 150)}px` }} />
                  </div>
                ))}
              </div>
            ) : <Empty>No calls in this period.</Empty>}
          </Card>
          <Card>
            <CardHeader title="System health" sub="Live checks" icon={HeartPulse} />
            <ul className="space-y-2 text-sm">
              <li className="flex justify-between"><span>Voice accounts</span><span>{vaCount("ok")} ok{vaCount("error") ? <> · <Badge tone="red">{vaCount("error")} error</Badge></> : ""}{vaCount("untested") ? ` · ${vaCount("untested")} untested` : ""}</span></li>
              <li className="flex justify-between"><span>AI providers</span><span>{llmErr ? <Badge tone="red">{llmErr} error</Badge> : <Badge tone="green">ok</Badge>}</span></li>
              <li className="flex justify-between"><span>Backend errors</span><span>{tot.backendErrors ? <Link href="/app/admin/health" className="text-primary hover:underline">{n(tot.backendErrors)}</Link> : <Badge tone="green">none</Badge>}</span></li>
              <li className="flex justify-between"><span>Calls via managed accounts</span><span className="digits">{n(tot.providerAccountCalls)}</span></li>
              <li className="flex justify-between"><span>API tokens used</span><span className="digits">{n(tot.apiTokensUsed)}</span></li>
              <li className="flex justify-between"><span>Live demo sessions</span><span className="digits">{n(tot.demoSessions)}</span></li>
            </ul>
          </Card>
        </div>
      </section>

      <h2 className="mb-3 text-lg font-bold">This month</h2>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Stat label="Workspaces" value={d.workspaces} hint={`${d.activeWorkspaces} active`} icon={Building2} />
        <Stat label="Recharges this month" value={formatPaise(d.rechargeMonthPaise)} hint={`${d.rechargeMonthCount} payments · ${formatPaise(d.rechargeAllPaise)} all time`} icon={Wallet} />
        <Stat label="Call revenue this month" value={formatPaise(d.chargesMonthPaise)} hint={`${d.billedMinutesMonth.toLocaleString("en-IN")} billed min · ${d.billedCallsMonth} calls`} icon={Receipt} />
        <Stat label="Wallet float" value={formatPaise(d.floatPaise)} hint="Prepaid money not yet used by customers" icon={Clock} />
      </div>

      <Card className="mt-5">
        <CardHeader title="Margin this month" sub="Call revenue minus what the voice platform charged for those calls" icon={TrendingUp} />
        <div className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-3">
          <div className="soft rounded-xl p-4"><p className="text-muted">Call revenue</p><p className="digits mt-1 text-xl">{formatPaise(d.chargesMonthPaise)}</p></div>
          <div className="soft rounded-xl p-4">
            <p className="text-muted">Provider cost</p>
            <p className="digits mt-1 text-xl">{usd(d.providerCostUsdCents)}</p>
            <p className="mt-1 text-xs text-muted">≈ {formatPaise(d.providerCostPaise)} at ₹{d.usdInr}/USD (set USD_INR_RATE)</p>
          </div>
          <div className="soft rounded-xl p-4">
            <p className="text-muted">Gross margin</p>
            <p className={`digits mt-1 text-xl ${d.marginPaise < 0 ? "text-failed" : ""}`}>{formatPaise(d.marginPaise)}</p>
            {d.chargesMonthPaise > 0 && <p className="mt-1 text-xs text-muted">{Math.round((d.marginPaise / d.chargesMonthPaise) * 100)}% of call revenue</p>}
          </div>
        </div>
        <p className="mt-3 text-xs text-muted">Provider cost is what Vapi reports per call (voice, AI model, telephony); carrier fees billed outside Vapi are not included.</p>
      </Card>

      <section className="mt-8" aria-labelledby="user-activity">
        <h2 id="user-activity" className="mb-3 text-lg font-bold">User activity &amp; logins</h2>
        {lm.unavailable && <p className="mb-3 text-sm text-muted">Sign-in numbers could not be loaded right now (logged in Support &amp; Health). Everything else on this page is current.</p>}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <Stat label="Active users (24h)" value={n(lm.active24h)} hint={`${n(lm.active7d)} in 7 days · ${n(lm.active30d)} in 30 days · ${n(lm.totalUsers)} users (${n(lm.activeAccounts)} enabled)`} icon={UserCheck} />
          <Stat label="Sign-ins (24h)" value={n(lm.logins24h)} hint={`${n(lm.loginsMonth)} this month`} icon={LogIn} />
          <Stat
            label="Failed sign-ins (24h)"
            value={n(lm.failedLogins24h)}
            hint={`${n(lm.failedLoginsMonth)} this month${lm.failedUnknown24h ? ` · ${n(lm.failedUnknown24h)} for unknown e-mails` : ""}${failedHigh ? " · unusually high" : ""}`}
            icon={ShieldAlert}
            alert={failedHigh}
          />
        </div>

        <Card className="mt-5">
          <CardHeader title="Most active workspaces (7 days)" sub="Counts only. No names, e-mails or IP addresses of people are shown" icon={Activity} />
          {lm.topWorkspaces.length ? (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[520px] text-sm">
                <thead>
                  <tr className="text-left text-xs text-muted">
                    <th className="py-2 pr-3 font-semibold">Workspace</th>
                    <th className="py-2 pr-3 font-semibold">Active users</th>
                    <th className="py-2 pr-3 text-right font-semibold">Sign-ins</th>
                    <th className="py-2 text-right font-semibold">Failed</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {lm.topWorkspaces.map((w) => (
                    <tr key={w.orgId}>
                      <td className="max-w-[16rem] truncate py-2.5 pr-3"><Link href={`/app/admin/workspaces/${w.orgId}`} className="font-medium text-primary hover:underline">{w.orgName}</Link></td>
                      <td className="digits py-2.5 pr-3">{activeRatio(w.activeUsers7d, w.totalUsers)}</td>
                      <td className="digits py-2.5 pr-3 text-right">{n(w.loginCount7d)}</td>
                      <td className="py-2.5 text-right">
                        {failedLoginsElevated(w.failedLoginCount7d, w.loginCount7d) ? <Badge tone="red">{n(w.failedLoginCount7d)}</Badge> : <span className="digits">{n(w.failedLoginCount7d)}</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <Empty>No customer has signed in during the last 7 days.</Empty>}
        </Card>
      </section>

      <div className="mt-5 grid grid-cols-1 gap-5 xl:grid-cols-2">
        <Card>
          <CardHeader title="Low balance" sub={`Active workspaces under ${formatPaise(d.lowBalancePaise)}`} icon={AlertTriangle} />
          {d.lowBalance.length ? (
            <ul className="divide-y divide-line">
              {d.lowBalance.slice(0, 12).map((o) => (
                <li key={o.id} className="flex items-center justify-between gap-3 py-2.5 text-sm">
                  <Link href={`/app/admin/workspaces/${o.id}`} className="min-w-0 truncate font-medium text-primary hover:underline">{o.name}</Link>
                  <span className="flex shrink-0 items-center gap-2">
                    {o.walletPaise + o.creditLimitPaise <= 0 && <Badge tone="red">Empty</Badge>}
                    <span className="digits">{formatPaise(o.walletPaise)}</span>
                  </span>
                </li>
              ))}
            </ul>
          ) : <Empty>Every active workspace has enough balance.</Empty>}
        </Card>

        <Card>
          <CardHeader title="Latest wallet activity" sub="Recharges, call charges and adjustments across all workspaces" icon={Receipt} />
          {d.latest.length ? (
            <ul className="divide-y divide-line">
              {d.latest.map((t) => (
                <li key={t.id} className="flex items-center justify-between gap-3 py-2.5 text-sm">
                  <span className="min-w-0">
                    <Link href={`/app/admin/workspaces/${t.organization.id}`} className="block truncate font-medium text-primary hover:underline">{t.organization.name}</Link>
                    <span className="text-xs text-muted">{formatDateTime(t.createdAt, "Asia/Kolkata")}{t.note ? ` · ${t.note}` : ""}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-2">
                    <Badge tone={KIND[t.kind]?.tone ?? "grey"}>{KIND[t.kind]?.label ?? t.kind}</Badge>
                    <span className={`digits ${t.amountPaise < 0 ? "text-ink-2" : "text-emerald-700"}`}>{t.amountPaise > 0 ? "+" : ""}{formatPaise(t.amountPaise)}</span>
                  </span>
                </li>
              ))}
            </ul>
          ) : <Empty>No wallet activity yet.</Empty>}
        </Card>
      </div>
    </>
  );
}

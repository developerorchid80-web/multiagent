import type { Metadata } from "next";
import Link from "@/components/PortalLink";
import { Download, History, IndianRupee, PhoneCall, ShieldCheck, Timer, Wallet } from "lucide-react";
import { requireUser } from "@/lib/auth/guard";
import { isPlatformAdmin } from "@/lib/auth/platform";
import { razorpayReady } from "@/lib/billing/razorpay-orders";
import { prisma } from "@/lib/db";
import { ADMINS } from "@/lib/roles";
import { getSettings } from "@/lib/settings";
import { cn, formatDateTime } from "@/lib/util";
import { platformConfig, walletSummary } from "@/lib/wallet";
import { formatPaise } from "@/lib/wallet-math";
import { Badge, Card, CardHeader, Empty, PageTitle, Pager, Stat } from "../_components/ui";
import { RechargeBox } from "./RechargeBox";
import { BuyPackageForm } from "./PackagesCard";
import { Package as PackageIcon } from "lucide-react";
import { packageSummary } from "@/lib/billing/engine";
import { sellerOf } from "@/lib/billing/sellers";
import { TX_KIND, monthStart, txDescription } from "./tx";

export const metadata: Metadata = { title: "Wallet & Billing" };

const PAGE_SIZE = 25;

/**
 * Prepaid wallet: balance, per-minute rate, recharge (Razorpay), this month's usage and the full ledger.
 * Every member can see it; only the workspace owner can recharge.
 */
export default async function BillingPage({ searchParams }: { searchParams: Promise<{ page?: string }> }) {
  const user = await requireUser();
  const sp = await searchParams;
  const [s, wallet, cfg, platform] = await Promise.all([getSettings(user.orgId), walletSummary(user.orgId), platformConfig(), isPlatformAdmin(user)]);
  const canPay = ADMINS.includes(user.role);
  const ready = razorpayReady();
  // Always filtered by workspace explicitly (independent of the tenant extension's model list).
  const mine = { organizationId: user.orgId };

  const since = monthStart(s.timezone);
  const page = Math.max(1, Math.floor(Number(sp.page)) || 1);
  const [usage, billedCount, total, rows] = await Promise.all([
    prisma.walletTransaction.aggregate({ where: { ...mine, kind: { in: ["call", "resale"] }, createdAt: { gte: since } }, _sum: { amountPaise: true, billedSeconds: true } }),
    prisma.walletTransaction.count({ where: { ...mine, kind: { in: ["call", "resale"] }, amountPaise: { lt: 0 }, createdAt: { gte: since } } }),
    prisma.walletTransaction.count({ where: mine }),
    prisma.walletTransaction.findMany({ where: mine, orderBy: { createdAt: "desc" }, skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE }),
  ]);
  const seller = await sellerOf(user.orgId);
  const [pkgs, forSale, billingOrg] = await Promise.all([
    packageSummary(user.orgId),
    seller ? prisma.package.findMany({ where: { ownerOrgId: seller, active: true, deletedAt: null }, orderBy: { pricePaise: "asc" } }) : Promise.resolve([]),
    prisma.organization.findUnique({ where: { id: user.orgId }, select: { billingMode: true, packageOverage: true } }),
  ]);
  const packageMode = billingOrg?.billingMode === "package";
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const spentPaise = -(usage._sum.amountPaise ?? 0);
  const billedMinutes = Math.round((usage._sum.billedSeconds ?? 0) / 60);

  const balance = wallet?.balancePaise ?? 0;
  const state = !wallet ? null : wallet.unbilled ? { label: "Not billed", tone: "indigo" as const } : wallet.empty ? { label: "Empty — calls paused", tone: "red" as const } : wallet.low ? { label: "Low balance", tone: "amber" as const } : { label: "Active", tone: "green" as const };

  return (
    <>
      <PageTitle eyebrow="Admin" title="Wallet & Billing" sub="Prepaid calling: recharge your wallet and pay only for the minutes your AI agents talk. No subscription, no hidden fees." />

      <div className="mb-6 grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
        <Card>
          <CardHeader title="Wallet balance" icon={Wallet}>{state && <Badge tone={state.tone} dot>{state.label}</Badge>}</CardHeader>
          {wallet?.unbilled ? (
            <p className="text-sm text-muted">This is the platform owner&apos;s workspace: calls here are never charged.</p>
          ) : wallet ? (
            <>
              <p className={cn("digits text-[2.6rem] font-bold leading-none tracking-[-0.03em]", balance < 0 ? "text-failed" : "text-ink")}>{formatPaise(balance, { decimals: true })}</p>
              <dl className="mt-5 grid grid-cols-1 gap-4 text-sm sm:grid-cols-3">
                <div><dt className="text-muted">Call rate</dt><dd className="mt-1 text-base font-semibold text-ink">{formatPaise(wallet.ratePaisePerMin)} / min</dd></div>
                <div><dt className="text-muted">Talk time left</dt><dd className="mt-1 text-base font-semibold text-ink">{wallet.minutesLeft !== null ? `≈ ${wallet.minutesLeft.toLocaleString("en-IN")} min` : "—"}</dd></div>
                <div><dt className="text-muted">Billing step</dt><dd className="mt-1 text-base font-semibold text-ink">{wallet.stepSeconds >= 60 ? "Per started minute" : `Every ${wallet.stepSeconds} s`}</dd></div>
              </dl>
              {wallet.creditLimitPaise > 0 && <p className="mt-3 text-xs text-muted">Your workspace may go up to {formatPaise(wallet.creditLimitPaise)} below zero before calls pause.</p>}
              {wallet.empty && <p className="mt-4 rounded-lg bg-failed/12 px-4 py-3 text-sm font-medium text-failed">Calls, campaigns and test calls are paused until you recharge. Your data, contacts and settings are safe.</p>}
              {!wallet.empty && wallet.low && <p className="mt-4 rounded-lg bg-warning/12 px-4 py-3 text-sm font-medium text-ink">Your balance is below {formatPaise(wallet.lowBalancePaise)}. Recharge now so your agents keep calling.</p>}
            </>
          ) : null}
        </Card>
        <Card>
          <CardHeader title="How it works" icon={ShieldCheck} />
          <ul className="space-y-2.5 text-sm text-ink-2">
            <li className="flex gap-2"><IndianRupee size={16} className="mt-0.5 shrink-0 text-primary" /> Recharge any amount from {formatPaise(cfg.minRechargePaise)}; the balance never expires.</li>
            <li className="flex gap-2"><Timer size={16} className="mt-0.5 shrink-0 text-primary" /> Each answered call is charged when it ends, {wallet && wallet.stepSeconds >= 60 ? "per started minute" : "per second"}. Unanswered calls are free.</li>
            <li className="flex gap-2"><PhoneCall size={16} className="mt-0.5 shrink-0 text-primary" /> Inbound, outbound and browser test calls all use the same wallet.</li>
            <li className="flex gap-2"><ShieldCheck size={16} className="mt-0.5 shrink-0 text-primary" /> Pay with UPI, cards or netbanking. Card and UPI details stay with the payment provider.</li>
          </ul>
        </Card>
      </div>

      {wallet && !wallet.unbilled && (
        <Card className="mb-6">
          <CardHeader title="Recharge wallet" icon={IndianRupee} sub={cfg.gstPercent > 0 ? `GST ${cfg.gstPercent}% is added at checkout` : undefined} />
          {!canPay ? (
            <p className="text-sm text-muted">Only the workspace owner can recharge. Ask them to add money to the wallet.</p>
          ) : !ready ? (
            platform ? (
              <div className="rounded-lg border border-line bg-card px-4 py-3 text-sm text-ink-2">
                <b>Razorpay is not configured on the server.</b> Add <code>RAZORPAY_KEY_ID</code>, <code>RAZORPAY_KEY_SECRET</code> and <code>RAZORPAY_WEBHOOK_SECRET</code> to the server environment (Vercel → Settings → Environment Variables), then redeploy. See docs/BILLING.md.
              </div>
            ) : (
              <p className="rounded-lg border border-line bg-card px-4 py-3 text-sm text-ink-2">Online payment is being set up — please contact support to recharge your wallet.</p>
            )
          ) : (
            <RechargeBox minRupees={Math.ceil(cfg.minRechargePaise / 100)} gstPercent={cfg.gstPercent} ratePerMinRupees={(wallet.ratePaisePerMin) / 100} />
          )}
        </Card>
      )}

      {wallet && !wallet.unbilled && (pkgs.active.length > 0 || forSale.length > 0 || packageMode) && (
        <Card className="mb-6">
          <CardHeader title="Minute packages" sub={packageMode ? `Your calls use package minutes${billingOrg?.packageOverage ? ", then the wallet" : " only"}` : "Package minutes are used before your wallet balance"} icon={PackageIcon}>
            <Badge tone={packageMode ? "emerald" : "sky"}>{packageMode ? "Package billing" : "Per-minute billing"}</Badge>
          </CardHeader>
          {pkgs.active.length ? (
            <ul className="mb-4 space-y-3">
              {pkgs.active.map((p) => {
                const pct = p.minutesTotal ? Math.min(100, Math.round((p.minutesUsed / p.minutesTotal) * 100)) : 0;
                const days = Math.max(0, Math.ceil((p.expiresAt.getTime() - Date.now()) / 86_400_000));
                return (
                  <li key={p.id} className="text-sm">
                    <div className="flex flex-wrap justify-between gap-2">
                      <span className="font-semibold">{p.name}</span>
                      <span className="text-muted"><b className="digits text-ink">{p.minutesLeft.toLocaleString("en-IN")}</b> of {p.minutesTotal.toLocaleString("en-IN")} min left · expires in {days} day{days === 1 ? "" : "s"} ({formatDateTime(p.expiresAt, s.timezone).split(",")[0]}){p.autoRenew ? " · auto-renews" : ""}</span>
                    </div>
                    <div className="mt-1.5 h-2 rounded-full bg-subtle"><div className={cn("h-2 rounded-full", pct > 90 ? "bg-failed" : pct > 75 ? "bg-warning" : "bg-primary")} style={{ width: `${pct}%` }} /></div>
                  </li>
                );
              })}
            </ul>
          ) : <p className="mb-4 text-sm text-muted">{packageMode ? "No active package: calls are paused until a package is added." : "No active package."}</p>}
          {canPay && forSale.length > 0 && (
            <BuyPackageForm packages={forSale.map((p) => ({ id: p.id, label: `${p.name} — ${p.minutes.toLocaleString("en-IN")} min · ${formatPaise(p.pricePaise)} · ${p.validityDays} days` }))} />
          )}
        </Card>
      )}

      <div className="mb-6 grid grid-cols-1 gap-4 sm:grid-cols-3">
        <Stat label="Spent this month" value={formatPaise(spentPaise)} icon={IndianRupee} />
        <Stat label="Minutes billed this month" value={billedMinutes.toLocaleString("en-IN")} icon={Timer} />
        <Stat label="Calls charged this month" value={billedCount.toLocaleString("en-IN")} icon={PhoneCall} />
      </div>

      <Card flush>
        <div className="flex flex-wrap items-center justify-between gap-3 p-4 sm:p-5">
          <CardHeader title="Transaction history" icon={History} />
          {total > 0 && <a href="/app/billing/transactions.csv" download className="btn btn-ghost btn-sm"><Download size={15} /> Download CSV</a>}
        </div>
        {rows.length ? (
          <div className="scroll-thin overflow-x-auto">
            <table className="w-full min-w-[640px] text-sm">
              <thead>
                <tr className="border-y border-line text-left text-xs font-semibold uppercase tracking-wider text-muted">
                  <th className="px-4 py-2.5">Date</th>
                  <th className="px-4 py-2.5">Type</th>
                  <th className="px-4 py-2.5">Description</th>
                  <th className="px-4 py-2.5 text-right">Amount</th>
                  <th className="px-4 py-2.5 text-right">Balance after</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((t) => (
                  <tr key={t.id} className="border-b border-line last:border-0">
                    <td className="whitespace-nowrap px-4 py-2.5 text-muted">{formatDateTime(t.createdAt, s.timezone)}</td>
                    <td className="px-4 py-2.5">{TX_KIND[t.kind] ?? t.kind}</td>
                    <td className="px-4 py-2.5">
                      {t.kind === "call" && t.callId ? <Link href={`/app/calls/${t.callId}`} className="text-primary hover:underline">{txDescription(t)}</Link> : txDescription(t)}
                    </td>
                    <td className={cn("digits whitespace-nowrap px-4 py-2.5 text-right font-semibold", t.amountPaise >= 0 ? "text-connected" : "text-ink")}>
                      {t.amountPaise >= 0 ? "+" : ""}{formatPaise(t.amountPaise, { decimals: true })}
                    </td>
                    <td className="digits whitespace-nowrap px-4 py-2.5 text-right text-muted">{formatPaise(t.balanceAfterPaise, { decimals: true })}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="p-4 sm:p-5"><Empty>No wallet activity yet. Recharges and call charges appear here.</Empty></div>
        )}
        <Pager page={page} pages={pages} href={(p) => `/app/billing?page=${p}`} />
      </Card>
    </>
  );
}

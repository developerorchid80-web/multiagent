import type { Metadata } from "next";
import { notFound } from "next/navigation";
import Link from "@/components/PortalLink";
import { ArrowLeft, History, IndianRupee, Package, PhoneCall, Receipt, Settings2, ShieldAlert, Timer, Wallet } from "lucide-react";
import { prisma } from "@/lib/db";
import { AccessError, managedOrg, requireMerchantAdmin } from "@/lib/hierarchy";
import { levelOf } from "@/lib/hierarchy-rules";
import { billingDetail, parseRange } from "@/lib/manage-queries";
import { formatDateTime } from "@/lib/util";
import { formatPaise } from "@/lib/wallet-math";
import { Badge, Card, CardHeader, Empty, OutcomeBadge, PageTitle, Stat } from "../../_components/ui";
import { RangeFilter } from "../../_components/RangeFilter";
import { KIND } from "../../admin/kinds";
import { AssignPackageForm, BalanceForm, CancelPackageButton, DeleteOrgForm, OrgDetailsForm, StatusForm } from "../Forms";

export const metadata: Metadata = { title: "Manage workspace" };
export const dynamic = "force-dynamic";

/** One merchant / sub-merchant, as its Super Admin or merchant sees it. Access is checked on the server. */
export default async function ManagedOrgPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ range?: string; from?: string; to?: string }> }) {
  const me = await requireMerchantAdmin();
  const [{ id }, sp] = await Promise.all([params, searchParams]);
  let t;
  try {
    t = await managedOrg(me.actor, id);
  } catch (e) {
    if (e instanceof AccessError) notFound();
    throw e;
  }
  const range = parseRange(sp);
  const superAdmin = levelOf(me.actor) === "super_admin";
  const [d, sellable] = await Promise.all([
    billingDetail(t.id, range),
    // Packages this admin may give: its own (and, for the Super Admin, the merchant's own packages for its subs).
    prisma.package.findMany({ where: { deletedAt: null, active: true, ownerOrgId: { in: [me.orgId, ...(superAdmin && t.parentId ? [t.parentId] : [])] } }, orderBy: { pricePaise: "asc" } }),
  ]);
  const n = (v: number) => v.toLocaleString("en-IN");

  return (
    <>
      <Link href="/app/manage" className="mb-3 inline-flex items-center gap-1.5 text-sm text-muted hover:text-ink"><ArrowLeft size={15} /> All workspaces</Link>
      <PageTitle eyebrow={d.org.kind === "merchant" ? "Merchant" : "Sub-merchant"} title={d.org.name} sub={`${d.org.parent ? `Under ${d.org.parent.name} · ` : ""}${d.org._count.users} users · ${d.org._count.agents} agents${d.org.kind === "merchant" ? ` · ${d.org._count.children} sub-merchants` : ""}`}>
        {!d.org.active && <Badge tone="red">Suspended</Badge>}
        <StatusForm orgId={t.id} active={d.org.active} />
        {superAdmin && <Link href={`/app/admin/workspaces/${t.id}`} className="btn btn-ghost btn-sm"><Settings2 size={15} /> Numbers & agents</Link>}
      </PageTitle>

      <div className="mb-4"><RangeFilter path={`/app/manage/${t.id}`} current={range.key} from={sp.from} to={sp.to} /></div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Stat label="Balance" value={formatPaise(d.org.walletPaise)} hint={d.org.creditLimitPaise > 0 ? `Credit limit ${formatPaise(d.org.creditLimitPaise)}` : "Prepaid"} icon={Wallet} alert={d.org.walletPaise < 0} />
        <Stat label="Price per minute" value={formatPaise(d.rate)} hint={d.org.billingMode === "package" ? `Package billing${d.org.packageOverage ? " + overage" : ""}` : "Per-minute billing"} icon={IndianRupee} />
        <Stat label="Package minutes left" value={n(d.packages.minutesLeft)} hint={d.packages.nextExpiry ? `of ${n(d.packages.minutesTotal)} · expires ${d.packages.nextExpiry.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" })}` : `${n(d.purchasedMinutes)} bought in total`} icon={Timer} />
        <Stat label={`Calls · ${range.label}`} value={n(d.usage.calls)} hint={`${n(d.usage.billedMinutes)} billed min · ${formatPaise(d.usage.billedPaise)} · ${d.usage.failed} failed`} icon={PhoneCall} />
      </div>

      <div className="mt-5 grid grid-cols-1 gap-5 xl:grid-cols-2">
        <Card>
          <CardHeader title="Billing settings" sub="Prices are always enforced on the server" icon={Settings2} />
          <OrgDetailsForm org={d.org} superAdmin={superAdmin} />
        </Card>
        <div className="space-y-5">
          <Card>
            <CardHeader title="Add or deduct balance" sub="Every change is a permanent ledger entry with your name and reason" icon={Wallet} />
            <BalanceForm orgId={t.id} />
          </Card>
          <Card>
            <CardHeader title="Assign a package" sub="Minutes are used before the wallet; packages expire on their date" icon={Package} />
            <AssignPackageForm orgId={t.id} packages={sellable.map((p) => ({ id: p.id, label: `${p.name} — ${n(p.minutes)} min · ${formatPaise(p.pricePaise)} · ${p.validityDays} days` }))} />
          </Card>
        </div>
      </div>

      <Card className="mt-5">
        <CardHeader title="Packages" sub="Active and past packages of this workspace" icon={Timer} />
        {d.packageHistory.length ? (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] text-sm">
              <thead><tr className="text-left text-xs text-muted"><th className="py-2 pr-3">Package</th><th className="py-2 pr-3">Status</th><th className="py-2 pr-3 text-right">Used / total</th><th className="py-2 pr-3">Expires</th><th className="py-2 pr-3">Paid</th><th className="py-2" /></tr></thead>
              <tbody className="divide-y divide-line">
                {d.packageHistory.map((p) => (
                  <tr key={p.id}>
                    <td className="py-2.5 pr-3 font-medium">{p.name}<span className="block text-xs text-muted">{formatPaise(p.pricePaise)}{p.autoRenew ? " · auto-renews" : ""}</span></td>
                    <td className="py-2.5 pr-3"><Badge tone={p.status === "active" ? "green" : p.status === "exhausted" ? "amber" : "grey"}>{p.status}</Badge></td>
                    <td className="digits py-2.5 pr-3 text-right">{n(Math.ceil(p.secondsUsed / 60))} / {n(Math.floor(p.secondsTotal / 60))} min</td>
                    <td className="py-2.5 pr-3">{formatDateTime(p.expiresAt, "Asia/Kolkata")}</td>
                    <td className="py-2.5 pr-3 text-muted">{p.paidFrom}</td>
                    <td className="py-2.5 text-right">{p.status === "active" && <CancelPackageButton orgId={t.id} assignmentId={p.id} />}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <Empty>No packages yet.</Empty>}
      </Card>

      <div className="mt-5 grid grid-cols-1 gap-5 xl:grid-cols-2">
        <Card>
          <CardHeader title="Ledger" sub="Latest 25 entries (balance before → after)" icon={Receipt} />
          {d.transactions.length ? (
            <ul className="divide-y divide-line">
              {d.transactions.map((x) => (
                <li key={x.id} className="flex items-center justify-between gap-3 py-2.5 text-sm">
                  <span className="min-w-0">
                    <span className="flex items-center gap-2"><Badge tone={KIND[x.kind]?.tone ?? "grey"}>{KIND[x.kind]?.label ?? x.kind}</Badge><span className="truncate text-xs text-muted">{x.note ?? (x.callId ? `Call #${x.callId}` : "")}</span></span>
                    <span className="mt-0.5 block text-xs text-muted">{formatDateTime(x.createdAt, "Asia/Kolkata")}{x.balanceBeforePaise !== null ? ` · ${formatPaise(x.balanceBeforePaise)} → ${formatPaise(x.balanceAfterPaise)}` : ` · balance ${formatPaise(x.balanceAfterPaise)}`}{x.packageSeconds ? ` · ${Math.ceil(x.packageSeconds / 60)} pkg min` : ""}</span>
                  </span>
                  <span className={`digits shrink-0 ${x.amountPaise < 0 ? "text-ink-2" : "text-emerald-700"}`}>{x.amountPaise > 0 ? "+" : ""}{formatPaise(x.amountPaise)}</span>
                </li>
              ))}
            </ul>
          ) : <Empty>No ledger entries yet.</Empty>}
        </Card>
        <Card>
          <CardHeader title="Recent calls" sub="Latest 20 (test calls excluded)" icon={History} />
          {d.calls.length ? (
            <ul className="divide-y divide-line">
              {d.calls.map((c) => (
                <li key={c.id} className="flex items-center justify-between gap-3 py-2.5 text-sm">
                  <span className="min-w-0">
                    <span className="block truncate font-medium">{c.direction === "INBOUND" ? c.fromNumber ?? "Inbound" : c.toNumber ?? "Outbound"}</span>
                    <span className="text-xs text-muted">{formatDateTime(c.startedAt, "Asia/Kolkata")} · {c.durationSec ? `${Math.ceil(c.durationSec / 60)} min` : "—"}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-2"><OutcomeBadge outcome={c.outcome} status={c.status} /><span className="digits w-20 text-right">{c.billedPaise !== null ? formatPaise(c.billedPaise) : "…"}</span></span>
                </li>
              ))}
            </ul>
          ) : <Empty>No calls yet.</Empty>}
        </Card>
      </div>

      {!d.org.active && (
        <Card className="mt-5">
          <CardHeader title="Delete workspace" sub="Only for suspended workspaces without sub-merchants" icon={ShieldAlert} />
          <DeleteOrgForm orgId={t.id} name={d.org.name} />
        </Card>
      )}
    </>
  );
}

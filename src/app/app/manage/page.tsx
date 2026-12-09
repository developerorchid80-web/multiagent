import type { Metadata } from "next";
import Link from "@/components/PortalLink";
import { Building2, IndianRupee, Package, PhoneCall, Store, Timer, UserPlus, Wallet } from "lucide-react";
import { requireMerchantAdmin } from "@/lib/hierarchy";
import { levelOf } from "@/lib/hierarchy-rules";
import { billingDetail, managedList, parseRange, subMerchantBreakdown } from "@/lib/manage-queries";
import { formatPaise } from "@/lib/wallet-math";
import { formatDateTime } from "@/lib/util";
import { Badge, Card, CardHeader, Empty, PageTitle, Stat } from "../_components/ui";
import { RangeFilter } from "../_components/RangeFilter";
import { CreateSubMerchantForm } from "./Forms";

export const metadata: Metadata = { title: "Merchants & sub-merchants" };
export const dynamic = "force-dynamic";

type SP = Promise<{ range?: string; from?: string; to?: string; q?: string }>;

/**
 * Merchant console (and the Super Admin's list of every merchant / sub-merchant). A merchant sees ONLY its own
 * sub-merchants: the list is built from parentId = the merchant's own workspace on the server.
 */
export default async function ManagePage({ searchParams }: { searchParams: SP }) {
  const me = await requireMerchantAdmin();
  const sp = await searchParams;
  const range = parseRange(sp);
  const level = levelOf(me.actor);
  const superAdmin = level === "super_admin";
  const [rows, own, breakdown] = await Promise.all([
    managedList(me.actor, range, sp.q),
    superAdmin ? null : billingDetail(me.orgId, range),
    superAdmin ? null : subMerchantBreakdown(me.orgId, range),
  ]);
  const n = (v: number) => v.toLocaleString("en-IN");
  const totals = rows.reduce((a, r) => ({ calls: a.calls + r.usage.calls, minutes: a.minutes + r.usage.billedMinutes, paise: a.paise + r.usage.billedPaise }), { calls: 0, minutes: 0, paise: 0 });

  return (
    <>
      <PageTitle eyebrow={superAdmin ? "Platform" : "Merchant"} title={superAdmin ? "Merchants & sub-merchants" : "Sub-merchants & billing"} sub={superAdmin ? "Every customer workspace. Open one to set its price, billing model, packages and balance." : "Create sub-merchants, set their prices and packages, top up their balance and watch their usage."}>
        <Link href="/app/manage/packages" className="btn btn-ghost btn-sm"><Package size={15} /> Packages</Link>
        <RangeFilter path="/app/manage" current={range.key} from={sp.from} to={sp.to} />
      </PageTitle>

      {own && (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <Stat label="Your balance" value={formatPaise(own.org.walletPaise)} hint={`You pay ${formatPaise(own.rate)}/min for your and your sub-merchants' calls`} icon={Wallet} />
          <Stat label="Package minutes left" value={n(own.packages.minutesLeft)} hint={own.packages.nextExpiry ? `of ${n(own.packages.minutesTotal)} · expires ${own.packages.nextExpiry.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" })}` : "No active package"} icon={Timer} />
          <Stat label={`Sub-merchant calls · ${range.label}`} value={n(totals.calls)} hint={`${n(totals.minutes)} billed minutes`} icon={PhoneCall} />
          <Stat label={`Billed to sub-merchants · ${range.label}`} value={formatPaise(totals.paise)} hint={`${rows.length} sub-merchant${rows.length === 1 ? "" : "s"}`} icon={IndianRupee} />
        </div>
      )}

      <Card className="mt-5" flush>
        <div className="flex flex-wrap items-center justify-between gap-3 p-4 sm:p-5">
          <CardHeader title={superAdmin ? "All workspaces" : "Your sub-merchants"} sub={`Usage: ${range.label}`} icon={superAdmin ? Building2 : Store} />
          <form action="/app/manage" className="flex gap-2">
            <input type="hidden" name="range" value={range.key} />
            <input name="q" defaultValue={sp.q} placeholder="Search by name…" aria-label="Search" className="input h-9 w-56 text-[0.82rem]" />
          </form>
        </div>
        {rows.length ? (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[860px] text-sm">
              <thead>
                <tr className="border-y border-line text-left text-xs text-muted">
                  <th className="px-4 py-2.5 font-semibold sm:px-5">Workspace</th>
                  {superAdmin && <th className="px-3 py-2.5 font-semibold">Type</th>}
                  <th className="px-3 py-2.5 font-semibold">Billing</th>
                  <th className="px-3 py-2.5 text-right font-semibold">Balance</th>
                  <th className="px-3 py-2.5 text-right font-semibold">Calls</th>
                  <th className="px-3 py-2.5 text-right font-semibold">Minutes</th>
                  <th className="px-3 py-2.5 text-right font-semibold">Billed</th>
                  <th className="px-4 py-2.5 text-right font-semibold sm:px-5">Failed</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {rows.map((r) => (
                  <tr key={r.id} className="hover:bg-card-2">
                    <td className="px-4 py-3 sm:px-5">
                      <Link href={`/app/manage/${r.id}`} className="font-semibold text-primary hover:underline">{r.name}</Link>
                      <span className="block text-xs text-muted">
                        {!r.active && <Badge tone="red">Suspended</Badge>} {r.parentName ? `under ${r.parentName}` : `since ${formatDateTime(r.createdAt, "Asia/Kolkata").split(",")[0]}`}
                      </span>
                    </td>
                    {superAdmin && <td className="px-3 py-3"><Badge tone={r.kind === "merchant" ? "emerald" : "blue"}>{r.kind === "merchant" ? `Merchant${r.subCount ? ` · ${r.subCount} subs` : ""}` : "Sub-merchant"}</Badge></td>}
                    <td className="px-3 py-3 text-ink-2">{r.billingMode === "package" ? "Packages" : r.ratePaisePerMin !== null ? `${formatPaise(r.ratePaisePerMin)}/min` : "Default rate"}</td>
                    <td className={`digits px-3 py-3 text-right ${r.walletPaise < 0 ? "text-failed" : ""}`}>{formatPaise(r.walletPaise)}</td>
                    <td className="digits px-3 py-3 text-right">{n(r.usage.calls)}</td>
                    <td className="digits px-3 py-3 text-right">{n(r.usage.billedMinutes)}</td>
                    <td className="digits px-3 py-3 text-right">{formatPaise(r.usage.billedPaise)}</td>
                    <td className="px-4 py-3 text-right sm:px-5">{r.usage.failed ? <Badge tone="red">{n(r.usage.failed)}</Badge> : <span className="text-muted">0</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <div className="p-4 sm:p-5"><Empty>{superAdmin ? "No customer workspaces yet." : "No sub-merchants yet. Create the first one below."}</Empty></div>}
      </Card>

      {breakdown && breakdown.length > 0 && (
        <Card className="mt-5">
          <CardHeader title="Usage by sub-merchant" sub={`Share of billed money · ${range.label}`} icon={IndianRupee} />
          <ul className="space-y-2.5">
            {breakdown.slice(0, 10).map((b) => {
              const pct = totals.paise > 0 ? Math.round((b.usage.billedPaise / totals.paise) * 100) : 0;
              return (
                <li key={b.id} className="text-sm">
                  <div className="flex justify-between gap-3"><span className="truncate font-medium">{b.name}</span><span className="digits text-muted">{formatPaise(b.usage.billedPaise)} · {pct}%</span></div>
                  <div className="mt-1 h-2 rounded-full bg-subtle"><div className="h-2 rounded-full bg-primary" style={{ width: `${Math.max(pct, b.usage.billedPaise > 0 ? 2 : 0)}%` }} /></div>
                </li>
              );
            })}
          </ul>
        </Card>
      )}

      <Card className="mt-5">
        {superAdmin
          ? <CardHeader title="New merchant" sub="A reseller or direct customer with its own workspace and sign-in. It can create its own sub-merchants." icon={UserPlus} />
          : <CardHeader title="New sub-merchant" sub="Gets its own private workspace and sign-in. You set its price; its calls are also billed to you at your price." icon={UserPlus} />}
        <CreateSubMerchantForm merchant={superAdmin} />
      </Card>
    </>
  );
}

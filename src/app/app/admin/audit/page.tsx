import type { Metadata } from "next";
import Link from "@/components/PortalLink";
import { ScrollText } from "lucide-react";
import { requirePlatformAdmin } from "@/lib/auth/platform";
import { prisma } from "@/lib/db";
import { formatDateTime } from "@/lib/util";
import { Badge, Card, Empty, PageTitle, Pager } from "../../_components/ui";

export const metadata: Metadata = { title: "Audit log" };
export const dynamic = "force-dynamic";

const PAGE = 50;

/**
 * Platform-wide audit trail (who changed what): admin and merchant actions, money adjustments, key changes,
 * sign-ins. Details are shown as stored; secrets are never written to the audit log.
 */
export default async function AuditPage({ searchParams }: { searchParams: Promise<{ q?: string; org?: string; page?: string }> }) {
  await requirePlatformAdmin();
  const sp = await searchParams;
  const page = Math.max(1, Number(sp.page) || 1);
  const where = {
    ...(sp.q?.trim() ? { action: { contains: sp.q.trim(), mode: "insensitive" as const } } : {}),
    ...(Number(sp.org) > 0 ? { organizationId: Number(sp.org) } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.auditLog.findMany({ where, orderBy: { at: "desc" }, skip: (page - 1) * PAGE, take: PAGE, include: { organization: { select: { id: true, name: true } }, user: { select: { name: true, email: true } } } }),
    prisma.auditLog.count({ where }),
  ]);
  const href = (p: number) => `/app/admin/audit?${new URLSearchParams({ ...(sp.q ? { q: sp.q } : {}), ...(sp.org ? { org: sp.org } : {}), page: String(p) })}`;
  const tone = (a: string) => (/delete|suspend|remove/.test(a) ? "red" : /balance|wallet|package|pricing|commercial/.test(a) ? "amber" : /key|account|llm/.test(a) ? "violet" : "grey") as "red" | "amber" | "violet" | "grey";
  return (
    <>
      <PageTitle eyebrow="Platform" title="Audit log" sub={`${total.toLocaleString("en-IN")} entries. Balance changes, prices, packages, keys, merchant actions and sign-ins.`} />
      <form action="/app/admin/audit" className="mb-4 flex flex-wrap gap-2">
        <input name="q" defaultValue={sp.q} placeholder="Action contains… (e.g. balance, package, voice_account)" className="input h-9 w-80 text-[0.82rem]" aria-label="Filter by action" />
        <input name="org" defaultValue={sp.org} placeholder="Workspace id" inputMode="numeric" className="input h-9 w-32 text-[0.82rem]" aria-label="Workspace id" />
        <button className="btn btn-sm" type="submit">Filter</button>
      </form>
      <Card flush>
        {rows.length ? (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[860px] text-sm">
              <thead><tr className="border-b border-line text-left text-xs text-muted"><th className="px-4 py-2.5">When</th><th className="px-3 py-2.5">Action</th><th className="px-3 py-2.5">Workspace</th><th className="px-3 py-2.5">By</th><th className="px-4 py-2.5">Details</th></tr></thead>
              <tbody className="divide-y divide-line">
                {rows.map((r) => (
                  <tr key={r.id} className="align-top">
                    <td className="whitespace-nowrap px-4 py-2.5 text-muted">{formatDateTime(r.at, "Asia/Kolkata")}</td>
                    <td className="px-3 py-2.5"><Badge tone={tone(r.action)}>{r.action}</Badge>{r.entity && <span className="block text-xs text-muted">{r.entity} {r.entityId}</span>}</td>
                    <td className="px-3 py-2.5">{r.organization ? <Link href={`/app/manage/${r.organization.id}`} className="text-primary hover:underline">{r.organization.name}</Link> : <span className="text-muted">platform</span>}</td>
                    <td className="px-3 py-2.5">{r.user ? r.user.name : <span className="text-muted">system</span>}</td>
                    <td className="max-w-[28rem] px-4 py-2.5"><code className="block truncate text-xs text-ink-2" title={r.detail ? JSON.stringify(r.detail) : ""}>{r.detail ? JSON.stringify(r.detail) : ""}</code></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <div className="p-5"><Empty>No matching entries.</Empty></div>}
        <Pager page={page} pages={Math.ceil(total / PAGE)} href={href} />
      </Card>
      <p className="mt-3 flex items-center gap-1.5 text-xs text-muted"><ScrollText size={13} /> Wallet entries themselves are immutable in the database; this log records who made each change.</p>
    </>
  );
}

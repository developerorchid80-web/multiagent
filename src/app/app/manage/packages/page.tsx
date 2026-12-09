import type { Metadata } from "next";
import Link from "@/components/PortalLink";
import { ArrowLeft, Package, Plus } from "lucide-react";
import { prisma } from "@/lib/db";
import { requireMerchantAdmin } from "@/lib/hierarchy";
import { levelOf } from "@/lib/hierarchy-rules";
import { formatPaise } from "@/lib/wallet-math";
import { Badge, Card, CardHeader, Empty, PageTitle } from "../../_components/ui";
import { ArchivePackageButton, PackageForm } from "../Forms";

export const metadata: Metadata = { title: "Packages" };
export const dynamic = "force-dynamic";

/** Minute packages this admin sells: the Super Admin's to merchants, a merchant's to its sub-merchants. */
export default async function PackagesPage() {
  const me = await requireMerchantAdmin();
  const superAdmin = levelOf(me.actor) === "super_admin";
  const packages = await prisma.package.findMany({
    where: { ownerOrgId: me.orgId, deletedAt: null },
    orderBy: [{ active: "desc" }, { pricePaise: "asc" }],
    include: { _count: { select: { assignments: true } }, assignments: { where: { status: "active" }, select: { id: true } } },
  });
  const n = (v: number) => v.toLocaleString("en-IN");
  return (
    <>
      <Link href="/app/manage" className="mb-3 inline-flex items-center gap-1.5 text-sm text-muted hover:text-ink"><ArrowLeft size={15} /> {superAdmin ? "Merchants" : "Sub-merchants"}</Link>
      <PageTitle eyebrow="Billing" title="Minute packages" sub={superAdmin ? "Packages you sell to merchants. Each sale copies the minutes, price and validity, so editing a package never changes what was already sold." : "Packages you sell to your sub-merchants. Sold packages keep their own minutes and price."} />
      <Card>
        <CardHeader title="New package" sub="Example: Starter — 1,000 minutes for ₹3,000, valid 30 days" icon={Plus} />
        <PackageForm />
      </Card>
      <div className="mt-5 space-y-4">
        {packages.length ? packages.map((p) => (
          <Card key={p.id}>
            <CardHeader title={p.name} sub={`${n(p.minutes)} minutes · ${formatPaise(p.pricePaise)} · valid ${p.validityDays} days · ${formatPaise(Math.round(p.pricePaise / p.minutes))}/min effective`} icon={Package}>
              <span className="flex items-center gap-2">
                <Badge tone={p.active ? "green" : "grey"}>{p.active ? "On sale" : "Hidden"}</Badge>
                <Badge tone="sky">{p.assignments.length} active · {p._count.assignments} sold</Badge>
                <ArchivePackageButton id={p.id} />
              </span>
            </CardHeader>
            <details>
              <summary className="cursor-pointer text-sm font-semibold text-primary">Edit</summary>
              <div className="mt-3"><PackageForm pkg={p} /></div>
            </details>
          </Card>
        )) : <Empty>No packages yet.</Empty>}
      </div>
    </>
  );
}

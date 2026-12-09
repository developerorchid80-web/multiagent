import Link from "@/components/PortalLink";
import { cn } from "@/lib/util";

/** Today / 7 days / 30 days / custom range. A plain GET form: works without JavaScript and keeps the URL shareable. */
export function RangeFilter({ path, current, from, to, extra = {} }: { path: string; current: string; from?: string; to?: string; extra?: Record<string, string> }) {
  const qs = (o: Record<string, string>) => `${path}?${new URLSearchParams({ ...extra, ...o }).toString()}`;
  const chips = [
    { key: "today", label: "Today" },
    { key: "7d", label: "Last 7 days" },
    { key: "30d", label: "Last 30 days" },
  ];
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="inline-flex rounded-lg border border-line bg-card p-0.5" role="group" aria-label="Period">
        {chips.map((c) => (
          <Link key={c.key} href={qs({ range: c.key })} aria-current={current === c.key ? "page" : undefined}
            className={cn("rounded-md px-3 py-1.5 text-[0.8rem] font-semibold", current === c.key ? "bg-primary text-on-primary" : "text-muted hover:text-ink")}>
            {c.label}
          </Link>
        ))}
      </div>
      <form action={path} className="inline-flex items-center gap-1.5">
        {Object.entries(extra).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />)}
        <input type="hidden" name="range" value="custom" />
        <input type="date" name="from" defaultValue={from} required aria-label="From" className="input h-9 w-[9.5rem] text-[0.8rem]" />
        <span className="text-muted">→</span>
        <input type="date" name="to" defaultValue={to} aria-label="To" className="input h-9 w-[9.5rem] text-[0.8rem]" />
        <button type="submit" className={cn("btn btn-sm", current === "custom" ? "" : "btn-ghost")}>Apply</button>
      </form>
    </div>
  );
}

import { formatPaise } from "@/lib/wallet-math";

/** How a wallet row reads in the history table and the CSV export. */
export type TxRow = { kind: string; amountPaise: number; callId: number | null; billedSeconds: number | null; ratePaisePerMin: number | null; note: string | null; reference: string | null; packageSeconds?: number | null };

export const TX_KIND: Record<string, string> = { recharge: "Recharge", call: "Call", adjustment: "Adjustment", bonus: "Bonus credit", refund: "Refund", promo: "Promotional credit", package: "Package purchase", resale: "Sub-merchant call" };

const clock = (sec: number) => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;

export function txDescription(t: TxRow): string {
  if (t.kind === "call" || t.kind === "resale") {
    const parts = [`${t.kind === "resale" ? "Sub-merchant call" : "Call"} #${t.callId ?? "?"}`];
    if (t.billedSeconds !== null) parts.push(`${clock(t.billedSeconds)} billed`);
    if (t.packageSeconds) parts.push(`${clock(t.packageSeconds)} from package`);
    if (t.ratePaisePerMin !== null && t.amountPaise !== 0) parts.push(`at ${formatPaise(t.ratePaisePerMin)}/min`);
    if (t.note) parts.push(t.note);
    return parts.join(" · ");
  }
  if (t.kind === "recharge") return t.note ?? "Wallet recharge";
  return t.note ?? TX_KIND[t.kind] ?? t.kind;
}

/** First instant of this month in the workspace's time zone. */
export function monthStart(timeZone: string, now = new Date()): Date {
  const [y, m] = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit" }).format(now).split("-").map(Number);
  const firstUtcNoon = new Date(Date.UTC(y, m - 1, 1, 12));
  const local = new Date(firstUtcNoon.toLocaleString("en-US", { timeZone }));
  const offsetMin = Math.round((local.getTime() - firstUtcNoon.getTime()) / 60_000);
  return new Date(Date.UTC(y, m - 1, 1) - offsetMin * 60_000);
}

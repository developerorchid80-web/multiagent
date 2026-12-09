import type { Metadata } from "next";
import { randomUUID } from "node:crypto";
import { cookies } from "next/headers";
import Link from "@/components/PortalLink";
import { Bell, Headset, LogOut, Search, Wallet } from "lucide-react";
import { requireUser } from "@/lib/auth/guard";
import { orgEntitlement } from "@/lib/billing/entitlement";
import { closeStaleCalls } from "@/lib/dialer";
import { runAfterResponse } from "@/lib/automation/schedule";
import { loadOrg } from "@/lib/org";
import { orgKindOf } from "@/lib/hierarchy";
import { walletSummary } from "@/lib/wallet";
import { formatPaise } from "@/lib/wallet-math";
import { providerHealth } from "@/lib/providers/state";
import { ADMINS, MANAGERS, ROLE_LABELS } from "@/lib/roles";
import { logout } from "../actions";
import { Nav } from "./_components/Nav";
import { FlashToast } from "./_components/fresh-page";
import { ThemeToggle, type PortalTheme } from "./_components/ThemeToggle";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: { default: "Portal", template: "%s · MultiVoice" }, robots: { index: false, follow: false } };

export default async function PortalLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser();
  const db = user.db;
  // Everything the shell needs is read in one parallel round instead of one query after another: on a hosted
  // database each round trip costs tens of milliseconds, and this layout runs on every page.
  const staleBefore = new Date(Date.now() - 45 * 60_000);
  const [org, openTasks, liveCalls, ent, wallet] = await Promise.all([
    loadOrg(user.orgId),
    db.task.count({ where: { status: { not: "DONE" } } }),
    db.call.count({ where: { endedAt: null, startedAt: { gte: staleBefore }, status: { in: ["queued", "ringing", "in-progress", "forwarding"] } } }),
    orgEntitlement(user.orgId),
    walletSummary(user.orgId),
  ]);
  const health = org ? await providerHealth(org).catch(() => null) : null;
  // Calls whose end report never arrived stop counting as live after 45 minutes (same rule as the dialer).
  // Only run the clean-up write when there is actually a live call in the window.
  if (org && liveCalls > 0) runAfterResponse("stale calls", () => closeStaleCalls(org));
  const ready = health ? Object.values(health).filter((h) => h.configured && !(h.restingUntil && h.restingUntil > new Date())).length : 0;
  const status = ready > 0 ? { tone: "ok", label: "All systems operational" } : health && Object.values(health).some((h) => h.configured) ? { tone: "warn", label: "Voice service paused" } : { tone: "off", label: "Agent not connected yet" };
  const isPlatform = user.role === "SUPER_ADMIN" && Boolean(org?.usePlatformKeys);
  const isMerchant = !isPlatform && user.role === "SUPER_ADMIN" && (await orgKindOf(user.orgId)) === "merchant";
  const balanceLabel = wallet?.unbilled ? "Platform owner" : wallet ? `Wallet ${formatPaise(wallet.balancePaise)}` : "";
  const canPay = ADMINS.includes(user.role);
  // Portal theme (glass dark by default, glass light on request), saved by the theme toggle.
  const theme: PortalTheme = (await cookies()).get("mv-theme")?.value === "light" ? "light" : "dark";
  return (
    <div className="theme-ops min-h-svh lg:grid lg:grid-cols-[232px_minmax(0,1fr)]" data-theme={theme}>
      <div aria-hidden className="ops-orbs"><span /><span /><span /></div>
      {/* A new token on every server render: lets a saved form check that the page really refreshed (fresh-page.tsx). */}
      <span id="mv-render" hidden data-t={randomUUID()} />
      <FlashToast />
      <Nav
        theme={theme}
        canManage={MANAGERS.includes(user.role)}
        isAdmin={ADMINS.includes(user.role)}
        isPlatform={isPlatform}
        isMerchant={isMerchant}
        openTasks={openTasks}
        liveCalls={liveCalls}
        user={{ name: user.name, role: ROLE_LABELS[user.role], org: user.orgName }}
        footer={
          <form action={logout}>
            <button type="submit" title="Sign out" aria-label="Sign out" className="grid h-9 w-9 place-items-center rounded-lg text-muted transition-colors hover:bg-subtle hover:text-ink">
              <LogOut size={17} />
            </button>
          </form>
        }
      />
      <div className="min-w-0">
        <header className="ops-bar sticky top-0 z-20 hidden border-b border-line bg-sidebar lg:block">
          <div className="flex h-16 items-center gap-3 px-6 xl:px-8">
            <div className="flex min-w-0 items-center gap-2.5 rounded-lg border border-line bg-card px-3 py-1.5" title="Your workspace">
              <span className="grid h-6 w-6 shrink-0 place-items-center rounded-md bg-primary text-[0.7rem] font-bold text-on-primary">{user.orgName.slice(0, 1).toUpperCase()}</span>
              <span className="min-w-0">
                <span className="block max-w-[14rem] truncate text-[0.82rem] font-semibold leading-tight">{user.orgName}</span>
                <span className="block text-[0.68rem] leading-tight text-muted">{balanceLabel}</span>
              </span>
            </div>
            {wallet && !wallet.unbilled && canPay && (
              <Link href="/app/billing" className={`hidden items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[0.78rem] font-semibold md:inline-flex ${wallet.low ? "border-warning/40 bg-warning/10 text-ink" : "border-line bg-card text-ink-2"}`} title="Wallet balance — recharge">
                <Wallet size={15} className={wallet.low ? "text-warning" : "text-primary"} /> {formatPaise(wallet.balancePaise)}
                {wallet.minutesLeft !== null && <span className="font-normal text-muted">· ~{wallet.minutesLeft} min</span>}
              </Link>
            )}
            <Link href={isPlatform ? "/app/settings" : "/app"} className="hidden items-center gap-2 rounded-lg px-2.5 py-1.5 text-[0.78rem] text-muted hover:bg-card xl:inline-flex" title="Voice service status">
              <span className={`h-2 w-2 rounded-full ${status.tone === "ok" ? "bg-connected" : status.tone === "warn" ? "bg-warning" : "bg-muted"}`} />
              {status.label}
            </Link>
            <div className="flex-1" />
            <form action="/app/contacts" className="relative hidden w-full max-w-xs xl:block">
              <Search size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
              <input name="q" placeholder="Search contacts…" aria-label="Search contacts" className="input h-9 pl-9 text-[0.82rem]" />
            </form>
            <Link href="/app/follow-ups" className="relative grid h-9 w-9 place-items-center rounded-lg text-muted transition-colors hover:bg-card hover:text-ink" aria-label={openTasks ? `${openTasks} open follow-ups` : "Follow-ups"}>
              <Bell size={18} />
              {openTasks > 0 && <span className="absolute right-2 top-2 h-2 w-2 rounded-full bg-failed ring-2 ring-canvas" />}
            </Link>
            <ThemeToggle initial={theme} />
            <Link href="/app/test-call" className="btn btn-sm"><Headset size={16} /> Test call</Link>
          </div>
        </header>
        {/* Trial reminders live on the Overview and Billing pages; only a lapsed or failed payment is shown everywhere. */}
        {ent.message && (!ent.active || ent.state === "grace" || ent.state === "empty" || (ent.state === "wallet" && wallet?.low)) && (
          <div role="alert" className="border-b border-failed/25 bg-failed/10 px-4 py-2.5 text-sm text-ink sm:px-6 lg:px-8 xl:px-10">
            <div className="mx-auto flex max-w-[1360px] flex-wrap items-center justify-between gap-2">
              <p className="font-medium">
                {ent.message}
                {ent.state === "empty" && " Your data is safe; calls and the dialer are paused until you recharge."}
              </p>
              {canPay ? (
                <Link href="/app/billing" className="btn btn-sm">Recharge wallet</Link>
              ) : (
                <span className="text-xs">Ask your workspace owner to recharge the wallet.</span>
              )}
            </div>
          </div>
        )}
        <main className="mx-auto max-w-[1400px] px-4 pb-28 pt-5 sm:px-6 lg:px-6 lg:pb-10 lg:pt-6 xl:px-8">{children}</main>
      </div>
    </div>
  );
}

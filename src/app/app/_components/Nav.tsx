"use client";

import Link from "@/components/PortalLink";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import {
  Activity, AlarmClock, AudioLines, BarChart3, BookOpen, Bot, BrainCircuit, Building2, CalendarCheck, CircleHelp, ClipboardCheck, Code2, Cpu, Crown, Inbox, IndianRupee, KeyRound, LifeBuoy, Wallet, Database, Download, Gauge, ListChecks, Package, Phone, Plug, Headset, LayoutDashboard, Megaphone, Menu, PhoneCall, Radio, ScrollText, Server, ShieldCheck, SlidersHorizontal, Store, Target, Users, Workflow, X,
  type LucideIcon,
} from "lucide-react";
import { Logo } from "@/components/Logo";
import { cn } from "@/lib/util";
import { ThemeToggle, type PortalTheme } from "./ThemeToggle";

type Item = { href: string; label: string; icon: LucideIcon; exact?: boolean; badge?: number; live?: boolean };

/** Graphite sidebar (desktop) + slide-in drawer and bottom bar (mobile). Lime marks only the active item. */
export function Nav({ canManage, isAdmin, isPlatform = false, isMerchant = false, openTasks, liveCalls = 0, user, footer, theme = "dark" }: { canManage: boolean; isAdmin: boolean; isPlatform?: boolean; isMerchant?: boolean; openTasks: number; liveCalls?: number; user: { name: string; role: string; org: string }; footer: React.ReactNode; theme?: PortalTheme }) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  useEffect(() => setOpen(false), [pathname]);
  useEffect(() => {
    document.body.style.overflow = open ? "hidden" : "";
    return () => { document.body.style.overflow = ""; };
  }, [open]);

  // Navigation of the AI operations console (every existing page stays reachable).
  const groups: { title: string; items: Item[] }[] = [
    { title: "Overview", items: [{ href: "/app", label: "Overview", icon: LayoutDashboard, exact: true }, { href: "/app/analytics", label: "Analytics", icon: BarChart3 }] },
    {
      title: "CRM",
      items: [
        { href: "/app/crm", label: "CRM", icon: Gauge },
        { href: "/app/contacts", label: "Contacts", icon: Users },
        { href: "/app/leads", label: "Leads", icon: Target },
        { href: "/app/follow-ups", label: "Follow-ups", icon: AlarmClock, badge: openTasks },
        { href: "/app/appointments", label: "Appointments", icon: CalendarCheck },
        { href: "/app/consultations", label: "Consultations", icon: ClipboardCheck },
      ],
    },
    {
      title: "Calls",
      items: [
        { href: "/app/live", label: "Live Calls", icon: Activity, badge: liveCalls, live: true },
        { href: "/app/calls", label: "Call History", icon: PhoneCall },
        { href: "/app/test-call", label: "Test Call", icon: Headset },
        ...(canManage ? [{ href: "/app/campaigns", label: "Campaigns", icon: Megaphone }] : []),
      ],
    },
    {
      title: "AI Workforce",
      items: [
        { href: "/app/agents", label: "AI Agents", icon: Bot },
        ...(canManage ? [{ href: "/app/voice-studio", label: "Voice Studio", icon: AudioLines }] : []),
        { href: "/app/knowledge", label: "Train Agent (Knowledge)", icon: BookOpen },
        { href: "/app/numbers", label: "Phone Numbers", icon: Phone },
      ],
    },
    {
      title: "Intelligence",
      items: [
        { href: "/app/intelligence", label: "Conversation Intel", icon: BrainCircuit, exact: true },
        ...(canManage ? [{ href: "/app/intelligence/questionnaires", label: "Question Builder", icon: ListChecks }] : []),
        { href: "/app/intelligence/conversations", label: "Extracted Data", icon: Database },
        { href: "/app/intelligence/exports", label: "Exports", icon: Download },
      ],
    },
    {
      title: "Automation",
      items: [
        ...(canManage ? [{ href: "/app/intelligence/integrations", label: "Integrations", icon: Plug }] : []),
        ...(canManage ? [{ href: "/app/automations", label: "Automations", icon: Workflow }] : []),
      ],
    },
    {
      title: "Admin",
      items: [
        ...(canManage ? [{ href: "/app/settings", label: "Settings", icon: SlidersHorizontal }] : []),
        ...(isAdmin ? [{ href: "/app/users", label: "Team", icon: ShieldCheck }] : []),
        ...(isAdmin ? [{ href: "/app/billing", label: "Wallet & Billing", icon: Wallet }] : []),
        ...(isAdmin ? [{ href: "/app/developers", label: "API & Tokens", icon: Code2 }] : []),
      ],
    },
    // A merchant admin manages its own sub-merchants (and the packages it sells them).
    ...(isMerchant
      ? [{
          title: "Merchant",
          items: [
            { href: "/app/manage", label: "Sub-merchants", icon: Store, exact: true },
            { href: "/app/manage/packages", label: "Packages", icon: Package },
          ],
        }]
      : []),
    // The platform owner's console: workspaces, wallets, pricing, provider keys and number assignment.
    ...(isPlatform
      ? [{
          title: "Platform",
          items: [
            { href: "/app/admin", label: "Admin Console", icon: Crown, exact: true },
            { href: "/app/manage", label: "Merchants & billing", icon: Store, exact: true },
            { href: "/app/manage/packages", label: "Packages", icon: Package },
            { href: "/app/admin/voice-accounts", label: "Voice accounts (Vapi)", icon: Server },
            { href: "/app/admin/ai-models", label: "AI models", icon: Cpu },
            { href: "/app/admin/live-demo", label: "Live demo studio", icon: Radio },
            { href: "/app/admin/audit", label: "Audit log", icon: ScrollText },
            { href: "/app/admin/workspaces", label: "Workspaces", icon: Building2 },
            { href: "/app/admin/pricing", label: "Pricing & Wallet", icon: IndianRupee },
            { href: "/app/admin/health", label: "Support & Health", icon: LifeBuoy },
            { href: "/app/admin/support", label: "Support tickets", icon: Inbox },
            { href: "/app/admin/demo-bots", label: "Website demo bots", icon: Bot },
            { href: "/app/connections", label: "Provider Keys", icon: KeyRound },
          ],
        }]
      : []),
    // Every member can ask the platform team for help.
    { title: "Help", items: [{ href: "/app/support", label: "Help & Support", icon: CircleHelp }] },
  ].filter((g) => g.items.length > 0);
  const isActive = (i: Item) => (i.exact ? pathname === i.href : pathname === i.href || pathname.startsWith(`${i.href}/`));
  const initials = user.name.split(/\s+/).map((p) => p[0]).join("").slice(0, 2).toUpperCase();

  const panel = (
    <div className="flex h-full flex-col">
      <div className="flex h-16 items-center px-5">
        <Link href="/app" aria-label="MultiVoice overview"><Logo size={32} /></Link>
      </div>
      <nav aria-label="Portal" className="scroll-thin flex-1 space-y-4 overflow-y-auto px-3 pb-4 pt-1">
        {groups.map((g) => (
          <div key={g.title}>
            <p className="px-3 pb-1 text-[0.66rem] font-semibold uppercase tracking-[0.14em] text-muted">{g.title}</p>
            <ul>
              {g.items.map((item) => {
                const active = isActive(item);
                const Icon = item.icon;
                return (
                  <li key={item.href}>
                    <Link
                      href={item.href}
                      aria-current={active ? "page" : undefined}
                      className={cn(
                        "relative flex h-9 items-center gap-2.5 rounded-lg px-3 text-[0.84rem] font-medium transition-colors",
                        active ? "bg-card-2 text-ink" : "text-muted hover:bg-card hover:text-ink",
                      )}
                    >
                      {active && <span aria-hidden className="absolute inset-y-2 left-0 w-[3px] rounded-r bg-primary" />}
                      <Icon size={16} strokeWidth={2} className={active ? "text-primary" : ""} />
                      {item.label}
                      {item.badge ? (
                        <span className={cn("ml-auto inline-flex h-5 min-w-5 items-center justify-center gap-1 rounded-md px-1.5 text-[0.68rem] font-bold leading-none", item.live ? "bg-primary/15 text-primary" : "bg-subtle text-ink-2")}>
                          {item.live && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-primary" />}
                          {item.badge}
                        </span>
                      ) : null}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </nav>
      <div className="border-t border-line p-3">
        <div className="flex items-center gap-2.5 rounded-lg px-2 py-1.5">
          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-subtle text-xs font-bold text-ink ring-1 ring-line">{initials}</span>
          <Link href="/app/account" className="min-w-0 flex-1" title="My account">
            <span className="block truncate text-[0.82rem] font-semibold text-ink">{user.name}</span>
            <span className="block truncate text-[0.72rem] text-muted">{user.role}</span>
          </Link>
          {footer}
        </div>
      </div>
    </div>
  );

  const bottom: Item[] = [
    { href: "/app", label: "Overview", icon: LayoutDashboard, exact: true },
    { href: "/app/live", label: "Live", icon: Activity, badge: liveCalls },
    { href: "/app/contacts", label: "Contacts", icon: Users },
    { href: "/app/follow-ups", label: "Tasks", icon: AlarmClock, badge: openTasks },
  ];

  return (
    <>
      {/* Mobile top bar */}
      <div className="ops-bar sticky top-0 z-30 flex items-center justify-between gap-2 border-b border-line bg-sidebar px-4 py-2.5 lg:hidden">
        <Link href="/app" aria-label="Dashboard" className="mr-auto"><Logo /></Link>
        <ThemeToggle initial={theme} className="h-10 w-10" />
        <button type="button" onClick={() => setOpen(true)} className="grid h-10 w-10 place-items-center rounded-lg bg-card text-ink ring-1 ring-line" aria-label="Open menu" aria-expanded={open}>
          <Menu size={20} />
        </button>
      </div>

      {/* Desktop sidebar */}
      <aside className="ops-bar hidden border-r border-line bg-sidebar lg:sticky lg:top-0 lg:block lg:h-svh">{panel}</aside>

      {/* Mobile drawer */}
      {open && (
        <div className="fixed inset-0 z-50 lg:hidden" role="dialog" aria-modal="true" aria-label="Menu">
          <button type="button" aria-label="Close menu" onClick={() => setOpen(false)} className="absolute inset-0 bg-black/50 backdrop-blur-sm" />
          <aside className="ops-bar absolute inset-y-0 left-0 w-[264px] max-w-[85vw] border-r border-line bg-popover shadow-2xl">
            <button type="button" onClick={() => setOpen(false)} className="absolute right-3 top-4 grid h-9 w-9 place-items-center rounded-lg text-muted hover:bg-subtle" aria-label="Close menu">
              <X size={18} />
            </button>
            {panel}
          </aside>
        </div>
      )}

      {/* Mobile bottom bar */}
      <nav aria-label="Quick" className="ops-bar fixed inset-x-3 bottom-3 z-30 grid grid-cols-4 rounded-xl border border-line bg-sidebar px-1 py-1.5 pb-[max(0.375rem,env(safe-area-inset-bottom))] shadow-2xl lg:hidden">
        {bottom.map((item) => {
          const active = isActive(item);
          const Icon = item.icon;
          return (
            <Link key={item.href} href={item.href} aria-current={active ? "page" : undefined} className={cn("relative flex flex-col items-center gap-0.5 rounded-xl py-1.5 text-[0.68rem] font-bold", active ? "text-primary" : "text-muted")}>
              <Icon size={20} strokeWidth={active ? 2.4 : 2} />
              {item.label}
              {item.badge ? <span className="absolute right-[calc(50%-18px)] top-0.5 h-2 w-2 rounded-full bg-rose-500 ring-2 ring-canvas" /> : null}
            </Link>
          );
        })}
      </nav>
    </>
  );
}

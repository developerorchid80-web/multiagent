import type { Metadata } from "next";
import { KeyRound, PlugZap, Plus, Server } from "lucide-react";
import { requirePlatformAdmin } from "@/lib/auth/platform";
import { prisma } from "@/lib/db";
import { listProviderAccounts } from "@/lib/providers/accounts";
import { formatDateTime } from "@/lib/util";
import { ActionForm } from "../../_components/ActionForm";
import { Badge, Card, CardHeader, Empty, PageTitle } from "../../_components/ui";
import { addVoiceAccount, assignVoiceAccount, editVoiceAccount, removeVoiceAccount, testVoiceAccount } from "../platform-actions";

export const metadata: Metadata = { title: "Voice accounts" };
export const dynamic = "force-dynamic";

const Field = ({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) => (
  <label className="block"><span className="text-sm font-semibold">{label}</span>{children}{hint && <span className="mt-1 block text-xs text-muted">{hint}</span>}</label>
);

/** Several Vapi accounts / API keys: add, test, switch on/off, choose the default and assign to workspaces. */
export default async function VoiceAccountsPage() {
  await requirePlatformAdmin();
  const [accounts, orgs] = await Promise.all([
    listProviderAccounts(),
    prisma.organization.findMany({ where: { usePlatformKeys: false }, orderBy: [{ kind: "asc" }, { name: "asc" }], select: { id: true, name: true, kind: true }, take: 500 }),
  ]);
  return (
    <>
      <PageTitle eyebrow="Platform" title="Voice accounts (Vapi)" sub="Add several Vapi accounts and keys, test them, and choose which workspaces use which account. Keys are encrypted and never shown again after saving." />

      <Card>
        <CardHeader title="Add a Vapi account" sub="Vapi dashboard → Organization → API Keys. The private key places calls; the public key is optional." icon={Plus} />
        <ActionForm action={addVoiceAccount} submit="Save & test" pendingText="Testing…" resetOnOk icon={<PlugZap size={16} />}>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <Field label="Name"><input name="label" required maxLength={80} className="input mt-1.5" placeholder="Vapi — main account" /></Field>
            <Field label="Private API key"><input name="apiKey" required type="password" autoComplete="off" className="input mt-1.5 font-mono" /></Field>
            <Field label="Public key (optional)"><input name="publicKey" autoComplete="off" className="input mt-1.5 font-mono" /></Field>
            <Field label="Max calls at once" hint="Your Vapi plan's concurrency limit."><input name="maxConcurrent" inputMode="numeric" className="input mt-1.5" placeholder="10" /></Field>
          </div>
          <label className="mt-3 flex items-center gap-2 text-sm"><input type="checkbox" name="isDefault" defaultChecked={accounts.length === 0} /> Default account (used by every workspace without its own assignment)</label>
        </ActionForm>
      </Card>

      <div className="mt-5 space-y-4">
        {accounts.length ? accounts.map((a) => (
          <Card key={a.id}>
            <CardHeader title={a.label} sub={`${a.keyHint}${a.hasPublicKey ? " · public key saved" : ""} · ${a.callsTotal} calls · ${a.errorsTotal} errors${a.lastUsedAt ? ` · last used ${formatDateTime(a.lastUsedAt, "Asia/Kolkata")}` : ""}`} icon={Server}>
              <span className="flex flex-wrap items-center gap-2">
                {a.isDefault && <Badge tone="emerald">Default</Badge>}
                {!a.active && <Badge tone="grey">Off</Badge>}
                <Badge tone={a.status === "ok" ? "green" : a.status === "error" ? "red" : "amber"} dot>{a.status === "ok" ? "Connected" : a.status === "error" ? "Error" : "Not tested"}</Badge>
                <ActionForm action={testVoiceAccount} inline submit="Test now" pendingText="Testing…" variant="btn-ghost"><input type="hidden" name="id" value={a.id} /></ActionForm>
              </span>
            </CardHeader>
            {a.lastError && <p className="mb-3 rounded-lg bg-failed/10 px-3 py-2 text-sm text-ink">Last error: {a.lastError}</p>}
            {a.accountInfo && typeof a.accountInfo === "object" && !Array.isArray(a.accountInfo) && (
              <p className="mb-3 text-xs text-muted">Last test {a.lastTestedAt ? formatDateTime(a.lastTestedAt, "Asia/Kolkata") : ""}: {String((a.accountInfo as Record<string, unknown>).latencyMs ?? "?")} ms · {String((a.accountInfo as Record<string, unknown>).assistants ?? "?")} assistants · {String((a.accountInfo as Record<string, unknown>).phoneNumbers ?? "?")} numbers</p>
            )}

            <div className="grid grid-cols-1 gap-5 xl:grid-cols-2">
              <div>
                <p className="mb-2 text-sm font-semibold">Workspaces on this account</p>
                {a.assignedOrgs.length ? (
                  <ul className="mb-3 divide-y divide-line text-sm">
                    {a.assignedOrgs.map((o) => (
                      <li key={o.id} className="flex items-center justify-between gap-2 py-2">
                        <span>{o.name} <span className="text-xs text-muted">priority {o.priority}</span></span>
                        <ActionForm action={assignVoiceAccount} inline submit="Remove" variant="btn-ghost">
                          <input type="hidden" name="id" value={a.id} /><input type="hidden" name="orgId" value={o.id} /><input type="hidden" name="remove" value="1" />
                        </ActionForm>
                      </li>
                    ))}
                  </ul>
                ) : <p className="mb-3 text-sm text-muted">{a.isDefault ? "Every workspace without its own account uses this one." : "None yet."}</p>}
                <ActionForm action={assignVoiceAccount} inline submit="Assign">
                  <input type="hidden" name="id" value={a.id} />
                  <select name="orgId" className="input h-9 w-56 text-[0.82rem]" aria-label="Workspace">
                    {orgs.map((o) => <option key={o.id} value={o.id}>{o.name}{o.kind === "sub_merchant" ? " (sub)" : ""}</option>)}
                  </select>
                  <input name="priority" defaultValue="0" inputMode="numeric" className="input h-9 w-16 text-[0.82rem]" aria-label="Priority (0 = first)" title="Priority: 0 = first choice" />
                </ActionForm>
              </div>
              <details>
                <summary className="cursor-pointer text-sm font-semibold text-primary">Edit / replace key</summary>
                <ActionForm action={editVoiceAccount} className="mt-3">
                  <input type="hidden" name="id" value={a.id} />
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <Field label="Name"><input name="label" defaultValue={a.label} maxLength={80} className="input mt-1.5" /></Field>
                    <Field label="New private key" hint="Leave empty to keep the saved key."><input name="apiKey" type="password" autoComplete="off" className="input mt-1.5 font-mono" /></Field>
                    <Field label="Public key"><input name="publicKey" autoComplete="off" className="input mt-1.5 font-mono" placeholder={a.hasPublicKey ? "(saved — leave as is or replace)" : ""} /></Field>
                    <Field label="Max calls at once"><input name="maxConcurrent" defaultValue={a.maxConcurrent ?? ""} inputMode="numeric" className="input mt-1.5" /></Field>
                  </div>
                  <div className="mt-3 flex flex-wrap gap-4 text-sm">
                    <label className="flex items-center gap-2"><input type="checkbox" name="active" defaultChecked={a.active} /> Active</label>
                    <label className="flex items-center gap-2"><input type="checkbox" name="isDefault" defaultChecked={a.isDefault} /> Default account</label>
                  </div>
                </ActionForm>
                <div className="mt-3"><ActionForm action={removeVoiceAccount} inline submit="Delete account" variant="btn-danger"><input type="hidden" name="id" value={a.id} /></ActionForm></div>
              </details>
            </div>
          </Card>
        )) : <Empty>No Vapi accounts added here yet. Workspaces use the key on the Provider Keys page until you add one.</Empty>}
      </div>

      <Card className="mt-5">
        <CardHeader title="How account selection works" icon={KeyRound} />
        <ul className="list-disc space-y-1.5 pl-5 text-sm text-ink-2">
          <li>A workspace uses its own assigned accounts (lowest priority number first), else its merchant&apos;s, else the default account, else the Provider Keys page.</li>
          <li>Accounts marked <b>Error</b> by a test are tried last. Inactive accounts are never used.</li>
          <li>Assistants and phone numbers live inside one Vapi account. After moving a workspace to another account, press <b>Activate agents</b> on its workspace page so its assistants are created there.</li>
          <li>The live demo and quick test calls carry their own assistant, so they fall back to the next account automatically if one fails.</li>
        </ul>
      </Card>
    </>
  );
}

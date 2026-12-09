import type { Metadata } from "next";
import { BarChart3, Cpu, KeyRound, Plus, Users } from "lucide-react";
import { requirePlatformAdmin } from "@/lib/auth/platform";
import { LLM_PROVIDERS, LLM_PROVIDER_IDS } from "@/lib/ai/providers";
import { listRegistry, modelUsage } from "@/lib/ai/registry";
import { prisma } from "@/lib/db";
import { formatDateTime } from "@/lib/util";
import { ActionForm } from "../../_components/ActionForm";
import { Badge, Card, CardHeader, Empty, PageTitle } from "../../_components/ui";
import { addLlmModelAction, saveLlmProviderAction, setOrgModelsAction, testLlmProviderAction, updateLlmModelAction } from "../platform-actions";

export const metadata: Metadata = { title: "AI models" };
export const dynamic = "force-dynamic";

const Field = ({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) => (
  <label className="block"><span className="text-sm font-semibold">{label}</span>{children}{hint && <span className="mt-1 block text-xs text-muted">{hint}</span>}</label>
);
const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** LLM providers (keys, tests), the models agents may use (settings, defaults), assignment to workspaces, usage. */
export default async function AiModelsPage({ searchParams }: { searchParams: Promise<{ org?: string }> }) {
  await requirePlatformAdmin();
  const sp = await searchParams;
  const [providers, usage, orgs] = await Promise.all([
    listRegistry(),
    modelUsage(new Date(Date.now() - 30 * 86_400_000)),
    prisma.organization.findMany({ where: { usePlatformKeys: false }, orderBy: [{ kind: "asc" }, { name: "asc" }], select: { id: true, name: true, kind: true }, take: 500 }),
  ]);
  const allModels = providers.flatMap((p) => p.models.map((m) => ({ ...m, providerName: p.label, providerId: p.provider })));
  const selectedOrg = Number(sp.org) || orgs[0]?.id || 0;
  const assigned = selectedOrg ? new Set((await prisma.llmModelAssignment.findMany({ where: { organizationId: selectedOrg }, select: { modelId: true } })).map((a) => a.modelId)) : new Set<string>();
  const missing = LLM_PROVIDER_IDS.filter((id) => !providers.some((p) => p.provider === id));

  return (
    <>
      <PageTitle eyebrow="Platform" title="AI models" sub="Which AI providers and models your voice agents may use. A model is accepted only if the voice platform supports it and — when you save a key — the provider confirms your key can use it." />

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        {providers.map((p) => (
          <Card key={p.id}>
            <CardHeader title={p.label} sub={`${p.hasKey ? `Key ${p.keyHint}` : "No key: calls use the voice platform's own model access"}${p.lastTestedAt ? ` · tested ${formatDateTime(p.lastTestedAt, "Asia/Kolkata")}` : ""}`} icon={Cpu}>
              <span className="flex items-center gap-2">
                {!p.active && <Badge tone="grey">Off</Badge>}
                <Badge tone={p.status === "ok" ? "green" : p.status === "error" ? "red" : "amber"} dot>{p.status === "ok" ? "Key works" : p.status === "error" ? "Error" : "Not tested"}</Badge>
                {p.hasKey && <ActionForm action={testLlmProviderAction} inline submit="Test" pendingText="Testing…" variant="btn-ghost"><input type="hidden" name="id" value={p.id} /></ActionForm>}
              </span>
            </CardHeader>
            {p.lastError && <p className="mb-3 rounded-lg bg-failed/10 px-3 py-2 text-sm">Last error: {p.lastError}</p>}
            <ActionForm action={saveLlmProviderAction} inline submit={p.hasKey ? "Replace key" : "Save key"} pendingText="Testing…">
              <input type="hidden" name="provider" value={p.provider} />
              <input type="hidden" name="active" value="true" />
              <input name="apiKey" type="password" autoComplete="off" placeholder={LLM_PROVIDERS[p.provider as keyof typeof LLM_PROVIDERS]?.keyHint ?? "API key"} className="input h-9 w-64 font-mono text-[0.82rem]" aria-label="API key" />
            </ActionForm>
            {p.hasKey && <div className="mt-2"><ActionForm action={saveLlmProviderAction} inline submit="Remove key" variant="btn-ghost"><input type="hidden" name="provider" value={p.provider} /><input type="hidden" name="removeKey" value="1" /></ActionForm></div>}
          </Card>
        ))}
        {missing.length > 0 && (
          <Card>
            <CardHeader title="Add a provider" sub="Then add its models below" icon={KeyRound} />
            <ActionForm action={saveLlmProviderAction} inline submit="Add provider">
              <select name="provider" className="input h-9 w-56 text-[0.82rem]" aria-label="Provider">
                {missing.map((id) => <option key={id} value={id}>{LLM_PROVIDERS[id].label}</option>)}
              </select>
              <input name="apiKey" type="password" autoComplete="off" placeholder="API key (optional)" className="input h-9 w-56 font-mono text-[0.82rem]" aria-label="API key" />
            </ActionForm>
          </Card>
        )}
      </div>

      <Card className="mt-5">
        <CardHeader title="Add a model" sub="Use the provider's exact model id. Temperature and max tokens are sent to the assistant on the next “Activate agents”." icon={Plus} />
        {providers.length ? (
          <ActionForm action={addLlmModelAction} submit="Add model" pendingText="Checking with the provider…" resetOnOk>
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              <Field label="Provider"><select name="providerId" className="input mt-1.5">{providers.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}</select></Field>
              <Field label="Model id" hint="e.g. gpt-4.1-mini, claude-haiku-5-5, gemini-2.5-flash"><input name="model" required maxLength={80} className="input mt-1.5 font-mono" list="supported-models" /></Field>
              <Field label="Label"><input name="label" maxLength={80} className="input mt-1.5" placeholder="Fast & cheap" /></Field>
              <Field label="Temperature (0–2)"><input name="temperature" inputMode="decimal" className="input mt-1.5" placeholder="0.5" /></Field>
              <Field label="Max tokens per reply"><input name="maxTokens" inputMode="numeric" className="input mt-1.5" placeholder="220" /></Field>
              <Field label="Input price (US cents / 1M tokens)"><input name="inputUsdCentsPer1M" inputMode="numeric" className="input mt-1.5" /></Field>
              <Field label="Output price (US cents / 1M tokens)"><input name="outputUsdCentsPer1M" inputMode="numeric" className="input mt-1.5" /></Field>
            </div>
            <datalist id="supported-models">{LLM_PROVIDER_IDS.flatMap((id) => LLM_PROVIDERS[id].models.map((m) => <option key={`${id}:${m.id}`} value={m.id}>{LLM_PROVIDERS[id].label}</option>))}</datalist>
            <label className="mt-3 flex items-center gap-2 text-sm"><input type="checkbox" name="isDefault" /> Default model for new agents</label>
          </ActionForm>
        ) : <Empty>Add a provider first.</Empty>}
      </Card>

      <Card className="mt-5" flush>
        <div className="p-4 sm:p-5"><CardHeader title="Models" sub={`${allModels.length} registered · no models = agents may use every supported model`} icon={Cpu} /></div>
        {allModels.length ? (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[820px] text-sm">
              <thead><tr className="border-y border-line text-left text-xs text-muted"><th className="px-4 py-2.5 sm:px-5">Model</th><th className="px-3 py-2.5">Settings</th><th className="px-3 py-2.5">Workspaces</th><th className="px-4 py-2.5 sm:px-5" /></tr></thead>
              <tbody className="divide-y divide-line">
                {allModels.map((m) => (
                  <tr key={m.id}>
                    <td className="px-4 py-3 sm:px-5"><span className="font-mono font-semibold">{m.model}</span> {m.isDefault && <Badge tone="emerald">Default</Badge>} {!m.enabled && <Badge tone="grey">Disabled</Badge>}<span className="block text-xs text-muted">{m.providerName} · {m.label}</span></td>
                    <td className="px-3 py-3">
                      <ActionForm action={updateLlmModelAction} inline submit="Save">
                        <input type="hidden" name="id" value={m.id} />
                        <input name="temperature" defaultValue={m.temperature ?? ""} className="input h-8 w-16 text-xs" aria-label="Temperature" title="Temperature" />
                        <input name="maxTokens" defaultValue={m.maxTokens ?? ""} className="input h-8 w-20 text-xs" aria-label="Max tokens" title="Max tokens" />
                        <label className="flex items-center gap-1 text-xs"><input type="checkbox" name="enabled" defaultChecked={m.enabled} /> On</label>
                        <label className="flex items-center gap-1 text-xs"><input type="checkbox" name="isDefault" defaultChecked={m.isDefault} /> Default</label>
                      </ActionForm>
                    </td>
                    <td className="px-3 py-3 text-muted">{m._count.assignments || "all"}</td>
                    <td className="px-4 py-3 text-right sm:px-5"><ActionForm action={updateLlmModelAction} inline submit="Remove" variant="btn-ghost"><input type="hidden" name="id" value={m.id} /><input type="hidden" name="delete" value="1" /></ActionForm></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <div className="p-4 pt-0 sm:p-5 sm:pt-0"><Empty>No models registered. Agents may use any model the voice platform supports.</Empty></div>}
      </Card>

      {allModels.length > 0 && orgs.length > 0 && (
        <Card className="mt-5">
          <CardHeader title="Models per workspace" sub="Tick the models a workspace's agents may use. None ticked = every enabled model. Sub-merchants inherit their merchant's list." icon={Users} />
          <form action="/app/admin/ai-models" className="mb-3 flex gap-2">
            <select name="org" defaultValue={selectedOrg} className="input h-9 w-72 text-[0.82rem]" aria-label="Workspace">{orgs.map((o) => <option key={o.id} value={o.id}>{o.name}{o.kind === "sub_merchant" ? " (sub)" : ""}</option>)}</select>
            <button className="btn btn-ghost btn-sm" type="submit">Open</button>
          </form>
          <ActionForm action={setOrgModelsAction} submit="Save models for this workspace">
            <input type="hidden" name="orgId" value={selectedOrg} />
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3">
              {allModels.map((m) => (
                <label key={m.id} className="soft flex items-center gap-2 rounded-lg px-3 py-2 text-sm"><input type="checkbox" name="modelIds" value={m.id} defaultChecked={assigned.has(m.id)} /> <span className="font-mono">{m.model}</span> <span className="text-xs text-muted">{m.providerName}</span></label>
              ))}
            </div>
          </ActionForm>
        </Card>
      )}

      <Card className="mt-5">
        <CardHeader title="Model usage (30 days)" sub="From calls stamped with the model they used. Cost = what the voice platform reported for those calls (all parts)." icon={BarChart3} />
        {usage.length ? (
          <table className="w-full text-sm">
            <thead><tr className="text-left text-xs text-muted"><th className="py-2">Model</th><th className="py-2 text-right">Calls</th><th className="py-2 text-right">Minutes</th><th className="py-2 text-right">Provider cost</th></tr></thead>
            <tbody className="divide-y divide-line">{usage.map((u) => <tr key={u.model}><td className="py-2 font-mono">{u.model}</td><td className="digits py-2 text-right">{u.calls}</td><td className="digits py-2 text-right">{u.minutes}</td><td className="digits py-2 text-right">{usd(u.costCents)}</td></tr>)}</tbody>
          </table>
        ) : <Empty>No model usage recorded yet. New calls are stamped with their model.</Empty>}
      </Card>
    </>
  );
}

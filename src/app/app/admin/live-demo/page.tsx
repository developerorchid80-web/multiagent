import type { Metadata } from "next";
import { ExternalLink, Radio, Activity } from "lucide-react";
import { requirePlatformAdmin } from "@/lib/auth/platform";
import { LANGUAGES, VAPI_VOICES } from "@/lib/agent-config";
import { LLM_PROVIDERS, LLM_PROVIDER_IDS } from "@/lib/ai/providers";
import { prisma } from "@/lib/db";
import { loadLiveDemoConfig } from "@/lib/live-demo";
import { ActionForm } from "../../_components/ActionForm";
import { Card, CardHeader, PageTitle, Stat } from "../../_components/ui";
import { saveLiveDemo } from "../platform-actions";

export const metadata: Metadata = { title: "Live demo studio" };
export const dynamic = "force-dynamic";

const Field = ({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) => (
  <label className="block"><span className="text-sm font-semibold">{label}</span>{children}{hint && <span className="mt-1 block text-xs text-muted">{hint}</span>}</label>
);

/** Configure the public real-time voice demo at /live: model, voice, prompt, language and usage limits. */
export default async function LiveDemoAdmin() {
  await requirePlatformAdmin();
  const c = await loadLiveDemoConfig();
  const day = new Date(Date.now() - 86_400_000);
  const [today, agg] = await Promise.all([
    prisma.liveDemoSession.count({ where: { startedAt: { gte: day } } }),
    prisma.liveDemoSession.aggregate({ where: { startedAt: { gte: new Date(Date.now() - 30 * 86_400_000) } }, _count: { _all: true }, _sum: { durationSec: true } }),
  ]);
  return (
    <>
      <PageTitle eyebrow="Platform" title="Live demo studio" sub="A public, real-time voice conversation with an AI agent at /live. It runs on your platform voice account, so its length and usage are capped here.">
        <a href="/live" target="_blank" rel="noopener" className="btn btn-ghost btn-sm"><ExternalLink size={15} /> Open /live</a>
      </PageTitle>
      <div className="mb-5 grid grid-cols-1 gap-4 sm:grid-cols-3">
        <Stat label="Conversations (24h)" value={today} hint={`limit ${c.maxSessionsPerDay} per day`} icon={Activity} />
        <Stat label="Conversations (30 days)" value={agg._count._all} icon={Radio} />
        <Stat label="Talk time (30 days)" value={`${Math.round((agg._sum.durationSec ?? 0) / 60)} min`} hint="Billed to the platform's voice account" />
      </div>
      <Card>
        <CardHeader title="Demo agent" sub="Changes apply to the next conversation" icon={Radio} />
        <ActionForm action={saveLiveDemo} submit="Save">
          <label className="mb-4 flex items-center gap-2 text-sm font-semibold"><input type="checkbox" name="enabled" defaultChecked={c.enabled} /> Live demo switched on</label>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
            <Field label="Page title"><input name="title" defaultValue={c.title} required maxLength={120} className="input mt-1.5" /></Field>
            <Field label="Agent name"><input name="agentName" defaultValue={c.agentName} required maxLength={60} className="input mt-1.5" /></Field>
            <Field label="AI model" hint="Supported by the voice platform.">
              <select name="llm" defaultValue={`${c.llmProvider}|${c.llmModel}`} className="input mt-1.5">
                {LLM_PROVIDER_IDS.map((p) => (
                  <optgroup key={p} label={LLM_PROVIDERS[p].label}>
                    {LLM_PROVIDERS[p].models.map((m) => <option key={m.id} value={`${p}|${m.id}`}>{m.label}</option>)}
                  </optgroup>
                ))}
              </select>
            </Field>
            <Field label="Voice"><select name="voiceId" defaultValue={c.voiceId} className="input mt-1.5">{VAPI_VOICES.map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}</select></Field>
            <Field label="Language"><select name="language" defaultValue={c.language} className="input mt-1.5">{LANGUAGES.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}</select></Field>
            <Field label="Temperature (0–1.5)" hint="Ignored for Anthropic models."><input name="temperature" defaultValue={c.temperature} inputMode="decimal" className="input mt-1.5" /></Field>
            <Field label="Max length (seconds)"><input name="maxDurationSec" defaultValue={c.maxDurationSec} inputMode="numeric" className="input mt-1.5" /></Field>
            <Field label="Per visitor per hour"><input name="perIpPerHour" defaultValue={c.perIpPerHour} inputMode="numeric" className="input mt-1.5" /></Field>
            <Field label="Max conversations per day"><input name="maxSessionsPerDay" defaultValue={c.maxSessionsPerDay} inputMode="numeric" className="input mt-1.5" /></Field>
          </div>
          <div className="mt-3 space-y-3">
            <Field label="First message"><input name="firstMessage" defaultValue={c.firstMessage} required maxLength={400} className="input mt-1.5" /></Field>
            <Field label="System prompt" hint="Kept on the server; never sent to the browser."><textarea name="systemPrompt" defaultValue={c.systemPrompt} required rows={8} maxLength={8000} className="input mt-1.5 font-mono text-[0.8rem]" /></Field>
          </div>
        </ActionForm>
      </Card>
    </>
  );
}

import "server-only";
import { prisma } from "./db";
import { DEMO_INDUSTRIES, DEMO_PROFILES, type DemoIndustry } from "./demo-content";
import { orgKeys } from "./org";
import { getSettings } from "./settings";
import { vapiApi } from "./vapi";

export type DemoVoice = { enabled: boolean; agents: Partial<Record<DemoIndustry, { agentName: string }>> };

/** The platform owner's agents marked "Use in website demo" (one per industry). */
async function demoAgents() {
  const org = await prisma.organization.findFirst({ where: { usePlatformKeys: true, active: true }, orderBy: { id: "asc" }, select: { id: true, usePlatformKeys: true } });
  if (!org) return null;
  const rows = await prisma.agent.findMany({
    where: { organizationId: org.id, isDemo: true, active: true, vapiAssistantId: { not: null }, industry: { in: DEMO_INDUSTRIES } },
    select: { industry: true, vapiAssistantId: true, agentName: true },
  });
  return { org, rows };
}

/**
 * Which industries offer the live AI voice call on /demo. Nothing about the voice platform reaches the
 * browser: the call itself is created on the server (startDemoCall) and the page only joins its room.
 */
export async function demoVoice(): Promise<DemoVoice> {
  try {
    const found = await demoAgents();
    if (!found) return { enabled: false, agents: {} };
    const key = (await orgKeys(found.org, await getSettings(found.org.id))).vapiPublicKey;
    if (!key) return { enabled: false, agents: {} };
    const agents: DemoVoice["agents"] = {};
    for (const r of found.rows) agents[r.industry as DemoIndustry] = { agentName: r.agentName };
    return { enabled: found.rows.length > 0, agents };
  } catch (e) {
    console.error("[demo voice]", e instanceof Error ? e.message : e);
    return { enabled: false, agents: {} };
  }
}

/** Create a 3-minute website demo call on the server with the platform's key; returns only the room address. */
export async function startDemoCall(industry: string): Promise<{ id: string; webCallUrl: string } | null> {
  const found = await demoAgents();
  const agent = found?.rows.find((r) => r.industry === industry);
  if (!found || !agent?.vapiAssistantId) return null;
  const key = (await orgKeys(found.org, await getSettings(found.org.id))).vapiPublicKey;
  if (!key) return null;
  const call = await vapiApi<{ id?: string; webCallUrl?: string }>(key, "POST", "/call/web", {
    assistantId: agent.vapiAssistantId,
    assistantOverrides: {
      // The greeting says "thank you for calling {{businessName}}, this is {{agentName}}".
      variableValues: { businessName: DEMO_PROFILES[industry as DemoIndustry]?.business ?? "", agentName: agent.agentName, customerName: "", company: "", city: "", notes: "Website demo visitor." },
      maxDurationSeconds: 180,
      metadata: { orgId: found.org.id, demo: true },
    },
    roomDeleteOnUserLeaveEnabled: true,
  });
  return call.id && call.webCallUrl ? { id: call.id, webCallUrl: call.webCallUrl } : null;
}

import "server-only";
import { orgKeys, type Org } from "./org";
import { getSettings } from "./settings";
import { vapiApi, vapiSignedRecordingUrl, type VapiCall } from "./vapi";

/**
 * Read one call from Vapi with the platform key. All workspaces share the platform's Vapi account, so a call
 * is only returned when it really belongs to `org`: its assistant is one of the workspace's agents, its
 * number is one of the workspace's numbers, or the server stamped the workspace id on it when it was created.
 */

export type RemoteCall = VapiCall & Record<string, unknown> & {
  assistant?: { metadata?: Record<string, unknown> };
  assistantOverrides?: { metadata?: Record<string, unknown> };
  metadata?: Record<string, unknown>;
};

const VAPI_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function callBelongsTo(org: Org, call: RemoteCall): Promise<boolean> {
  const stamped = call.assistantOverrides?.metadata?.orgId ?? call.assistant?.metadata?.orgId ?? call.metadata?.orgId;
  if (stamped !== undefined) return String(stamped) === String(org.id);
  if (call.assistantId && (await org.db.agent.findFirst({ where: { vapiAssistantId: call.assistantId }, select: { id: true } }))) return true;
  if (call.phoneNumberId) {
    if (await org.db.phoneNumber.findFirst({ where: { vapiPhoneNumberId: call.phoneNumberId }, select: { id: true } })) return true;
    if (await org.db.agent.findFirst({ where: { vapiPhoneNumbers: { contains: call.phoneNumberId } }, select: { id: true } })) return true;
  }
  return false;
}

export async function fetchVapiCall(org: Org, externalId: string): Promise<RemoteCall | null> {
  if (!VAPI_ID.test(externalId)) return null;
  const key = (await orgKeys(org, await getSettings(org.id))).vapiApiKey;
  if (!key) return null;
  let call: RemoteCall;
  try {
    call = await vapiApi<RemoteCall>(key, "GET", `/call/${externalId}`);
  } catch {
    return null;
  }
  return (await callBelongsTo(org, call)) ? call : null;
}

export async function fetchVapiRecordingUrl(org: Org, externalId: string): Promise<string | null> {
  if (!VAPI_ID.test(externalId)) return null;
  const key = (await orgKeys(org, await getSettings(org.id))).vapiApiKey;
  if (!key) return null;
  return vapiSignedRecordingUrl(key, externalId);
}

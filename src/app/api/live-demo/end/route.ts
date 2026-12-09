import { NextResponse, type NextRequest } from "next/server";
import { endLiveDemo } from "@/lib/live-demo";
import { hit, requestIp } from "@/lib/rate-limit";

/** Public: the visitor ended a demo conversation. Only the session id is accepted; the length is read server-side. */
export const dynamic = "force-dynamic";

function isSameOrigin(req: NextRequest): boolean {
  const host = req.headers.get("host");
  if (!host) return false;
  const source = req.headers.get("origin") || req.headers.get("referer");
  if (!source) return false;
  try {
    return new URL(source).host === host;
  } catch {
    return false;
  }
}

export async function POST(req: NextRequest) {
  if (!isSameOrigin(req)) return NextResponse.json({ ok: false }, { status: 403 });
  if (!hit(`live-demo-end:${requestIp(req.headers)}`, 30, 60 * 60_000).ok) return NextResponse.json({ ok: false }, { status: 429 });
  let id = "";
  try {
    id = String(((await req.json()) as { sessionId?: unknown }).sessionId ?? "");
  } catch {
    /* empty body */
  }
  if (!/^[0-9a-f-]{36}$/i.test(id)) return NextResponse.json({ ok: false }, { status: 400 });
  await endLiveDemo(id).catch(() => undefined);
  return NextResponse.json({ ok: true });
}

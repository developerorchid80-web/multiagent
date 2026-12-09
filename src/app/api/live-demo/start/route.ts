import { NextResponse, type NextRequest } from "next/server";
import { DemoError, startLiveDemo } from "@/lib/live-demo";
import { logOps } from "@/lib/ops";
import { hit, requestIp } from "@/lib/rate-limit";

/**
 * Public: starts one live demo conversation (/live). Returns only the call-room address; the assistant, model,
 * prompt and keys stay on the server. Limited per visitor (memory + database) and per day (database).
 */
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
  // Same-origin only: another site cannot spend the platform's voice credit from its own page.
  if (!isSameOrigin(req)) return NextResponse.json({ error: "Not allowed." }, { status: 403 });
  const ip = requestIp(req.headers);
  if (!hit(`live-demo:${ip}`, 10, 60 * 60_000).ok) return NextResponse.json({ error: "Too many attempts. Please try again later." }, { status: 429 });
  try {
    return NextResponse.json(await startLiveDemo(ip));
  } catch (e) {
    if (e instanceof DemoError) {
      if (e.status >= 500) await logOps("test_call", `live demo: ${e.message}`);
      return NextResponse.json({ error: e.message }, { status: e.status });
    }
    await logOps("test_call", `live demo: ${e instanceof Error ? e.message : e}`);
    return NextResponse.json({ error: "The live demo could not start. Please try again in a moment." }, { status: 502 });
  }
}

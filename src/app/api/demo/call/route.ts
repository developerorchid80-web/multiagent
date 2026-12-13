import { NextResponse, type NextRequest } from "next/server";
import { DEMO_INDUSTRIES } from "@/lib/demo-content";
import { startDemoCall } from "@/lib/demo-voice";
import { logOps } from "@/lib/ops";
import { hit, requestIp } from "@/lib/rate-limit";

/**
 * Public: starts the live AI voice call of the website demo. The call is created here with the platform's
 * private key (nothing about the voice platform reaches the browser), limited to 3 minutes and to a few
 * calls per visitor per hour, because it uses the platform owner's credit.
 */
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  const ip = requestIp(req.headers);
  // hit() returns { ok }: the object itself is always truthy, so check .ok (the limit was never enforced before).
  if (!hit(`demo-call:${ip}`, 4, 60 * 60_000).ok) return NextResponse.json({ error: "You have used the live demo a few times already. Please try again later." }, { status: 429 });
  const raw = await req.text();
  if (Buffer.byteLength(raw, "utf8") > 16_384) return NextResponse.json({ error: "Request body is too large." }, { status: 413 });
  let body: { industry?: unknown } | null;
  try {
    body = raw ? (JSON.parse(raw) as { industry?: unknown } | null) : {};
  } catch {
    return NextResponse.json({ error: "Invalid JSON." }, { status: 400 });
  }
  const industry = String(body?.industry ?? "");
  if (!(DEMO_INDUSTRIES as readonly string[]).includes(industry)) return NextResponse.json({ error: "Unknown demo." }, { status: 400 });
  try {
    const call = await startDemoCall(industry);
    if (!call) return NextResponse.json({ error: "The live call is not available right now." }, { status: 503 });
    return NextResponse.json(call);
  } catch (e) {
    await logOps("test_call", `website demo: ${e instanceof Error ? e.message : e}`);
    return NextResponse.json({ error: "The live call could not start. Try again in a moment." }, { status: 502 });
  }
}

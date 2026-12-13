import { NextResponse, type NextRequest } from "next/server";
import { GOOGLE_STATE_COOKIE, GOOGLE_STATE_TTL, googleAuthConfigured, startGoogleAuth } from "@/lib/auth/google";
import { hit, requestIp } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

/** GET /api/auth/google?intent=login|signup&next=/app/…&industry=… → redirect to Google's account chooser. */
export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  const intent = q.get("intent") === "signup" ? "signup" : "login";
  const back = new URL(intent === "signup" ? "/signup" : "/login", req.nextUrl.origin);
  if (!googleAuthConfigured()) {
    back.searchParams.set("error", "google_off");
    return NextResponse.redirect(back);
  }
  const ip = requestIp(req.headers);
  if (!hit(`google-start:${ip}`, 30, 15 * 60_000).ok) {
    back.searchParams.set("error", "google_busy");
    return NextResponse.redirect(back);
  }
  const { url, cookie } = await startGoogleAuth({
    intent,
    next: (q.get("next") ?? "").slice(0, 200),
    industry: (q.get("industry") ?? "").slice(0, 40),
  });
  const res = NextResponse.redirect(url);
  res.cookies.set(GOOGLE_STATE_COOKIE, cookie, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    // Lax: the cookie comes back on Google's top-level redirect to our callback.
    sameSite: "lax",
    path: "/api/auth/google",
    maxAge: GOOGLE_STATE_TTL,
  });
  res.headers.set("Cache-Control", "no-store");
  return res;
}

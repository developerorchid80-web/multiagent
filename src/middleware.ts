import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE, verifySession } from "@/lib/auth/session";

/**
 * The landing page is public. The portal (/app) needs a session (pages re-check the user, organization and role on the server).
 * Provider webhooks (Vapi, Dograh, Twilio) and the dialer tick check their own secrets / signatures.
 */
const SELF_AUTH_API = [
  "/api/vapi/webhook", "/api/dialer/tick", "/api/jobs/tick", "/api/health", "/api/twilio/voice", "/api/dograh/webhook",
  // Payment providers sign their webhooks; the routes verify the signature.
  "/api/billing/razorpay/webhook", "/api/billing/stripe/webhook",
];
/**
 * /api/voice/* serves custom voices (e.g. Sarvam) to the voice platform and checks the workspace webhook secret.
 * /api/v1 is the REST API: each route authenticates itself (session cookie with a same-origin check for
 * changes, or a workspace API token) through src/lib/api/auth.ts.
 * /api/auth/* is "Continue with Google" (GET only; signed state cookie + PKCE, see src/lib/auth/google.ts).
 */
const SELF_AUTH_PREFIX = ["/api/dograh/tools/", "/api/hooks/", "/api/v1/", "/api/voice/", "/api/auth/"];
/** Public API for the website (the "Talk to the bot" demo): no session, but same-origin only. */
const PUBLIC_API_PREFIX = ["/api/demo/"];

export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;
  if (
    process.env.NODE_ENV === "production" &&
    req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase() === "http"
  ) {
    const url = req.nextUrl.clone();
    url.protocol = "https:";
    return NextResponse.redirect(url, 308);
  }
  if (SELF_AUTH_API.includes(pathname) || SELF_AUTH_PREFIX.some((p) => pathname.startsWith(p))) return NextResponse.next();

  // CSRF: browser requests that change data must come from this site (server actions get the same check from Next.js).
  if (req.method !== "GET" && req.method !== "HEAD" && pathname.startsWith("/api/")) {
    const origin = req.headers.get("origin");
    let ok = false;
    try {
      ok = Boolean(origin) && new URL(origin!).host === req.headers.get("host");
    } catch {
      ok = false;
    }
    if (!ok) return NextResponse.json({ message: "Cross-site request blocked" }, { status: 403 });
  }

  if (PUBLIC_API_PREFIX.some((p) => pathname.startsWith(p))) return NextResponse.next();

  const session = await verifySession(req.cookies.get(SESSION_COOKIE)?.value);
  if (session) return NextResponse.next();
  if (pathname.startsWith("/api/")) return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
  const url = req.nextUrl.clone();
  url.pathname = "/login";
  url.search = pathname === "/app" ? "" : `?next=${encodeURIComponent(pathname)}`;
  return NextResponse.redirect(url);
}

// Only private areas run the middleware: the public landing page, sign-in and static files stay fast.
export const config = { matcher: ["/app", "/app/:path*", "/api/:path*"] };

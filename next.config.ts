import type { NextConfig } from "next";

const dev = process.env.NODE_ENV === "development";

/**
 * Daily (the WebRTC layer Vapi uses) — from Daily's CSP guide. Its fallback domains (dailywebrtc.com/.net)
 * must sit next to daily.co, or the failover is blocked. The microphone noise filter (Krisp, switched on by
 * the Vapi SDK on every call) runs as a blob: worker / audio worklet with WebAssembly: without `blob:` and
 * 'wasm-unsafe-eval' it fails and the agent never hears the caller (nor does the recording).
 * 'wasm-unsafe-eval' only allows compiling WebAssembly, not JavaScript eval.
 */
const DAILY_HOSTS = "https://*.daily.co https://*.dailywebrtc.com https://*.dailywebrtc.net";
const DAILY_SCRIPT = `${DAILY_HOSTS} blob: 'wasm-unsafe-eval'`;
const DAILY_CONNECT = `https://api.vapi.ai wss://api.vapi.ai ${DAILY_HOSTS} https://*.pluot.blue wss://*.daily.co wss://*.dailywebrtc.com wss://*.dailywebrtc.net`;

/** Content Security Policy. Voice pages (test call, voice studio, /demo) also need Vapi + Daily. */
function csp(voice: boolean) {
  return [
    "default-src 'self'",
    // Next.js needs inline bootstrap scripts; dev mode also needs eval for hot reload.
    `script-src 'self' 'unsafe-inline'${dev ? " 'unsafe-eval'" : ""}${voice ? ` ${DAILY_SCRIPT}` : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' https: blob: data:", // call recordings and voice samples
    `connect-src 'self'${dev ? " ws:" : ""}${voice ? ` ${DAILY_CONNECT}` : ""}`,
    `worker-src 'self' blob:`,
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/**
 * The billing page only: Razorpay Checkout (script + its payment frame) and the redirect to Stripe Checkout.
 * Everything else stays as strict as csp(false).
 */
function cspBilling() {
  return csp(false)
    .replace("script-src 'self' 'unsafe-inline'", "script-src 'self' 'unsafe-inline' https://checkout.razorpay.com")
    .replace("img-src 'self' data: blob:", "img-src 'self' data: blob: https://cdn.razorpay.com")
    .replace("connect-src 'self'", "connect-src 'self' https://api.razorpay.com https://lumberjack.razorpay.com")
    .replace("frame-src 'none'", "frame-src https://api.razorpay.com https://checkout.razorpay.com")
    .replace("form-action 'self'", "form-action 'self' https://checkout.stripe.com https://billing.stripe.com");
}

const common = [
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "X-DNS-Prefetch-Control", value: "off" },
  { key: "X-Permitted-Cross-Domain-Policies", value: "none" },
  { key: "Origin-Agent-Cluster", value: "?1" },
];

// Private pages and API answers are never stored by browsers or shared caches.
const noStore = [{ key: "Cache-Control", value: "private, no-store, max-age=0" }];

const noindex = [{ key: "X-Robots-Tag", value: "noindex, nofollow" }];

const nextConfig: NextConfig = {
  // A second build folder lets a dev server run next to a production one (local testing only).
  distDir: process.env.NEXT_DIST_DIR || ".next",
  poweredByHeader: false,
  // No source maps in the browser: the app's code and logic are not published.
  productionBrowserSourceMaps: false,
  compress: true,
  experimental: { serverActions: { bodySizeLimit: "5mb" }, optimizePackageImports: ["lucide-react"] },
  async headers() {
    return [
      // Later entries override earlier ones for the same header.
      // The microphone is allowed for this site's own pages on every route: the browser keeps the policy of the
      // page that was loaded first, so a per-page rule broke the mic after an in-app link. The browser still asks
      // the user, and third-party frames never get it.
      { source: "/:path*", headers: [...common, { key: "Content-Security-Policy", value: csp(false) }, { key: "Permissions-Policy", value: "camera=(), geolocation=(), microphone=(self)" }] },
      // Voice pages open a Vapi web call (Daily). They reload themselves once after an in-app link (FreshDocument)
      // so this wider policy applies.
      { source: "/app/test-call", headers: [{ key: "Content-Security-Policy", value: csp(true) }] },
      // Voice Studio plays real samples through a short Vapi web call (Daily + microphone permission).
      { source: "/app/voice-studio", headers: [{ key: "Content-Security-Policy", value: csp(true) }] },
      // Billing: Razorpay Checkout opens payment pop-ups (netbanking / 3-D Secure), so allow pop-ups to talk back.
      { source: "/app/billing", headers: [{ key: "Content-Security-Policy", value: cspBilling() }, { key: "Cross-Origin-Opener-Policy", value: "same-origin-allow-popups" }] },
      // The public "Talk to the bot" demo: microphone (browser speech + Vapi voice call) on this page only.
      { source: "/demo", headers: [{ key: "Content-Security-Policy", value: csp(true) }] },
      // The live voice demo studio: real-time Vapi web call (Daily WebRTC + microphone).
      { source: "/live", headers: [{ key: "Content-Security-Policy", value: csp(true) }] },
      // The public landing page is indexed; the portal, sign-in and API never are.
      { source: "/app/:path*", headers: [...noindex, ...noStore] },
      { source: "/app", headers: [...noindex, ...noStore] },
      { source: "/login/:path*", headers: noindex },
      { source: "/login", headers: noindex },
      { source: "/setup-mfa", headers: noindex },
      { source: "/api/:path*", headers: [...noindex, ...noStore] },
    ];
  },
};

export default nextConfig;

import { NextResponse, type NextRequest } from "next/server";
import { getUser } from "@/lib/auth/guard";
import { readReport } from "@/lib/call-logic";
import { fetchVapiCall, fetchVapiRecordingUrl } from "@/lib/vapi-call-fetch";
import { loadOrg } from "@/lib/org";
import { forOrg } from "@/lib/tenant";

/**
 * Same-origin proxy for a call recording (the page's CSP only allows connections to this site, and the
 * waveform player needs to fetch the audio). Signed-in users only, and only recordings of their own
 * organization's calls. The upstream URL must be a public https host (no localhost, IPs or private names).
 * A Vapi call whose link is missing or no longer works gets a fresh link from Vapi. `?download=1` saves a file.
 */
export const dynamic = "force-dynamic";

const MAX_BYTES = 60 * 1024 * 1024;

function safeUrl(raw: string): URL | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:") return null;
    const h = u.hostname.toLowerCase();
    if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || !h.includes(".")) return null;
    // IP literals (v4 and v6) are refused: recordings live on provider storage hostnames.
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.startsWith("[") || h.includes(":")) return null;
    return u;
  } catch {
    return null;
  }
}

/** Fetch the recording, following up to 3 redirects (provider storage often redirects to a CDN), each re-checked. */
async function fetchAudio(first: URL, range: string | null): Promise<Response | null> {
  let url: URL | null = first;
  for (let hop = 0; url && hop < 4; hop++) {
    let res: Response;
    try {
      res = await fetch(url, {
        headers: range && /^bytes=\d*-\d*$/.test(range) ? { Range: range } : {},
        signal: AbortSignal.timeout(20_000),
        redirect: "manual",
        cache: "no-store",
      });
    } catch {
      return null;
    }
    if (res.status >= 300 && res.status < 400) {
      const next = res.headers.get("location");
      url = next ? safeUrl(new URL(next, url).toString()) : null;
      continue;
    }
    return res.ok && res.body ? res : null;
  }
  return null;
}

const EXT: Record<string, string> = { "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/ogg": "ogg", "audio/webm": "webm", "audio/mp4": "m4a", "audio/x-m4a": "m4a" };

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const id = Number((await params).id);
  if (!Number.isSafeInteger(id) || id <= 0) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const db = forOrg(user.orgId);
  const call = await db.call.findUnique({ where: { id }, select: { recordingUrl: true, provider: true, externalId: true, endedAt: true } });
  if (!call) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const range = req.headers.get("range");
  const stored = call.recordingUrl ? safeUrl(call.recordingUrl) : null;
  // Unsigned Vapi R2 hipaa-recordings URLs always 400 without a pre-signed query string; skip the wasted hop.
  const isUnsignedR2 = stored ? stored.hostname.endsWith(".r2.cloudflarestorage.com") && !stored.search : false;
  let upstream = stored && !isUnsignedR2 ? await fetchAudio(stored, range) : null;

  // Missing, unsigned R2, or expired link: ask Vapi for a short-lived signed URL or the current call link.
  if (!upstream && call.provider === "vapi" && call.externalId && call.endedAt) {
    const org = await loadOrg(user.orgId);
    if (org) {
      const signed = await fetchVapiRecordingUrl(org, call.externalId);
      const signedUrl = signed ? safeUrl(signed) : null;
      if (signedUrl) upstream = await fetchAudio(signedUrl, range);
      if (!upstream) {
        const fresh = await fetchVapiCall(org, call.externalId);
        const link = fresh ? readReport(fresh).recordingUrl : null;
        const url = link ? safeUrl(link) : null;
        if (url) {
          if (link && link !== call.recordingUrl && link.length <= 600) {
            await db.call.update({ where: { id }, data: { recordingUrl: link } });
          }
          upstream = await fetchAudio(url, range);
        }
      }
    }
  }
  if (!upstream) {
    return stored || call.recordingUrl
      ? NextResponse.json({ error: "Recording unavailable" }, { status: 502 })
      : NextResponse.json({ error: "No recording" }, { status: 404 });
  }
  const length = Number(upstream.headers.get("content-length") ?? 0);
  if (length > MAX_BYTES) return NextResponse.json({ error: "Recording too large" }, { status: 413 });

  const type = (upstream.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  const contentType = /^audio\//.test(type) ? type : "audio/wav";
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    "Cache-Control": "private, max-age=300",
    "X-Content-Type-Options": "nosniff",
    "Accept-Ranges": upstream.headers.get("accept-ranges") ?? "bytes",
  };
  if (req.nextUrl.searchParams.has("download")) headers["Content-Disposition"] = `attachment; filename="call-${id}.${EXT[contentType] ?? "wav"}"`;
  if (length) headers["Content-Length"] = String(length);
  const contentRange = upstream.headers.get("content-range");
  if (contentRange) headers["Content-Range"] = contentRange;
  return new NextResponse(upstream.body, { status: upstream.status === 206 ? 206 : 200, headers });
}

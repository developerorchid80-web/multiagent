"use client";

import type Vapi from "@vapi-ai/web";
import { useCallback, useEffect, useRef, useState } from "react";
import { Mic, MicOff, PhoneOff, Sparkles } from "lucide-react";
import { checkMicrophone } from "@/app/app/_components/voice-page";
import { cn } from "@/lib/util";

type Phase = "idle" | "mic" | "connecting" | "listening" | "speaking" | "ended" | "error";
type Line = { role: "user" | "agent"; text: string; final: boolean };

const PHASE_LABEL: Record<Phase, string> = {
  idle: "Ready",
  mic: "Waiting for microphone permission…",
  connecting: "Connecting…",
  listening: "Listening",
  speaking: "Speaking",
  ended: "Conversation ended",
  error: "Something went wrong",
};

const mmss = (s: number) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

/**
 * Real-time voice conversation in the browser (ElevenLabs-style studio). The server creates the call with the
 * platform's private key and returns only a room address; this page joins it with the Vapi Web SDK (WebRTC).
 * The orb reacts to the agent's real output level and to the visitor's microphone.
 */
export function LiveStudio({ agentName, maxSeconds }: { agentName: string; maxSeconds: number }) {
  const vapi = useRef<Vapi | null>(null);
  const session = useRef<string | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [lines, setLines] = useState<Line[]>([]);
  const [error, setError] = useState("");
  const [muted, setMuted] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const startedAt = useRef<number | null>(null);
  const agentLevel = useRef(0);
  const micLevel = useRef(0);
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const micStop = useRef<(() => void) | null>(null);
  const transcriptEnd = useRef<HTMLLIElement | null>(null);

  const live = phase === "connecting" || phase === "listening" || phase === "speaking";

  // ---- the visitor's microphone level (local analyser; audio never leaves except through the call itself)
  const startMicMeter = useCallback(async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new Ctx();
      const an = ctx.createAnalyser();
      an.fftSize = 512;
      ctx.createMediaStreamSource(stream).connect(an);
      const buf = new Uint8Array(an.frequencyBinCount);
      let raf = 0;
      const tick = () => {
        an.getByteTimeDomainData(buf);
        let sum = 0;
        for (const v of buf) sum += ((v - 128) / 128) ** 2;
        micLevel.current = Math.min(1, Math.sqrt(sum / buf.length) * 4);
        raf = requestAnimationFrame(tick);
      };
      tick();
      micStop.current = () => {
        cancelAnimationFrame(raf);
        stream.getTracks().forEach((t) => t.stop());
        void ctx.close();
        micLevel.current = 0;
      };
    } catch {
      /* the meter is decoration; the call itself reports microphone errors */
    }
  }, []);

  // ---- the orb
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const g = c.getContext("2d");
    if (!g) return;
    let raf = 0;
    let smooth = 0;
    let t = 0;
    const draw = () => {
      const dpr = window.devicePixelRatio || 1;
      const size = c.clientWidth;
      if (c.width !== size * dpr) { c.width = size * dpr; c.height = size * dpr; }
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, size, size);
      const target = Math.max(agentLevel.current, muted ? 0 : micLevel.current * 0.8);
      smooth += (target - smooth) * 0.18;
      t += 0.012 + smooth * 0.05;
      const cx = size / 2;
      const base = size * 0.27;
      const speaking = agentLevel.current > micLevel.current;
      for (let ring = 3; ring >= 0; ring--) {
        const r = base * (1 + ring * 0.13) + smooth * size * 0.09 * (ring + 1) * 0.5;
        g.beginPath();
        for (let a = 0; a <= Math.PI * 2 + 0.01; a += Math.PI / 90) {
          const wobble = Math.sin(a * 3 + t * (2 + ring)) * (2 + smooth * 16) + Math.cos(a * 5 - t * 1.5) * (1 + smooth * 9);
          const x = cx + Math.cos(a) * (r + wobble);
          const y = cx + Math.sin(a) * (r + wobble);
          if (a === 0) g.moveTo(x, y); else g.lineTo(x, y);
        }
        g.closePath();
        const alpha = ring === 0 ? 0.95 : 0.16 / ring;
        const grad = g.createRadialGradient(cx, cx * 0.85, base * 0.2, cx, cx, r * 1.2);
        grad.addColorStop(0, speaking ? `rgba(190,242,100,${alpha})` : `rgba(125,211,252,${alpha})`);
        grad.addColorStop(1, speaking ? `rgba(16,185,129,${alpha * 0.8})` : `rgba(99,102,241,${alpha * 0.8})`);
        g.fillStyle = grad;
        g.fill();
      }
      raf = requestAnimationFrame(draw);
    };
    draw();
    return () => cancelAnimationFrame(raf);
  }, [muted]);

  // ---- timer and the hard stop at the maximum length
  useEffect(() => {
    if (!live) return;
    const id = setInterval(() => {
      if (startedAt.current) {
        const s = (Date.now() - startedAt.current) / 1000;
        setElapsed(s);
        if (s > maxSeconds + 5) void vapi.current?.stop();
      }
    }, 250);
    return () => clearInterval(id);
  }, [live, maxSeconds]);

  // Braces matter: newer browsers return a Promise from scrollIntoView, and an effect must not return one.
  useEffect(() => { transcriptEnd.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }); }, [lines]);

  const finish = useCallback(() => {
    micStop.current?.();
    micStop.current = null;
    agentLevel.current = 0;
    const id = session.current;
    session.current = null;
    if (id) void fetch("/api/live-demo/end", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionId: id }), keepalive: true }).catch(() => undefined);
  }, []);

  useEffect(() => () => { void vapi.current?.stop(); finish(); }, [finish]);

  async function start() {
    setError("");
    setLines([]);
    setElapsed(0);
    setMuted(false);
    setPhase("mic");
    const micProblem = await checkMicrophone();
    if (micProblem) { setError(micProblem); setPhase("error"); return; }
    setPhase("connecting");
    try {
      if (!vapi.current) {
        const { default: VapiClient } = await import("@vapi-ai/web");
        const v = new VapiClient("server-created-call", undefined, { avoidEval: true });
        v.on("call-start", () => { startedAt.current = Date.now(); setPhase("listening"); });
        v.on("call-end", () => { setPhase((p) => (p === "error" ? p : "ended")); finish(); });
        v.on("speech-start", () => setPhase("speaking"));
        v.on("speech-end", () => setPhase((p) => (p === "speaking" ? "listening" : p)));
        v.on("volume-level", (lvl: number) => { agentLevel.current = Math.min(1, lvl * 1.6); });
        v.on("error", () => { setError("The conversation was interrupted. Check your connection and microphone, then try again."); setPhase("error"); finish(); });
        v.on("message", (m: { type?: string; role?: string; transcript?: string; transcriptType?: string }) => {
          if (m.type !== "transcript" || !m.transcript || (m.role !== "assistant" && m.role !== "user")) return;
          const line: Line = { role: m.role === "user" ? "user" : "agent", text: m.transcript, final: m.transcriptType === "final" };
          setLines((prev) => {
            const last = prev[prev.length - 1];
            if (last && !last.final && last.role === line.role) return [...prev.slice(0, -1), line];
            return [...prev, line].slice(-60);
          });
        });
        vapi.current = v;
      }
      const res = await fetch("/api/live-demo/start", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      const made = (await res.json().catch(() => ({}))) as { sessionId?: string; id?: string; webCallUrl?: string; error?: string };
      if (!res.ok || !made.webCallUrl) {
        setError(made.error ?? "The live demo could not start. Please try again in a moment.");
        setPhase("error");
        return;
      }
      session.current = made.sessionId ?? null;
      await startMicMeter();
      await vapi.current.reconnect({ webCallUrl: made.webCallUrl, id: made.id });
    } catch {
      setError("The live demo could not start. Please try again in a moment.");
      setPhase("error");
      finish();
    }
  }

  function toggleMute() {
    const next = !muted;
    vapi.current?.setMuted(next);
    setMuted(next);
  }

  const left = Math.max(0, maxSeconds - elapsed);

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,26rem)]">
      <div className="glass relative flex flex-col items-center overflow-hidden rounded-2xl px-6 py-10 sm:py-14">
        <div className="mb-2 flex items-center gap-2 text-sm">
          <span className={cn("h-2.5 w-2.5 rounded-full", live ? "animate-pulse bg-connected" : phase === "error" ? "bg-failed" : "bg-muted")} aria-hidden />
          <span role="status" aria-live="polite" className="font-semibold">{PHASE_LABEL[phase]}</span>
          {live && startedAt.current && <span className="digits text-muted">· {mmss(elapsed)} <span className="text-xs">({mmss(left)} left)</span></span>}
        </div>
        <canvas ref={canvas} className="aspect-square w-full max-w-[22rem]" aria-label={`${agentName} voice visualizer`} role="img" />
        <p className="mt-2 text-center text-sm text-muted">{live ? (muted ? "You are muted." : phase === "speaking" ? `${agentName} is talking — just speak to interrupt.` : "Go ahead, speak naturally.") : `Talk to ${agentName} in English, Hindi or Hinglish. Up to ${Math.round(maxSeconds / 60)} minutes.`}</p>

        <div className="mt-6 flex items-center gap-3">
          {live ? (
            <>
              <button type="button" onClick={toggleMute} disabled={phase === "connecting"} className="btn btn-ghost h-12 w-12 rounded-full p-0" aria-pressed={muted} aria-label={muted ? "Unmute microphone" : "Mute microphone"}>
                {muted ? <MicOff size={20} /> : <Mic size={20} />}
              </button>
              <button type="button" onClick={() => void vapi.current?.stop()} className="btn btn-danger h-12 rounded-full px-6"><PhoneOff size={18} /> {phase === "connecting" ? "Cancel" : "End conversation"}</button>
            </>
          ) : (
            <button type="button" onClick={start} disabled={phase === "mic"} className="btn h-12 rounded-full px-7 text-base"><Sparkles size={18} /> {phase === "ended" ? "Start again" : "Start conversation"}</button>
          )}
        </div>
        {error && <p role="alert" className="mt-4 max-w-md text-center text-sm font-semibold text-rose-600">{error}</p>}
      </div>

      <div className="glass flex min-h-[22rem] flex-col rounded-2xl p-5">
        <p className="mb-3 text-sm font-semibold">Live transcript</p>
        {lines.length ? (
          <ol className="scroll-thin flex-1 space-y-2.5 overflow-y-auto pr-1" aria-live="polite">
            {lines.map((l, i) => (
              <li key={i} className={cn("flex", l.role === "user" ? "justify-end" : "justify-start")}>
                <span className={cn("max-w-[88%] rounded-2xl px-3.5 py-2 text-sm leading-relaxed", l.role === "user" ? "bg-primary text-on-primary" : "bg-subtle text-ink ring-1 ring-line", !l.final && "opacity-60")}>
                  <span className="mb-0.5 block text-[0.68rem] font-bold uppercase tracking-wide opacity-70">{l.role === "user" ? "You" : agentName}</span>
                  {l.text}
                </span>
              </li>
            ))}
            <li ref={transcriptEnd} aria-hidden />
          </ol>
        ) : (
          <p className="m-auto max-w-[16rem] text-center text-sm text-muted">The conversation appears here as you talk. Nothing is recorded.</p>
        )}
      </div>
    </div>
  );
}

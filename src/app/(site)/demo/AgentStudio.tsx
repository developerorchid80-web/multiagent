"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CalendarCheck, ChevronDown, Mic, MicOff, Phone, PhoneOff, Send } from "lucide-react";
import { VOICE_AGENTS, clipKey, clipText, type ClipId, type Gender, type Lang, type VoiceAgent } from "@/lib/voice-demo/agents";
import { cn } from "@/lib/util";

/**
 * ElevenLabs-style voice demo. Free stack, all in the browser except the AI turn:
 *  - listening: the browser's speech recognition (Chrome / Edge / Safari), English or Hindi;
 *  - thinking: /api/demo/voice (Groq → Gemini → OpenRouter → built-in FAQ bot);
 *  - speaking: a recorded Gemini-TTS clip when one fits (public/demo-voices), else the browser's own natural voice;
 *  - interruptions: the mic keeps listening while the agent talks; when the visitor speaks, the agent stops.
 */

type Phase = "idle" | "starting" | "listening" | "thinking" | "speaking" | "ended";
type Line = { role: "user" | "agent"; text: string };
type Manifest = Record<string, string>; // "real_estate/female/en/greeting" → "/demo-voices/…/greeting.wav"

type SR = { lang: string; continuous: boolean; interimResults: boolean; start(): void; stop(): void; abort(): void;
  onresult: ((e: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
  onend: (() => void) | null; onerror: ((e: { error: string }) => void) | null };

const MAX_SECONDS = 180;
const STATUS: Record<Phase, string> = { idle: "Tap to talk", starting: "Connecting…", listening: "Listening…", thinking: "Thinking…", speaking: "Speaking — just talk to interrupt", ended: "Conversation ended" };

const FEMALE_VOICE = /swara|neerja|kalpana|heera|veena|lekha|kavya|aditi|raveena|kajal|google हिन्दी|google us english|\bfemale\b|zira|aria|jenny|samantha|priya|ananya|sonia|libby|natasha|clara/i;
const MALE_VOICE = /madhur|prabhat|hemant|ravi|kunal|arjun|kabir|\bmale\b|guy|david|mark|daniel|rishi|ryan|william|liam|christopher|eric|roger/i;

function pickVoice(lang: Lang, gender: Gender): SpeechSynthesisVoice | null {
  if (typeof window === "undefined" || !window.speechSynthesis) return null;
  const all = window.speechSynthesis.getVoices();
  const inLang = all.filter((v) => (lang === "hi" ? /^hi/i.test(v.lang) : /^en-IN/i.test(v.lang)));
  const fallbackLang = all.filter((v) => (lang === "hi" ? /^hi/i.test(v.lang) : /^en/i.test(v.lang)));
  const want = gender === "female" ? FEMALE_VOICE : MALE_VOICE;
  const avoid = gender === "female" ? MALE_VOICE : FEMALE_VOICE;
  const natural = (v: SpeechSynthesisVoice) => /natural|online|neural|google/i.test(v.name);
  const byNatural = (a: SpeechSynthesisVoice, b: SpeechSynthesisVoice) => Number(natural(b)) - Number(natural(a));

  return (
    inLang.filter((v) => want.test(v.name) && !avoid.test(v.name)).sort(byNatural)[0] ??
    fallbackLang.filter((v) => want.test(v.name) && !avoid.test(v.name)).sort(byNatural)[0] ??
    inLang.filter((v) => !avoid.test(v.name)).sort(byNatural)[0] ??
    fallbackLang.filter((v) => !avoid.test(v.name)).sort(byNatural)[0] ??
    inLang[0] ??
    fallbackLang[0] ??
    null
  );
}

/** Does `heard` look like the agent's own voice coming back through the speakers? */
function isEcho(heard: string, speaking: string) {
  const words = heard.toLowerCase().split(/\s+/).filter((w) => w.length > 1);
  if (words.length < 2) return true; // too short to be a real interruption
  const said = speaking.toLowerCase();
  return words.filter((w) => said.includes(w)).length / words.length > 0.6;
}

export function AgentStudio() {
  const [agentId, setAgentId] = useState<VoiceAgent["id"]>("real_estate");
  const [gender, setGender] = useState<Gender>("female");
  const [lang, setLang] = useState<Lang>("en");
  const [phase, setPhase] = useState<Phase>("idle");
  const [lines, setLines] = useState<Line[]>([]);
  const [showTranscript, setShowTranscript] = useState(true);
  const [error, setError] = useState("");
  const [muted, setMuted] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [booked, setBooked] = useState<{ name: string; time: string } | null>(null);
  const [typed, setTyped] = useState("");
  const [supported, setSupported] = useState(true);

  const agent = useMemo(() => VOICE_AGENTS.find((a) => a.id === agentId)!, [agentId]);
  const persona = agent[gender];

  // Refs: the conversation loop runs outside React renders.
  const live = useRef(false);
  const phaseRef = useRef<Phase>("idle");
  const langRef = useRef<Lang>("en");
  const mutedRef = useRef(false);
  const history = useRef<{ role: "user" | "assistant"; content: string }[]>([]);
  const botState = useRef<unknown>(undefined);
  const recog = useRef<SR | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);
  const audioCtx = useRef<AudioContext | null>(null);
  const analyser = useRef<AnalyserNode | null>(null);
  const speakingText = useRef("");
  const level = useRef(0);
  const manifest = useRef<Manifest>({});
  const startedAt = useRef(0);
  const turnId = useRef(0);
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const transcriptEnd = useRef<HTMLLIElement | null>(null);

  const setP = (p: Phase) => { phaseRef.current = p; setPhase(p); };

  useEffect(() => {
    const w = window as unknown as { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown };
    setSupported(Boolean(w.SpeechRecognition || w.webkitSpeechRecognition));
    fetch("/demo-voices/manifest.json", { cache: "force-cache" }).then((r) => (r.ok ? r.json() : {})).then((m: Manifest) => { manifest.current = m ?? {}; }).catch(() => undefined);
    window.speechSynthesis?.getVoices(); // loads the voice list early
  }, []);

  useEffect(() => { langRef.current = lang; }, [lang]);
  useEffect(() => { mutedRef.current = muted; }, [muted]);
  // Braces matter: newer browsers return a Promise from scrollIntoView, and an effect must not return one.
  useEffect(() => { transcriptEnd.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }); }, [lines]);

  // ---------------------------------------------------------------- the orb (ElevenLabs-style gradient sphere)
  useEffect(() => {
    const c = canvas.current;
    const g = c?.getContext("2d");
    if (!c || !g) return;
    let raf = 0;
    let t = 0;
    let smooth = 0;
    const data = new Uint8Array(256);
    const draw = () => {
      const dpr = window.devicePixelRatio || 1;
      const size = c.clientWidth;
      if (c.width !== Math.round(size * dpr)) { c.width = Math.round(size * dpr); c.height = Math.round(size * dpr); }
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, size, size);
      if (analyser.current && phaseRef.current === "speaking") {
        analyser.current.getByteTimeDomainData(data);
        let s = 0;
        for (const v of data) s += ((v - 128) / 128) ** 2;
        level.current = Math.min(1, Math.sqrt(s / data.length) * 5);
      } else if (phaseRef.current === "speaking") {
        level.current = 0.35 + 0.25 * Math.abs(Math.sin(t * 7)) * Math.abs(Math.sin(t * 3.1)); // browser voice: no audio data
      } else if (phaseRef.current === "listening" || phaseRef.current === "thinking") {
        level.current = phaseRef.current === "thinking" ? 0.12 + 0.08 * Math.sin(t * 4) : 0.06;
      } else level.current = 0;
      smooth += (level.current - smooth) * 0.15;
      t += 0.01 + smooth * 0.03;
      const [a, b, d] = agent.orb;
      const cx = size / 2;
      const r = size * 0.42 * (1 + smooth * 0.06);
      g.save();
      g.beginPath();
      g.arc(cx, cx, r, 0, Math.PI * 2);
      g.clip();
      g.fillStyle = b;
      g.fillRect(0, 0, size, size);
      const blob = (color: string, ox: number, oy: number, rr: number) => {
        const gr = g.createRadialGradient(ox, oy, 0, ox, oy, rr);
        gr.addColorStop(0, color);
        gr.addColorStop(1, "rgba(255,255,255,0)");
        g.fillStyle = gr;
        g.fillRect(0, 0, size, size);
      };
      blob(a, cx + Math.cos(t * 1.3) * r * 0.45, cx + Math.sin(t * 1.1) * r * 0.4, r * (0.95 + smooth * 0.3));
      blob(d, cx + Math.cos(t * 0.9 + 2) * r * 0.5, cx + Math.sin(t * 1.7 + 1) * r * 0.45, r * (0.8 + smooth * 0.25));
      blob("rgba(255,255,255,0.55)", cx - r * 0.35, cx - r * 0.4, r * 0.6);
      g.restore();
      // A soft ring that breathes with the voice.
      g.beginPath();
      g.arc(cx, cx, r + 4 + smooth * 14, 0, Math.PI * 2);
      g.strokeStyle = `rgba(0,0,0,${0.05 + smooth * 0.08})`;
      g.lineWidth = 2;
      g.stroke();
      raf = requestAnimationFrame(draw);
    };
    draw();
    return () => cancelAnimationFrame(raf);
  }, [agent]);

  // ---------------------------------------------------------------- timer + hard stop
  useEffect(() => {
    if (phase === "idle" || phase === "ended") return;
    const id = window.setInterval(() => {
      if (!startedAt.current) return;
      const s = (Date.now() - startedAt.current) / 1000;
      setElapsed(s);
      if (s > MAX_SECONDS) void stop(true);
    }, 500);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

  // ---------------------------------------------------------------- speaking
  const stopSpeaking = useCallback(() => {
    audio.current?.pause();
    audio.current = null;
    window.speechSynthesis?.cancel();
    speakingText.current = "";
  }, []);

  const speak = useCallback(async (text: string, clip: ClipId | null, l: Lang, ag: VoiceAgent, gd: Gender) => {
    stopSpeaking();
    const myTurn = ++turnId.current;
    speakingText.current = text;
    setP("speaking");
    const done = () => { if (turnId.current === myTurn && live.current) setP("listening"); };
    const file = clip ? manifest.current[clipKey(ag.id, gd, l, clip)] : undefined;
    if (file) {
      try {
        const el = new Audio(file);
        audio.current = el;
        if (!audioCtx.current) audioCtx.current = new AudioContext();
        const src = audioCtx.current.createMediaElementSource(el);
        const an = audioCtx.current.createAnalyser();
        an.fftSize = 512;
        src.connect(an);
        an.connect(audioCtx.current.destination);
        analyser.current = an;
        el.onended = () => { analyser.current = null; done(); };
        await el.play();
        return;
      } catch {
        analyser.current = null; // fall back to the browser voice
      }
    }
    const synth = window.speechSynthesis;
    if (!synth) { done(); return; }
    const u = new SpeechSynthesisUtterance(text);
    const v = pickVoice(l, gd);
    if (v) u.voice = v;
    u.lang = v?.lang ?? (l === "hi" ? "hi-IN" : "en-IN");
    u.rate = 1.02;
    if (v && !(gd === "female" ? FEMALE_VOICE : MALE_VOICE).test(v.name)) u.pitch = gd === "female" ? 1.1 : 0.8;
    u.onend = done;
    u.onerror = done;
    synth.speak(u);
  }, [stopSpeaking]);

  // ---------------------------------------------------------------- one turn
  const turn = useCallback(async (said: string) => {
    const text = said.trim();
    if (!text || !live.current) return;
    stopSpeaking();
    setLines((l) => [...l, { role: "user", text }]);
    history.current = [...history.current, { role: "user" as const, content: text }].slice(-12);
    setP("thinking");
    const ag = agent;
    const gd = gender;
    try {
      const res = await fetch("/api/demo/voice", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ agent: ag.id, gender: gd, lang: langRef.current, messages: history.current, state: botState.current }) });
      const r = (await res.json().catch(() => ({}))) as { say?: string; clip?: ClipId | null; lang?: Lang; end?: boolean; booked?: boolean; booking?: { name: string; time: string } | null; state?: unknown; error?: string };
      if (!live.current) return;
      if (!res.ok) { setError(r.error ?? "The agent could not answer. Try again."); setP("listening"); return; }
      const l: Lang = r.lang === "hi" ? "hi" : r.lang === "en" ? "en" : langRef.current;
      if (l !== langRef.current) { setLang(l); langRef.current = l; restartRecognition(); }
      if (r.state !== undefined) botState.current = r.state;
      const say = r.say?.trim() || (r.clip ? clipText(ag, gd, l, r.clip) : clipText(ag, gd, l, "didnt_catch"));
      history.current = [...history.current, { role: "assistant" as const, content: say }].slice(-12);
      setLines((x) => [...x, { role: "agent", text: say }]);
      if (r.booked && r.booking) setBooked(r.booking);
      await speak(say, r.clip ?? null, l, ag, gd);
      if (r.end) window.setTimeout(() => void stop(false), 4000);
    } catch {
      if (live.current) { setError("Connection problem. Please try again."); setP("listening"); }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent, gender, speak, stopSpeaking]);

  // ---------------------------------------------------------------- listening (with barge-in)
  const startRecognition = useCallback(() => {
    const w = window as unknown as { SpeechRecognition?: new () => SR; webkitSpeechRecognition?: new () => SR };
    const Ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition;
    if (!Ctor) return;
    const r = new Ctor();
    r.lang = langRef.current === "hi" ? "hi-IN" : "en-IN";
    r.continuous = true;
    r.interimResults = true;
    r.onresult = (e) => {
      if (mutedRef.current) return;
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i];
        const said = res[0].transcript;
        if (res.isFinal) {
          if (phaseRef.current === "speaking" && isEcho(said, speakingText.current)) continue;
          void turn(said);
        } else interim += said;
      }
      // Barge-in: the visitor starts talking while the agent speaks → the agent stops at once.
      if (interim && phaseRef.current === "speaking" && !isEcho(interim, speakingText.current)) {
        turnId.current++;
        stopSpeaking();
        setP("listening");
      }
    };
    r.onerror = (e) => {
      if (e.error === "not-allowed" || e.error === "service-not-allowed") { setError("Microphone is blocked. Allow it in the address bar, or type below."); }
    };
    r.onend = () => { if (live.current && recog.current === r) { try { r.start(); } catch { /* already running */ } } };
    recog.current = r;
    try { r.start(); } catch { /* ignore */ }
  }, [turn, stopSpeaking]);

  const restartRecognition = useCallback(() => {
    const old = recog.current;
    recog.current = null;
    try { old?.abort(); } catch { /* ignore */ }
    if (live.current) startRecognition();
  }, [startRecognition]);

  // ---------------------------------------------------------------- start / stop
  async function start() {
    setError("");
    setLines([]);
    setBooked(null);
    setElapsed(0);
    history.current = [];
    botState.current = undefined;
    setP("starting");
    if (supported) {
      try {
        const s = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
        s.getTracks().forEach((tr) => tr.stop());
      } catch {
        setError("Microphone is blocked or missing. You can still type to the agent below.");
      }
    }
    if (!audioCtx.current) { try { audioCtx.current = new AudioContext(); } catch { /* old browser */ } }
    await audioCtx.current?.resume().catch(() => undefined);
    live.current = true;
    startedAt.current = Date.now();
    if (supported) startRecognition();
    const greet = clipText(agent, gender, langRef.current, "greeting");
    setLines([{ role: "agent", text: greet }]);
    history.current = [{ role: "assistant", content: greet }];
    await speak(greet, "greeting", langRef.current, agent, gender);
  }

  async function stop(timeout: boolean) {
    live.current = false;
    turnId.current++;
    stopSpeaking();
    const r = recog.current;
    recog.current = null;
    try { r?.abort(); } catch { /* ignore */ }
    setP("ended");
    if (timeout) setError("The demo call ends after 3 minutes. Start again any time.");
  }

  function choose(id: VoiceAgent["id"], g: Gender = gender) {
    if (live.current) void stop(false);
    setAgentId(id);
    setGender(g);
    setLines([]);
    setBooked(null);
    setError("");
    setP("idle");
  }

  const active = phase !== "idle" && phase !== "ended";
  const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

  return (
    <section aria-label="Voice agent demo" className="rounded-[28px] border border-neutral-200 bg-white p-3 text-neutral-900 shadow-sm sm:p-6">
      <div className="text-center">
        <h2 className="text-[1.6rem] font-medium tracking-tight sm:text-[2rem]">Intelligent agents, for your industry</h2>
        <p className="mt-1 text-sm text-neutral-500">Talk in English, Hindi or Hinglish — interrupt any time</p>
      </div>

      {/* Industry tabs */}
      <div role="tablist" aria-label="Industry" className="scroll-thin mx-auto mt-5 flex max-w-full gap-1 overflow-x-auto rounded-full border border-neutral-200 bg-white p-1">
        {VOICE_AGENTS.map((a) => (
          <button key={a.id} role="tab" type="button" aria-selected={a.id === agentId} onClick={() => choose(a.id)}
            className={cn("shrink-0 rounded-full px-4 py-2 text-sm transition-colors", a.id === agentId ? "border border-neutral-300 bg-white font-medium shadow-sm" : "text-neutral-500 hover:text-neutral-900")}>
            {a.label}
          </button>
        ))}
      </div>

      <div className="relative mt-4 overflow-hidden rounded-3xl bg-[#F4F3F1] px-4 pb-6 pt-5 sm:px-8">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="font-medium">{agent.business}</p>
            <p className="max-w-sm text-sm text-neutral-500">{agent.tagline}. Ask anything, or book a {agent.booking.toLowerCase()} — it is saved for real.</p>
          </div>
          <div className="flex items-center gap-1 rounded-full bg-white p-1 text-sm shadow-sm" role="group" aria-label="Language">
            {(["en", "hi"] as Lang[]).map((l) => (
              <button key={l} type="button" onClick={() => { setLang(l); langRef.current = l; if (live.current) restartRecognition(); }} aria-pressed={lang === l}
                className={cn("rounded-full px-3 py-1", lang === l ? "bg-neutral-900 text-white" : "text-neutral-600")}>{l === "en" ? "English" : "हिंदी"}</button>
            ))}
          </div>
        </div>

        {/* Orb + call button */}
        <div className="relative mx-auto mt-2 w-[15rem] sm:w-[17rem]">
          <canvas ref={canvas} className="aspect-square w-full" role="img" aria-label={`${persona.name} voice orb`} />
          <button type="button" onClick={() => (active ? void stop(false) : void start())} disabled={phase === "starting"}
            aria-label={active ? "End conversation" : `Talk to ${persona.name}`}
            className={cn("absolute bottom-1 left-1/2 grid h-14 w-14 -translate-x-1/2 place-items-center rounded-full text-white shadow-lg ring-4 ring-[#F4F3F1] transition-transform hover:scale-105", active ? "bg-rose-600" : "bg-neutral-900")}>
            {active ? <PhoneOff size={22} /> : <Phone size={22} />}
          </button>
        </div>

        <p role="status" aria-live="polite" className="mt-3 text-center text-sm text-neutral-600">
          {STATUS[phase]}{active && startedAt.current ? <span className="tabular-nums text-neutral-400"> · {mmss(elapsed)} / 3:00</span> : null}
        </p>
        {active && (
          <div className="mt-2 flex justify-center">
            <button type="button" onClick={() => setMuted((m) => !m)} aria-pressed={muted} className="inline-flex items-center gap-1.5 rounded-full bg-white px-3 py-1.5 text-xs font-medium shadow-sm">
              {muted ? <MicOff size={14} /> : <Mic size={14} />} {muted ? "Unmute" : "Mute"}
            </button>
          </div>
        )}

        {/* Voice picker: female / male persona */}
        <div className="mt-5 flex flex-wrap items-center justify-center gap-6">
          {(["female", "male"] as Gender[]).map((g) => {
            const p = agent[g];
            const on = g === gender;
            return (
              <button key={g} type="button" onClick={() => choose(agentId, g)} aria-pressed={on} className={cn("flex items-center gap-3 rounded-full py-1 pl-1 pr-4 text-left transition-opacity", on ? "opacity-100" : "opacity-45 hover:opacity-80")}>
                <span aria-hidden className="h-8 w-8 rounded-full" style={{ background: on ? `radial-gradient(circle at 30% 30%, ${agent.orb[2]}, ${agent.orb[0]} 45%, ${agent.orb[1]})` : "#e5e5e5" }} />
                <span>
                  <span className="block text-sm font-medium">{p.name}</span>
                  <span className="block text-xs text-neutral-500">{agent.role} · {g === "female" ? "Female" : "Male"} voice</span>
                </span>
              </button>
            );
          })}
        </div>

        {!active && phase !== "ended" && (
          <div className="mt-4 flex flex-wrap justify-center gap-2">
            {agent.hints.map((h) => <span key={h} className="rounded-full bg-white px-3 py-1 text-xs text-neutral-600 shadow-sm">“{h}”</span>)}
          </div>
        )}

        {booked && (
          <div role="status" className="mx-auto mt-4 flex max-w-md items-center gap-3 rounded-2xl bg-white px-4 py-3 text-sm shadow-sm">
            <CalendarCheck size={20} className="shrink-0 text-emerald-600" />
            <span><b>{agent.booking} booked</b> for {booked.name}{booked.time ? `, ${booked.time}` : ""}. The {agent.business} team gets this lead now.</span>
          </div>
        )}
        {error && <p role="alert" className="mx-auto mt-3 max-w-md text-center text-sm font-medium text-rose-600">{error}</p>}
        {!supported && <p className="mx-auto mt-3 max-w-md text-center text-xs text-neutral-500">Voice input works in Chrome, Edge and Safari. In this browser, type your message below.</p>}
      </div>

      {/* Transcript + typing */}
      <div className="mt-3 rounded-3xl border border-neutral-200 bg-white">
        <button type="button" onClick={() => setShowTranscript((s) => !s)} aria-expanded={showTranscript} className="flex w-full items-center justify-between px-5 py-3 text-sm font-medium">
          Transcript <ChevronDown size={16} className={cn("transition-transform", showTranscript && "rotate-180")} />
        </button>
        {showTranscript && (
          <div className="border-t border-neutral-100 px-5 pb-4">
            {lines.length ? (
              <ol className="scroll-thin max-h-64 space-y-2 overflow-y-auto pt-3" aria-live="polite">
                {lines.map((l, i) => (
                  <li key={i} className={cn("flex", l.role === "user" ? "justify-end" : "justify-start")}>
                    <span className={cn("max-w-[85%] rounded-2xl px-3.5 py-2 text-sm leading-relaxed", l.role === "user" ? "bg-neutral-900 text-white" : "bg-[#F4F3F1]")}>{l.text}</span>
                  </li>
                ))}
                <li ref={transcriptEnd} aria-hidden />
              </ol>
            ) : <p className="pt-3 text-sm text-neutral-400">Press the call button and say hello to {persona.name}.</p>}
            <form className="mt-3 flex gap-2" onSubmit={(e) => { e.preventDefault(); if (!live.current) return; const t = typed; setTyped(""); void turn(t); }}>
              <input value={typed} onChange={(e) => setTyped(e.target.value)} maxLength={300} disabled={!active} placeholder={active ? "Or type a message…" : "Start the call to type"}
                className="h-10 flex-1 rounded-full border border-neutral-200 bg-white px-4 text-sm outline-none focus:border-neutral-400 disabled:bg-neutral-50" aria-label="Type a message" />
              <button type="submit" disabled={!active || !typed.trim()} className="grid h-10 w-10 place-items-center rounded-full bg-neutral-900 text-white disabled:opacity-30" aria-label="Send"><Send size={16} /></button>
            </form>
          </div>
        )}
      </div>
    </section>
  );
}

"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, Mic, MicOff, PhoneCall, PhoneOff, Send, Sparkles, Volume2, VolumeX } from "lucide-react";
import type Vapi from "@vapi-ai/web";
import Image from "next/image";
import { cn } from "@/lib/util";

export type DemoAgentInfo = {
  industry: string;
  label: string;
  agentName: string;
  business: string;
  /** The example business's brand (invented name, original logo). */
  brand: { logo: string; tagline: string; color: string };
  gender: "f" | "m";
  greeting: string;
  greetingHi: string;
  suggestions: string[];
  /** The live AI voice call is available for this industry (it is created on the server). */
  live: { available: true } | null;
};

type Msg = { role: "bot" | "user"; text: string; final?: boolean };
type State = { step: number | null; answers: Record<string, string>; lang?: "en" | "hi" };
type Lang = "auto" | "en" | "hi";

// --- Browser speech (Web Speech API). Typed minimally: not every browser ships these types. ---------------
type Recognition = {
  lang: string; interimResults: boolean; continuous: boolean; maxAlternatives: number;
  start(): void; stop(): void; abort(): void;
  onresult: ((e: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
};
type RecognitionCtor = new () => Recognition;
const recognitionCtor = (): RecognitionCtor | null => {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
};

const isHindi = (t: string) => /[ऀ-ॿ]/.test(t);

/** The clearest installed voice for the reply's language (neural / Google voices first). */
function pickVoice(hindi: boolean): SpeechSynthesisVoice | null {
  const voices = window.speechSynthesis?.getVoices() ?? [];
  const want = hindi ? ["hi-IN", "hi"] : ["en-IN", "en-GB", "en-US", "en"];
  const score = (v: SpeechSynthesisVoice) => (/(natural|neural|google|online)/i.test(v.name) ? 2 : 0) + (v.localService ? 0 : 1);
  for (const l of want) {
    const list = voices.filter((v) => v.lang.replace("_", "-").toLowerCase().startsWith(l.toLowerCase()));
    if (list.length) return list.sort((a, b) => score(b) - score(a))[0];
  }
  return null;
}

/** Speak sentence by sentence (long single utterances get cut off in some browsers). */
function speak(text: string, onStart: () => void, onEnd: () => void) {
  const synth = window.speechSynthesis;
  if (!synth) return onEnd();
  synth.cancel();
  const hindi = isHindi(text);
  const voice = pickVoice(hindi);
  const parts = text.match(/[^.!?।]+[.!?।]*\s*/g)?.map((p) => p.trim()).filter(Boolean) ?? [text];
  parts.forEach((p, i) => {
    const u = new SpeechSynthesisUtterance(p);
    if (voice) u.voice = voice;
    u.lang = voice?.lang ?? (hindi ? "hi-IN" : "en-IN");
    u.rate = hindi ? 0.95 : 1;
    if (i === 0) u.onstart = onStart;
    if (i === parts.length - 1) { u.onend = onEnd; u.onerror = onEnd; }
    synth.speak(u);
  });
}

/**
 * The agent's reply: the AI brain (/api/demo/chat, grounded on the business facts, built-in FAQ bot as its
 * own fallback), and the built-in bot directly (/api/demo/ask) if that request fails.
 */
async function askAgent(industry: string, lang: Lang, state: State, history: { role: "bot" | "user"; text: string }[]): Promise<{ reply: string; state?: State }> {
  const messages = history.slice(-12).map((m) => ({ role: m.role === "bot" ? "assistant" : "user", content: m.text }));
  const message = history[history.length - 1]?.text ?? "";
  const tries: [string, unknown][] = [
    ["/api/demo/chat", { industry, lang, state, messages }],
    ["/api/demo/ask", { industry, lang, state, message }],
  ];
  let lastError = "The agent could not answer right now. Please try again.";
  for (const [url, body] of tries) {
    try {
      const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = (await res.json().catch(() => ({}))) as { reply?: string; state?: State; error?: string };
      if (res.ok && data.reply) return { reply: data.reply, state: data.state };
      if (res.status === 429) throw new Error(data.error ?? "Too many messages. Please wait a few minutes.");
      if (data.error) lastError = data.error;
    } catch (e) {
      if (e instanceof Error && /Too many/.test(e.message)) throw e;
    }
  }
  throw new Error(lastError);
}

export function DemoBot({ agents, initial }: { agents: DemoAgentInfo[]; initial?: string }) {
  const [industry, setIndustry] = useState(agents.some((a) => a.industry === initial) ? initial! : agents[0].industry);
  const agent = agents.find((a) => a.industry === industry)!;
  const [lang, setLang] = useState<Lang>("auto");
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [state, setState] = useState<State>({ step: null, answers: {} });
  const [input, setInput] = useState("");
  const [thinking, setThinking] = useState(false);
  const [voiceOn, setVoiceOn] = useState(false);
  const [listening, setListening] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [error, setError] = useState("");
  const [canListen, setCanListen] = useState(false);
  const rec = useRef<Recognition | null>(null);
  const box = useRef<HTMLOListElement>(null);
  const stateRef = useRef(state);
  stateRef.current = state;
  const msgsRef = useRef(msgs);
  msgsRef.current = msgs;

  // Choose the industry from ?industry=… (links from the solution pages).
  useEffect(() => {
    const q = new URLSearchParams(window.location.search).get("industry");
    if (q && agents.some((a) => a.industry === q)) setIndustry(q);
    setCanListen(Boolean(recognitionCtor()));
    // Voices load asynchronously in Chrome.
    window.speechSynthesis?.getVoices();
  }, [agents]);

  // New industry → fresh conversation that starts with the agent's greeting.
  useEffect(() => {
    window.speechSynthesis?.cancel();
    rec.current?.abort();
    setMsgs([{ role: "bot", text: lang === "hi" ? agent.greetingHi : agent.greeting }]);
    setState({ step: null, answers: {} });
    setError("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [industry]);

  useEffect(() => {
    box.current?.scrollTo({ top: box.current.scrollHeight, behavior: "smooth" });
  }, [msgs, thinking]);
  useEffect(() => () => { window.speechSynthesis?.cancel(); rec.current?.abort(); }, []);

  const send = useCallback(async (text: string) => {
    const message = text.trim().slice(0, 300);
    if (!message || thinking) return;
    setError("");
    setInput("");
    setMsgs((m) => [...m, { role: "user", text: message }]);
    setThinking(true);
    try {
      const data = await askAgent(industry, lang, stateRef.current, [...msgsRef.current, { role: "user", text: message }]);
      setState(data.state ?? { step: null, answers: {} });
      setMsgs((m) => [...m, { role: "bot", text: data.reply! }]);
      if (voiceOn) speak(data.reply, () => setSpeaking(true), () => setSpeaking(false));
    } catch (e) {
      setError(e instanceof Error ? e.message : "The demo could not answer right now.");
    } finally {
      setThinking(false);
    }
  }, [industry, lang, thinking, voiceOn]);

  function toggleMic() {
    setError("");
    if (listening) return rec.current?.stop();
    const Ctor = recognitionCtor();
    if (!Ctor) return setError("Voice input is not supported in this browser. Type your message instead (Chrome and Edge support voice).");
    window.speechSynthesis?.cancel();
    const r = new Ctor();
    r.lang = lang === "hi" ? "hi-IN" : "en-IN";
    r.interimResults = true;
    r.continuous = false;
    r.maxAlternatives = 1;
    let finalText = "";
    r.onresult = (e) => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const t = e.results[i][0].transcript;
        if (e.results[i].isFinal) finalText += t;
        else interim += t;
      }
      setInput((finalText + interim).trim());
    };
    r.onerror = (e) => {
      setError(e.error === "not-allowed" || e.error === "service-not-allowed" ? "Microphone permission was refused. Allow it in the address bar, or type instead." : e.error === "no-speech" ? "I didn't hear anything. Tap the mic and speak again." : `Voice input stopped (${e.error}).`);
    };
    r.onend = () => {
      setListening(false);
      if (finalText.trim()) void send(finalText);
    };
    rec.current = r;
    try {
      r.start();
      setListening(true);
    } catch {
      setListening(false);
    }
  }

  const status = listening ? "Listening…" : thinking ? "Thinking…" : speaking ? `${agent.agentName} is speaking` : "Tap the mic or type";

  return (
    <div>
      <div role="tablist" aria-label="Choose an industry agent" className="scroll-thin -mx-4 flex gap-2 overflow-x-auto px-4 pb-2 sm:mx-0 sm:grid sm:grid-cols-3 sm:overflow-visible sm:px-0 lg:grid-cols-6">
        {agents.map((a) => {
          const on = a.industry === industry;
          return (
            <button key={a.industry} role="tab" aria-selected={on} type="button" onClick={() => setIndustry(a.industry)}
              className={cn("flex min-w-[9.5rem] shrink-0 items-center gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-colors sm:min-w-0", on ? "border-primary bg-primary-soft ring-2 ring-primary/20" : "border-line bg-white/80 hover:border-ink/15")}>
              <Image src={a.brand.logo} alt="" width={30} height={30} unoptimized className={cn("h-[30px] w-[30px] shrink-0 rounded-lg", !on && "opacity-85")} />
              <span className="min-w-0">
                <span className={cn("block truncate text-[0.82rem] font-bold", on ? "text-primary" : "text-ink-2")}>{a.label}</span>
                <span className="block truncate text-[0.7rem] text-muted">{a.agentName} · {a.business}</span>
              </span>
            </button>
          );
        })}
      </div>

      {agent.live && <LiveCall key={agent.industry} industry={agent.industry} agentName={agent.agentName} />}

      <div className="mt-5 grid gap-5 lg:grid-cols-[340px_minmax(0,1fr)]">
        <div className="glass-blue relative overflow-hidden rounded-xl p-6 text-center">
          <div aria-hidden className="pointer-events-none absolute -right-16 -top-16 h-48 w-48 rounded-full bg-white/15 blur-2xl" />
          <div className="relative flex items-center justify-center gap-2.5 text-left">
            <Image src={agent.brand.logo} alt={`${agent.business} logo`} width={36} height={36} unoptimized className="h-9 w-9 shrink-0 rounded-[10px] shadow-md ring-1 ring-white/40" />
            <span className="min-w-0">
              <span className="block truncate text-sm font-bold text-white">{agent.business}</span>
              <span className="block truncate text-[0.7rem] text-white/80">{agent.brand.tagline}</span>
            </span>
          </div>
          <div className="relative mx-auto mt-5 grid h-36 w-36 place-items-center">
            <span className={cn("absolute inset-0 rounded-full bg-white/15 transition-transform duration-300", (listening || speaking) && "scale-110")} />
            <span className={cn("absolute inset-3 rounded-full bg-white/20", (listening || speaking) && "animate-ping")} />
            <span className="relative grid h-24 w-24 place-items-center rounded-full bg-white shadow-xl">
              <Image src={agent.brand.logo} alt="" width={56} height={56} unoptimized className="h-14 w-14 rounded-2xl" />
            </span>
          </div>
          <p className="mt-4 text-xl font-bold">{agent.agentName}</p>
          <p className="text-sm text-white/85">{agent.label} agent</p>
          <p role="status" className="mt-3 text-sm font-semibold text-white/95">{status}</p>
          <div className="mt-5 flex items-center justify-center gap-3">
            <button type="button" onClick={toggleMic} disabled={thinking} aria-pressed={listening}
              aria-label={listening ? "Stop listening" : "Speak to the agent"}
              className={cn("grid h-16 w-16 place-items-center rounded-full shadow-xl transition-colors", listening ? "bg-rose-500 text-white" : "bg-white text-primary hover:bg-subtle", !canListen && "opacity-80")}>
              {listening ? <MicOff size={26} /> : <Mic size={26} />}
            </button>
            <button type="button" onClick={() => { if (voiceOn) window.speechSynthesis?.cancel(); setVoiceOn(!voiceOn); setSpeaking(false); }}
              aria-pressed={voiceOn} aria-label={voiceOn ? "Mute device voice preview" : "Turn on device voice preview"}
              title="Browser voice preview; quality depends on your device"
              className="grid h-11 w-11 place-items-center rounded-full bg-white/20 text-white ring-1 ring-white/40 hover:bg-white/30">
              {voiceOn ? <Volume2 size={19} /> : <VolumeX size={19} />}
            </button>
          </div>
          <label className="mt-5 inline-flex items-center gap-2 text-xs font-semibold text-white/90">
            Language
            <select value={lang} onChange={(e) => setLang(e.target.value as Lang)} className="rounded-lg bg-white/95 px-2 py-1 text-xs font-semibold text-ink">
              <option value="auto">Auto (English / Hinglish)</option>
              <option value="en">English</option>
              <option value="hi">हिन्दी (Hindi)</option>
            </select>
          </label>
          {!canListen && <p className="mt-3 text-xs text-white/85">Voice input works in Chrome and Edge. You can always type.</p>}
        </div>

        <div className="glass flex min-h-[460px] flex-col rounded-xl">
          <div className="flex items-center justify-between gap-2 border-b border-line px-5 py-3.5">
            <p className="text-sm font-bold">Conversation</p>
            <span className="text-xs text-muted">Example business · nothing is saved</span>
          </div>
          <ol ref={box} className="scroll-thin max-h-[420px] flex-1 space-y-3 overflow-y-auto p-5" aria-live="polite">
            {msgs.map((m, i) => (
              <li key={i} className={cn("flex", m.role === "user" ? "justify-end" : "justify-start")}>
                <span className={cn("max-w-[85%] rounded-xl px-4 py-2.5 text-sm leading-relaxed", m.role === "user" ? "rounded-br-md bg-primary text-white" : "rounded-bl-md bg-white/95 text-ink-2 ring-1 ring-line")}>
                  {m.text}
                </span>
              </li>
            ))}
            {thinking && <li className="flex"><span className="inline-flex items-center gap-2 rounded-xl rounded-bl-md bg-white/95 px-4 py-2.5 text-sm text-muted ring-1 ring-line"><Loader2 size={14} className="animate-spin" /> {agent.agentName} is typing…</span></li>}
          </ol>
          <div className="border-t border-line p-4">
            <div className="mb-3 flex flex-wrap gap-1.5">
              {agent.suggestions.map((s) => (
                <button key={s} type="button" onClick={() => void send(s)} disabled={thinking} className="rounded-full bg-primary-soft px-3 py-1.5 text-xs font-semibold text-primary ring-1 ring-primary/15 hover:bg-primary-soft">{s}</button>
              ))}
            </div>
            <form onSubmit={(e) => { e.preventDefault(); void send(input); }} className="flex gap-2">
              <input value={input} onChange={(e) => setInput(e.target.value)} maxLength={300} placeholder={listening ? "Listening…" : `Ask ${agent.agentName} anything, or say “book”`} aria-label="Your message" className="input" />
              <button type="submit" disabled={thinking || !input.trim()} className="btn shrink-0" aria-label="Send"><Send size={16} /></button>
            </form>
            <p className="mt-2 text-xs text-muted">
              Browser read-aloud quality depends on your device. {agent.live ? "Start the live call above for a real-time spoken conversation." : "A live call is not available for this agent right now."}
            </p>
            {error && <p role="alert" className="mt-2 text-sm font-semibold text-rose-700">{error}</p>}
          </div>
        </div>
      </div>

    </div>
  );
}

/** The real AI voice agent (the same voice stack as phone calls), created on the server. Max 3 minutes. */
function LiveCall({ industry, agentName }: { industry: string; agentName: string }) {
  const vapi = useRef<Vapi | null>(null);
  const [state, setState] = useState<"idle" | "connecting" | "live" | "ended">("idle");
  const [lines, setLines] = useState<Msg[]>([]);
  const [error, setError] = useState("");

  useEffect(() => () => void vapi.current?.stop(), []);

  async function start() {
    setError("");
    setLines([]);
    setState("connecting");
    window.speechSynthesis?.cancel();
    try {
      if (!vapi.current) {
        const { default: VapiClient } = await import("@vapi-ai/web");
        const v = new VapiClient("server-created-call", undefined, { avoidEval: true });
        v.on("call-start", () => setState("live"));
        v.on("call-end", () => setState("ended"));
        v.on("error", () => { setError("The live call could not start. Check the microphone permission, or try again later."); setState("ended"); });
        v.on("message", (m: { type?: string; role?: string; transcript?: string; transcriptType?: string }) => {
          if (m.type !== "transcript" || !m.transcript || (m.role !== "assistant" && m.role !== "user")) return;
          const line: Msg = { role: m.role === "user" ? "user" : "bot", text: m.transcript, final: m.transcriptType === "final" };
          setLines((prev) => {
            const last = prev[prev.length - 1];
            if (last && !last.final && last.role === line.role) return [...prev.slice(0, -1), line];
            return [...prev, line].slice(-40);
          });
        });
        vapi.current = v;
      }
      const res = await fetch("/api/demo/call", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ industry }) });
      const made = (await res.json().catch(() => ({}))) as { id?: string; webCallUrl?: string; error?: string };
      if (!res.ok || !made.webCallUrl) {
        setError(made.error ?? "The live call could not start. Try again in a moment.");
        setState("idle");
        return;
      }
      await vapi.current.reconnect({ webCallUrl: made.webCallUrl, id: made.id });
      setState((st) => (st === "connecting" ? "live" : st));
    } catch {
      setError("The live call could not start. Try again in a moment.");
      setState("idle");
    }
  }

  const live = state === "live" || state === "connecting";
  return (
    <div className="glass mt-5 rounded-xl p-5 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <span className="grid h-11 w-11 place-items-center rounded-xl bg-ink text-white"><Sparkles size={19} /></span>
          <div>
            <p className="font-bold">Live AI voice call with {agentName}</p>
            <p className="text-xs text-muted">Real-time two-way voice with the agent&apos;s configured voice, in English or Hindi. Up to 3 minutes.</p>
          </div>
        </div>
        {live ? (
          <button type="button" onClick={() => void vapi.current?.stop()} className="btn btn-danger"><PhoneOff size={16} /> {state === "connecting" ? "Connecting…" : "End call"}</button>
        ) : (
          <button type="button" onClick={start} className="btn"><PhoneCall size={16} /> {state === "ended" ? "Call again" : "Start live call"}</button>
        )}
      </div>
      {error && <p role="alert" className="mt-3 text-sm font-semibold text-rose-700">{error}</p>}
      {lines.length > 0 && (
        <ol className="scroll-thin mt-4 max-h-64 space-y-2 overflow-y-auto" aria-live="polite">
          {lines.map((l, i) => (
            <li key={i} className={cn("flex", l.role === "user" ? "justify-end" : "justify-start")}>
              <span className={cn("max-w-[85%] rounded-xl px-3.5 py-2 text-sm", l.role === "user" ? "bg-primary text-white" : "bg-white ring-1 ring-line", !l.final && "opacity-70")}>{l.text}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

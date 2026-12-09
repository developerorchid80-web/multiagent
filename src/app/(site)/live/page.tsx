import type { Metadata } from "next";
import { liveDemoPublic } from "@/lib/live-demo";
import { FreshDocument } from "@/app/app/_components/voice-page";
import { SiteFooter, SiteHeader } from "../_ui";
import { LiveStudio } from "./LiveStudio";

export const metadata: Metadata = {
  title: "Live AI voice demo",
  description: "Talk to a real-time AI voice agent in your browser: natural voice, English and Hindi, instant replies.",
};
export const dynamic = "force-dynamic";

/** Public live voice demo. Settings (model, voice, prompt, limits) come from Admin → Live demo studio. */
export default async function LivePage() {
  const d = await liveDemoPublic();
  return (
    <>
      <FreshDocument />
      <SiteHeader current="demo" />
      <main className="mx-auto max-w-6xl px-4 pb-20 pt-10 sm:px-6 sm:pt-14">
        <p className="eyebrow mb-2 text-muted">Live demo</p>
        <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">{d.title}</h1>
        <p className="mb-8 mt-3 max-w-2xl text-muted">A real conversation with the same voice stack our customers&apos; phone agents use: speech recognition, an AI model and a natural voice, streaming in real time. Allow the microphone when your browser asks.</p>
        {d.enabled ? (
          <LiveStudio agentName={d.agentName} maxSeconds={d.maxDurationSec} />
        ) : (
          <div className="glass rounded-2xl p-10 text-center">
            <p className="text-lg font-semibold">The live demo is not available right now.</p>
            <p className="mt-2 text-sm text-muted">Please check back soon, or try the <a href="/demo" className="font-semibold text-primary underline">text and voice demo</a>.</p>
          </div>
        )}
      </main>
      <SiteFooter />
    </>
  );
}

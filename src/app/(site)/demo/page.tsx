import { CalendarCheck, Languages, ShieldCheck } from "lucide-react";
import { greeting } from "@/lib/demo-bot";
import { DEMO_BRANDS, DEMO_INDUSTRIES, DEMO_PROFILES } from "@/lib/demo-content";
import { demoVoice } from "@/lib/demo-voice";
import { industryOf } from "@/lib/industries";
import { breadcrumb, pageMetadata } from "@/lib/seo";
import { siteUrl } from "@/lib/site";
import { Cta, FeatureGrid, JsonLd, PageHero, Related, Section, SiteFooter, SiteHeader } from "../_ui";
import { DemoBot, type DemoAgentInfo } from "./DemoBot";

export const metadata = pageMetadata("demo");
// Static page, refreshed every 5 minutes (and when the owner changes a demo agent).
export const revalidate = 300;

const SHORT: Record<string, string> = {
  real_estate: "Real estate", travel: "Travel", healthcare: "Clinic", household: "Home services", field_services: "Field service", marketing: "Marketing", education: "Education",
};

export default async function DemoPage() {
  const voice = await demoVoice();
  const agents: DemoAgentInfo[] = DEMO_INDUSTRIES.map((id) => {
    const p = DEMO_PROFILES[id];
    const live = voice.agents[id];
    return {
      industry: id,
      label: SHORT[id],
      agentName: industryOf(id).agentName,
      business: p.business,
      brand: DEMO_BRANDS[id],
      gender: p.gender,
      greeting: greeting(id, "en"),
      greetingHi: greeting(id, "hi"),
      suggestions: p.suggestions,
      live: live ? { available: true as const } : null,
    };
  });
  const site = siteUrl();

  return (
    <>
      <JsonLd
        data={[
          {
            "@context": "https://schema.org",
            "@type": "WebApplication",
            name: "MultiVoice AI voice agent demo",
            url: `${site}/demo`,
            applicationCategory: "BusinessApplication",
            operatingSystem: "Any (web browser)",
            inLanguage: ["en-IN", "hi-IN"],
            offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
            description: "Talk to an AI receptionist for six industries in English or Hindi, by voice or text, in the browser.",
          },
          breadcrumb("demo"),
        ]}
      />
      <SiteHeader current="demo" />
      <main>
        <PageHero
          eyebrow="Live demo · no sign-up"
          title="Talk to an AI voice agent built for your industry"
          intro="Choose an industry and start a live call for a real-time spoken conversation. You can also try the text chat below; its optional read-aloud uses your browser's voice."
        />
        <div className="mx-auto max-w-6xl px-4 pb-4 sm:px-6">
          <DemoBot agents={agents} />
          <p className="mt-4 text-center text-xs text-muted">
            Example businesses for the demo. Nothing you say here is stored. The text chat uses browser speech recognition and optional device read-aloud; the live call uses the agent&apos;s configured voice.
          </p>
        </div>

        <Section title="What you just tried is what your callers get" lead="The same industry script runs on real phone calls, with your own documents and your CRM behind it.">
          <FeatureGrid
            items={[
              { icon: CalendarCheck, title: "Books, not just answers", body: "Each industry agent asks its own qualifying questions — budget and location for property, dates and travellers for trips — and books the visit." },
              { icon: Languages, title: "English, Hindi and Hinglish", body: "On calls, the voice agent follows the caller's language and writes Hindi in Devanagari, so the voice pronounces it clearly." },
              { icon: ShieldCheck, title: "Safe by design", body: "Clinic agents send emergencies to 112 first, never diagnose, and never quote a price or policy that is not in your documents." },
            ]}
          />
        </Section>
        <Related keys={["features", "inbound", "outbound"]} />
        <Cta title="Put this agent on your own phone number" body="Create a workspace, choose your industry agents, upload your FAQ and recharge your wallet. Each agent gets its own number — no API keys, no setup." />
      </main>
      <SiteFooter />
    </>
  );
}

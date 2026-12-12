/**
 * Voice demo agents (the ElevenLabs-style demo on /demo). Pure data, safe for the browser: personas, voices,
 * colours, the knowledge each agent answers from, and the recorded clip lines (generated once with Gemini TTS
 * by scripts/generate-demo-voices.ts). Every business here is fictional.
 *
 * One place for everything: the server prompt (/api/demo/voice), the UI, the clip generator and the
 * knowledge-base export (scripts/export-demo-kb.ts) all read this file.
 */
import { DEMO_PROFILES, type DemoIndustry } from "../demo-content";

export type VoiceAgentId = DemoIndustry | "general";
export type Gender = "female" | "male";
export type Lang = "en" | "hi";

export type Persona = {
  name: string;
  /** Gemini TTS voice for the recorded clips (any prebuilt voice name; change freely). */
  geminiVoice: string;
  /** How the voice should sound (sent to Gemini TTS as a style note, and shown in the docs). */
  style: string;
};

export type VoiceAgent = {
  id: VoiceAgentId;
  label: string;
  business: string;
  role: string;
  tagline: string;
  /** What a booking is called ("Site visit", "Doctor appointment"…). */
  booking: string;
  /** Orb gradient (three colours, ElevenLabs-style). */
  orb: [string, string, string];
  female: Persona;
  male: Persona;
  /** Questions shown as hint chips under the orb. */
  hints: string[];
  /** Business facts: the ONLY source the agent may answer from. */
  knowledge: string;
  /** Three short recorded answers to the most common questions (clip ids faq_1..faq_3). */
  faqClips: { en: string; hi: string; topic: string }[];
};

const F = (name: string, geminiVoice = "Kore") => ({ name, geminiVoice, style: "Warm, friendly Indian front-desk receptionist; natural pace, smiling voice, clear Indian English and Hindi." });
const M = (name: string, geminiVoice = "Puck") => ({ name, geminiVoice, style: "Calm, confident Indian front-desk executive; natural pace, friendly, clear Indian English and Hindi." });

const GENERAL_KNOWLEDGE = `# MultiVoice AI FAQ

## What is MultiVoice?
MultiVoice gives any business an AI voice agent that answers inbound calls 24 by 7, makes consented outbound calls, answers from the business's own documents, books appointments and logs every call in a built-in CRM.

## Which languages does it speak?
English, Hindi and Hinglish, switching automatically to the caller's language in the middle of a call.

## Which industries is it built for?
Real estate, travel agencies, clinics, home services, field service teams, marketing agencies, coaching institutes and any other business with a custom agent.

## What can the agent do on a call?
Answer questions from your FAQ and documents, qualify leads with your own questions, book appointments and consultations, take callback requests, transfer to a person, and send every lead to your CRM, Google Sheets, n8n or a webhook.

## How is it priced?
Pay per minute from a prepaid wallet, with no subscription. Minute packages with 30-day validity are also available. The pricing page shows today's rates.

## Do I need technical skills or API keys?
No. Sign up, pick your industry, upload your FAQ and connect a phone number. The team helps with the number setup.

## Is my data safe?
Every business gets a private workspace, provider keys are encrypted, and calls and recordings are visible only to that workspace.

## Can resellers use it?
Yes. Merchants can create their own sub-merchants, set their own prices and packages, and see every sub-merchant's usage.

## How do I get started?
Book a free product demo call: the team shows MultiVoice on your own use case and sets up your first agent.`;

export const VOICE_AGENTS: VoiceAgent[] = [
  {
    id: "real_estate", label: "Real estate", business: "Nestvara Homes", role: "Property advisor", tagline: "Homes that grow with you", booking: "Site visit",
    orb: ["#34D399", "#0F766E", "#FDE68A"], female: F("Riya", "Kore"), male: M("Rohan", "Puck"),
    hints: ["2 BHK ki price kya hai?", "Is a home loan available?", "Book a site visit"],
    knowledge: DEMO_PROFILES.real_estate.faq,
    faqClips: [
      { topic: "2 BHK price", en: "A 2 BHK at Nestvara Greens in Whitefield starts at 78 lakh rupees, and at Nestvara Heights in Wakad at 64 lakh rupees, including car parking.", hi: "Nestvara Greens, Whitefield में 2 BHK 78 लाख रुपये से शुरू होता है, और Nestvara Heights, Wakad में 64 लाख रुपये से, car parking के साथ।" },
      { topic: "Home loan", en: "Yes, all our projects are approved by SBI, HDFC, ICICI and Axis Bank, and our team handles the loan paperwork for free.", hi: "जी हाँ, हमारे सभी projects SBI, HDFC, ICICI और Axis Bank से approved हैं, और loan की paperwork हमारी team free में करती है।" },
      { topic: "Site visit", en: "Site visits run every day from 10 am to 6 pm, with free pickup from the nearest metro station.", hi: "Site visit रोज़ सुबह 10 से शाम 6 बजे तक होती है, और नज़दीकी metro station से pickup free है।" },
    ],
  },
  {
    id: "travel", label: "Travel", business: "Yatrava Holidays", role: "Travel expert", tagline: "Trips planned like a friend would", booking: "Travel consultation",
    orb: ["#7DD3FC", "#0369A1", "#FCD34D"], female: F("Ananya", "Aoede"), male: M("Aarav", "Charon"),
    hints: ["Goa package kitne ka hai?", "Do you help with visas?", "Plan a Dubai trip"],
    knowledge: DEMO_PROFILES.travel.faq,
    faqClips: [
      { topic: "Goa package", en: "Our 4 nights, 5 days Goa package starts at 18,500 rupees per person, with a 4-star resort, breakfast, airport transfers and a North Goa tour.", hi: "हमारा 4 रात, 5 दिन का Goa package 18,500 रुपये प्रति व्यक्ति से शुरू होता है, जिसमें 4-star resort, breakfast, airport transfer और North Goa tour शामिल है।" },
      { topic: "Dubai trip", en: "Dubai for 5 nights starts at 54,000 rupees per person, including flights, a 4-star hotel, the desert safari and the visa.", hi: "Dubai के 5 रात का package 54,000 रुपये प्रति व्यक्ति से शुरू है, जिसमें flights, 4-star hotel, desert safari और visa शामिल है।" },
      { topic: "Visas", en: "Yes, we handle tourist visas for Dubai, Singapore, Thailand, Schengen countries and the UK. A Dubai visa usually takes 3 to 4 working days.", hi: "जी हाँ, हम Dubai, Singapore, Thailand, Schengen देशों और UK का tourist visa करवाते हैं। Dubai visa में आमतौर पर 3 से 4 working days लगते हैं।" },
    ],
  },
  {
    id: "healthcare", label: "Clinic", business: "Medivana Clinic", role: "Clinic receptionist", tagline: "Care, close to home", booking: "Doctor appointment",
    orb: ["#FDA4AF", "#BE123C", "#FBCFE8"], female: F("Meera", "Sulafat"), male: M("Dev", "Achird"),
    hints: ["Clinic timings?", "Consultation fee kitni hai?", "Book an appointment"],
    knowledge: DEMO_PROFILES.healthcare.faq,
    faqClips: [
      { topic: "Timings", en: "Medivana Clinic is open Monday to Saturday from 9 am to 8 pm, and on Sunday from 10 am to 1 pm.", hi: "Medivana Clinic सोमवार से शनिवार सुबह 9 से रात 8 बजे तक, और रविवार को सुबह 10 से दोपहर 1 बजे तक खुला रहता है।" },
      { topic: "Fees", en: "A consultation costs 600 rupees, and a follow-up within 7 days is free. Dental check-ups are 400 rupees.", hi: "Consultation की fees 600 रुपये है, और 7 दिन के अंदर follow-up free है। Dental check-up 400 रुपये का है।" },
      { topic: "Doctors", en: "We have Dr. Anjali Rao, general physician, Dr. Vikram Sethi, paediatrician, Dr. Neha Kapoor, dermatologist, and Dr. Arjun Mehta, dentist.", hi: "हमारे यहाँ Dr. Anjali Rao general physician, Dr. Vikram Sethi बच्चों के doctor, Dr. Neha Kapoor skin specialist, और Dr. Arjun Mehta dentist हैं।" },
    ],
  },
  {
    id: "household", label: "Home services", business: "Gharsathi Home Services", role: "Service desk", tagline: "Your home's helping hand", booking: "Service visit",
    orb: ["#FDBA74", "#B45309", "#FEF3C7"], female: F("Neha", "Leda"), male: M("Arjun", "Orus"),
    hints: ["Deep cleaning ka rate?", "AC service charges?", "Book a plumber"],
    knowledge: DEMO_PROFILES.household.faq,
    faqClips: [
      { topic: "Deep cleaning", en: "Deep cleaning starts at 3,499 rupees for a 1 BHK, 4,999 for a 2 BHK and 6,499 for a 3 BHK, done in one day by a team of three.", hi: "Deep cleaning 1 BHK के लिए 3,499 रुपये, 2 BHK के लिए 4,999 और 3 BHK के लिए 6,499 रुपये से शुरू है, तीन लोगों की team एक दिन में पूरा करती है।" },
      { topic: "AC service", en: "An AC service is 549 rupees per split AC, gas refilling is 2,499 rupees, and every repair has a 30 day warranty.", hi: "Split AC की service 549 रुपये है, gas refilling 2,499 रुपये, और हर repair पर 30 दिन की warranty है।" },
      { topic: "Plumber or electrician", en: "The visit charge is 199 rupees, adjusted in the bill if you go ahead, and parts are charged at printed price.", hi: "Visit charge 199 रुपये है, जो काम करवाने पर bill में adjust हो जाता है, और parts printed price पर लगते हैं।" },
    ],
  },
  {
    id: "field_services", label: "Field service", business: "Fixora Technicians", role: "Service coordinator", tagline: "Fixed right, first visit", booking: "Technician visit",
    orb: ["#A5B4FC", "#4338CA", "#C4B5FD"], female: F("Isha", "Zephyr"), male: M("Kabir", "Charon"),
    hints: ["Inverter kharab hai", "How fast can you come?", "Annual maintenance plan?"],
    knowledge: DEMO_PROFILES.field_services.faq,
    faqClips: [
      { topic: "Response time", en: "For breakdowns in the city we reach within 4 hours. Planned service visits are booked in a two-hour slot of your choice.", hi: "शहर में breakdown होने पर हम 4 घंटे के अंदर पहुँचते हैं। Planned service visit आपकी पसंद के दो घंटे के slot में book होती है।" },
      { topic: "Visit charge", en: "A service visit is 399 rupees for homes and 799 rupees for commercial sites, waived on an annual maintenance plan.", hi: "घर के लिए service visit 399 रुपये और commercial site के लिए 799 रुपये है, annual maintenance plan पर यह free है।" },
      { topic: "AMC", en: "Our annual maintenance plan is 2,999 rupees a year, with four preventive visits, free breakdown visits and 10 percent off parts.", hi: "हमारा annual maintenance plan 2,999 रुपये सालाना है, जिसमें चार preventive visits, free breakdown visits और parts पर 10 percent छूट है।" },
    ],
  },
  {
    id: "marketing", label: "Marketing", business: "Brandkite Digital", role: "Growth consultant", tagline: "Marketing that lifts your brand", booking: "Discovery call",
    orb: ["#F0ABFC", "#A21CAF", "#FBCFE8"], female: F("Zara", "Aoede"), male: M("Vihaan", "Puck"),
    hints: ["Google Ads cost?", "Instagram package?", "Book a strategy call"],
    knowledge: DEMO_PROFILES.marketing.faq,
    faqClips: [
      { topic: "Services", en: "We run Google and Meta ads, SEO, social media management, websites and WhatsApp marketing for small and mid-size businesses.", hi: "हम छोटे और मध्यम businesses के लिए Google और Meta ads, SEO, social media management, websites और WhatsApp marketing करते हैं।" },
      { topic: "Google Ads", en: "Ads management is 15,000 rupees a month plus your ad spend, and we suggest starting with at least 30,000 rupees of ad spend a month.", hi: "Ads management 15,000 रुपये महीना है, ad spend अलग से, और हम कम से कम 30,000 रुपये महीने के ad spend से शुरू करने की सलाह देते हैं।" },
      { topic: "Social media", en: "The social media package is 22,000 rupees a month for 12 posts, 8 reels, captions and a monthly report for Instagram and Facebook.", hi: "Social media package 22,000 रुपये महीना है, जिसमें Instagram और Facebook के लिए 12 posts, 8 reels, captions और monthly report है।" },
    ],
  },
  {
    id: "education", label: "Education", business: "Vidyora Academy", role: "Admissions counsellor", tagline: "Learning with direction", booking: "Counselling session",
    orb: ["#93C5FD", "#1E3A8A", "#A7F3D0"], female: F("Diya", "Leda"), male: M("Aditya", "Achird"),
    hints: ["JEE fees kitni hai?", "Online classes?", "Book a demo class"],
    knowledge: DEMO_PROFILES.education.faq,
    faqClips: [
      { topic: "Courses", en: "We offer JEE and NEET coaching for classes 11 and 12, spoken English, and a full-stack web development course for beginners.", hi: "हम class 11 और 12 के लिए JEE और NEET coaching, spoken English, और beginners के लिए full-stack web development course करवाते हैं।" },
      { topic: "JEE fees", en: "The two-year JEE programme is 1.4 lakh rupees in four instalments, and the one-year crash course is 65,000 rupees.", hi: "दो साल का JEE programme 1.4 लाख रुपये है, चार किश्तों में, और एक साल का crash course 65,000 रुपये का है।" },
      { topic: "Demo class", en: "Free demo classes run every Saturday, online or at our Pune and Indore centres. I can book one for you right now.", hi: "Free demo class हर शनिवार होती है, online या हमारे Pune और Indore centre पर। मैं अभी आपके लिए book कर सकती हूँ।" },
    ],
  },
  {
    id: "general", label: "General", business: "MultiVoice AI", role: "AI voice assistant", tagline: "One agent for every call", booking: "Product demo call",
    orb: ["#BEF264", "#10B981", "#60A5FA"], female: F("Ava", "Kore"), male: M("Sagar", "Charon"),
    hints: ["What can you do?", "Hindi mein baat karo", "Book a product demo"],
    knowledge: GENERAL_KNOWLEDGE,
    faqClips: [
      { topic: "What is MultiVoice", en: "MultiVoice gives your business an AI voice agent that answers calls 24 by 7, books appointments and logs every call in a built-in CRM.", hi: "MultiVoice आपके business को एक AI voice agent देता है, जो 24 घंटे calls का जवाब देता है, appointments book करता है और हर call CRM में save करता है।" },
      { topic: "Languages", en: "I speak English, Hindi and Hinglish, and I switch to your language automatically, even in the middle of a call.", hi: "मैं English, Hindi और Hinglish बोलती हूँ, और call के बीच में भी अपने आप आपकी भाषा में बात करने लगती हूँ।" },
      { topic: "Pricing", en: "You pay per minute from a prepaid wallet, with no subscription, and minute packages are available too.", hi: "आप prepaid wallet से per minute pay करते हैं, कोई subscription नहीं, और minute packages भी मिलते हैं।" },
    ],
  },
];

export const agentById = (id: string): VoiceAgent | undefined => VOICE_AGENTS.find((a) => a.id === id);

// ---------------------------------------------------------------- recorded clip lines

export type ClipId = "greeting" | "ask_name" | "ask_phone" | "ask_time" | "booked" | "anything_else" | "fallback" | "didnt_catch" | "bye" | "faq_1" | "faq_2" | "faq_3";
export const CLIP_IDS: ClipId[] = ["greeting", "ask_name", "ask_phone", "ask_time", "booked", "anything_else", "fallback", "didnt_catch", "bye", "faq_1", "faq_2", "faq_3"];

/** Hindi lines are written in the female form; this turns them into the male form (बोल रही → बोल रहा …). */
export function maleHindi(text: string): string {
  return text
    .replace(/रही हूँ/g, "रहा हूँ")
    .replace(/(दे|करवा|कर|सक|बोल|ले|रख|भेज)ती हूँ/g, "$1ता हूँ")
    .replace(/लगती हूँ/g, "लगता हूँ")
    .replace(/पाई/g, "पाया")
    .replace(/गई है/g, "गया है");
}

/** The text of one recorded clip for an agent, voice and language. */
export function clipText(agent: VoiceAgent, gender: Gender, lang: Lang, clip: ClipId): string {
  const p = agent[gender];
  const b = agent.booking.toLowerCase();
  const en: Record<ClipId, string> = {
    greeting: `Hi! Thank you for calling ${agent.business}, this is ${p.name}. How can I help you today?`,
    ask_name: "Sure. May I have your name, please?",
    ask_phone: "Thank you. What's the best mobile number to reach you on?",
    ask_time: "Got it. Which day and time would suit you best?",
    booked: `Perfect, your ${b} request is booked. Our team will call you shortly to confirm.`,
    anything_else: "Is there anything else I can help you with?",
    fallback: `That's a good question. Let me have our team confirm that for you. Shall I book a ${b} so they can call you?`,
    didnt_catch: "Sorry, I didn't catch that. Could you say it once more?",
    bye: `Thank you for calling ${agent.business}. Have a lovely day!`,
    faq_1: agent.faqClips[0].en,
    faq_2: agent.faqClips[1].en,
    faq_3: agent.faqClips[2].en,
  };
  if (lang === "en") return en[clip];
  const hi: Record<ClipId, string> = {
    greeting: `नमस्ते! ${agent.business} में call करने के लिए धन्यवाद, मैं ${p.name} बोल रही हूँ। बताइए, मैं आपकी क्या मदद कर सकती हूँ?`,
    ask_name: "ज़रूर। क्या मैं आपका नाम जान सकती हूँ?",
    ask_phone: "धन्यवाद। आपका mobile number क्या है, जिस पर हम आपसे बात कर सकें?",
    ask_time: "ठीक है। आपके लिए कौन सा दिन और समय सही रहेगा?",
    booked: `बढ़िया, आपकी ${agent.booking} की request book हो गई है। हमारी team जल्द ही confirm करने के लिए call करेगी।`,
    anything_else: "क्या मैं आपकी और कोई मदद कर सकती हूँ?",
    fallback: `अच्छा सवाल है। यह मैं अपनी team से confirm करवाती हूँ। क्या मैं ${agent.booking} book कर दूँ, ताकि वो आपको call कर सकें?`,
    didnt_catch: "माफ़ कीजिए, मैं ठीक से सुन नहीं पाई। एक बार फिर बोलेंगे?",
    bye: `${agent.business} में call करने के लिए धन्यवाद। आपका दिन शुभ हो!`,
    faq_1: agent.faqClips[0].hi,
    faq_2: agent.faqClips[1].hi,
    faq_3: agent.faqClips[2].hi,
  };
  return gender === "male" ? maleHindi(hi[clip]) : hi[clip];
}

/** Where a generated clip is served from (public/demo-voices/…). The manifest says which files exist. */
export const clipPath = (agent: VoiceAgentId, gender: Gender, lang: Lang, clip: ClipId, ext = "wav") => `/demo-voices/${agent}/${gender}/${lang}/${clip}.${ext}`;
export const clipKey = (agent: VoiceAgentId, gender: Gender, lang: Lang, clip: ClipId) => `${agent}/${gender}/${lang}/${clip}`;

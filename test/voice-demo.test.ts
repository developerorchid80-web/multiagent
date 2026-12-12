import { describe, expect, it } from "vitest";
import { CLIP_IDS, VOICE_AGENTS, agentById, clipText, maleHindi } from "../src/lib/voice-demo/agents";
import { indianMobile, parseVoiceAnswer, voiceSystemPrompt } from "../src/lib/voice-demo/brain";

describe("voice demo agents", () => {
  it("has 8 agents (7 industries + general), each with a female and a male persona and 3 FAQ clips", () => {
    expect(VOICE_AGENTS.map((a) => a.id)).toEqual(["real_estate", "travel", "healthcare", "household", "field_services", "marketing", "education", "general"]);
    for (const a of VOICE_AGENTS) {
      expect(a.female.name).not.toBe(a.male.name);
      expect(a.faqClips).toHaveLength(3);
      expect(a.knowledge.length).toBeGreaterThan(200);
    }
    expect(agentById("nope")).toBeUndefined();
  });

  it("every clip has text in both languages and both voices; male Hindi uses male verb forms", () => {
    for (const a of VOICE_AGENTS) for (const c of CLIP_IDS) for (const g of ["female", "male"] as const) for (const l of ["en", "hi"] as const) {
      expect(clipText(a, g, l, c).length).toBeGreaterThan(5);
    }
    const ra = agentById("real_estate")!;
    expect(clipText(ra, "female", "hi", "greeting")).toContain("Riya बोल रही हूँ");
    expect(clipText(ra, "male", "hi", "greeting")).toContain("Rohan बोल रहा हूँ");
    expect(maleHindi("मैं book कर सकती हूँ, समझ नहीं पाई")).toBe("मैं book कर सकता हूँ, समझ नहीं पाया");
  });

  it("the prompt names the persona, the facts and the clip catalogue", () => {
    const p = voiceSystemPrompt(agentById("travel")!, "male", "hi");
    expect(p).toContain("You are Aarav");
    expect(p).toContain("54,000");
    expect(p).toContain("faq_2:");
    expect(p).toContain("बोल रहा हूँ");
  });
});

describe("voice demo answers", () => {
  it("reads JSON answers, even wrapped in text or fences", () => {
    const a = parseVoiceAnswer('```json\n{"say":"Site visits run daily.","clip":"faq_3","lang":"en","booking":null,"end":false}\n```', "en");
    expect(a).toEqual({ say: "Site visits run daily.", clip: "faq_3", lang: "en", booking: null, end: false });
  });

  it("drops unknown clips and the greeting clip, keeps a complete booking", () => {
    const a = parseVoiceAnswer('{"say":"हो गया!","clip":"greeting","booking":{"name":"Karan","phone":"98450 12345","time":"Saturday 11 am","topic":"2 BHK"}}', "en");
    expect(a.clip).toBeNull();
    expect(a.lang).toBe("hi");
    expect(a.booking).toEqual({ name: "Karan", phone: "98450 12345", time: "Saturday 11 am", topic: "2 BHK" });
    expect(parseVoiceAnswer('{"say":"ok","clip":"evil","booking":{"name":"","phone":"1"}}', "en")).toMatchObject({ clip: null, booking: null });
  });

  it("falls back to plain text when the AI ignores the format", () => {
    expect(parseVoiceAnswer("Sure, our clinic opens at 9 am.", "en")).toEqual({ say: "Sure, our clinic opens at 9 am.", clip: null, lang: "en", booking: null, end: false });
  });

  it("accepts only real Indian mobile numbers, in any common format", () => {
    expect(indianMobile("98450 12345")).toBe("+919845012345");
    expect(indianMobile("+91-98450-12345")).toBe("+919845012345");
    expect(indianMobile("098450 12345")).toBe("+919845012345");
    expect(indianMobile("९८४५० १२३४५")).toBe("+919845012345");
    expect(indianMobile("12345")).toBeNull();
    expect(indianMobile("5845012345")).toBeNull();
  });
});

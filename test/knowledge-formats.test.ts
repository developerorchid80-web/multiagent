import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { Bm25Index, editDistance } from "../src/lib/knowledge/bm25";
import { chunkSections } from "../src/lib/knowledge/chunker";
import { KNOWLEDGE_ACCEPT, htmlToText, kindFromName, pptxToText, toSections, xlsxToText } from "../src/lib/knowledge/loaders";
import { checkQuality, joinPassages, prepareChunks, withContext, withTopics } from "../src/lib/knowledge/search";
import { phoneticKey, termGroups, transliterate } from "../src/lib/knowledge/tokenize";

/** Search over one document, the way the agent does (passages with their section as topic). */
function searcher(kind: Parameters<typeof prepareChunks>[0], text: string, title: string) {
  const items = withTopics(prepareChunks(kind, text, title).map((c, i) => ({ id: i, doc: 1, heading: c.heading, text: c.text }))).map((r, n) => ({ ...r, n }));
  const bm25 = new Bm25Index(items);
  return {
    items,
    top: (q: string) => {
      const h = bm25.search(q, 1)[0];
      return h ? { topic: h.item.topic, text: withContext(items, h.item.n), confidence: h.matched } : null;
    },
  };
}

async function xlsx(sheets: Record<string, (string | number)[][]>) {
  const zip = new JSZip();
  const strings: string[] = [];
  const names = Object.keys(sheets);
  zip.file("xl/workbook.xml", `<workbook xmlns:r="r"><sheets>${names.map((n, i) => `<sheet name="${n}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`);
  zip.file("xl/_rels/workbook.xml.rels", `<Relationships>${names.map((_, i) => `<Relationship Id="rId${i + 1}" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`);
  names.forEach((n, si) => {
    const rows = sheets[n].map((r, ri) => `<row r="${ri + 1}">${r.map((v, ci) => {
      const ref = `${String.fromCharCode(65 + ci)}${ri + 1}`;
      if (typeof v === "number") return `<c r="${ref}"><v>${v}</v></c>`;
      strings.push(v);
      return `<c r="${ref}" t="s"><v>${strings.length - 1}</v></c>`;
    }).join("")}</row>`);
    zip.file(`xl/worksheets/sheet${si + 1}.xml`, `<worksheet><sheetData>${rows.join("")}</sheetData></worksheet>`);
  });
  zip.file("xl/sharedStrings.xml", `<sst>${strings.map((s) => `<si><t>${s.replace(/&/g, "&amp;")}</t></si>`).join("")}</sst>`);
  return Buffer.from(await zip.generateAsync({ type: "uint8array" }));
}

describe("knowledge formats", () => {
  it("accepts Excel, PowerPoint and web pages", () => {
    expect(kindFromName("Prices.XLSX")).toBe("xlsx");
    expect(kindFromName("deck.pptx")).toBe("pptx");
    expect(kindFromName("page.htm")).toBe("html");
    expect(kindFromName("x.exe")).toBeNull();
    expect(KNOWLEDGE_ACCEPT).toContain(".xlsx");
  });

  it("reads an Excel price list: one passage per row, found by its values", async () => {
    const buf = await xlsx({
      Prices: [["Skyline price list 2026"], ["Project", "Location", "Configuration", "Price"], ["Skyline Greens", "Whitefield", "2 BHK", "78 lakh"], ["Skyline Heights", "Wakad", "2 BHK", "64 lakh"], ["Skyline Heights", "Wakad", "3 BHK", "89 lakh"]],
      Contacts: [["Office", "Phone"], ["Pune", "020 5550 1000"]],
    });
    const text = await xlsxToText(buf);
    const sections = toSections("xlsx", text, "Price list");
    expect(sections).toHaveLength(4);
    expect(sections[1].text).toBe("Project: Skyline Heights; Location: Wakad; Configuration: 2 BHK; Price: 64 lakh.");
    const s = searcher("xlsx", text, "Price list");
    expect(s.top("price of 2BHK in Wakad")?.text).toContain("64 lakh");
    expect(s.top("3 bhk wakad kitne ka hai")?.text).toContain("89 lakh");
    expect(s.top("pune office phone number")?.text).toContain("020 5550 1000");
  });

  it("reads PowerPoint slides with their titles and notes", async () => {
    const zip = new JSZip();
    const slide = (title: string, body: string) => `<p:sld><a:p><a:r><a:t>${title}</a:t></a:r></a:p><a:p><a:r><a:t>${body}</a:t></a:r></a:p></p:sld>`;
    zip.file("ppt/slides/slide1.xml", slide("Our services", "Deep cleaning, AC repair and pest control"));
    zip.file("ppt/slides/slide2.xml", slide("Warranty", "Every repair has a 30 day warranty"));
    zip.file("ppt/slides/slide10.xml", slide("Contact", "Call us on 1800 123 456"));
    zip.file("ppt/notesSlides/notesSlide2.xml", "<p:notes><a:t>Parts carry the maker's warranty too.</a:t></p:notes>");
    const text = await pptxToText(Buffer.from(await zip.generateAsync({ type: "uint8array" })));
    expect(text.indexOf("Slide 2")).toBeLessThan(text.indexOf("Slide 3"));
    const s = searcher("pptx", text, "Deck");
    expect(s.top("is there a warranty on repairs?")?.text).toMatch(/30 day warranty[\s\S]*maker's warranty/);
  });

  it("reads web pages without menus, scripts or footers", () => {
    const html = `<html><head><style>p{}</style></head><body><nav>Home | About | Login</nav><script>var x=1</script>
      <h1>Clinic FAQ</h1><h2>What are your timings?</h2><p>We are open 9&nbsp;am to 8 pm, Monday to Saturday.</p>
      <h2>Fees</h2><p>A consultation costs &#8377;600.</p><footer>© 2026 Cookie settings</footer></body></html>`;
    const text = htmlToText(html);
    expect(text).not.toMatch(/Login|var x|Cookie/);
    expect(text).toContain("₹600");
    const s = searcher("html", text, "Clinic site");
    expect(s.top("when do you open")?.topic).toBe("What are your timings?");
  });
});

describe("matching real-world questions", () => {
  it("transliterates Hindi the way people write Hinglish", () => {
    expect(transliterate("कमरा")).toBe("kamraa");
    expect(transliterate("समय")).toBe("samay");
    expect(phoneticKey(transliterate("कीमत"))).toBe(phoneticKey("kimat"));
    expect(phoneticKey("keemat")).toBe(phoneticKey("kimat"));
    expect(termGroups("किराया").flat()).toContain("rent");
  });

  it("finds Hindi documents from Hinglish questions and the other way round", () => {
    const hindi = searcher("md", "## किराया\n2 BHK फ्लैट का किराया 24,000 रुपये महीना है।\n\n## समय\nऑफिस सुबह 10 बजे खुलता है।", "हिंदी FAQ");
    expect(hindi.top("flat ka kiraya kitna hai")?.topic).toBe("किराया");
    const hinglish = searcher("md", "## Kiraya\nFlat ka kiraya 24000 rupaye mahina hai.\n\n## Location\nHum Wakad, Pune mein hain.", "Hinglish FAQ");
    expect(hinglish.top("किराया कितना है")?.topic).toBe("Kiraya");
    expect(hinglish.top("what is the rent")?.topic).toBe("Kiraya");
  });

  it("tolerates typos", () => {
    expect(editDistance("warrenty", "warranty")).toBe(1);
    expect(editDistance("apointment", "appointment")).toBe(1);
    const s = searcher("md", "## Warranty\nAll repairs have a 90 day warranty.\n\n## Appointments\nBook an appointment online or by phone.\n\n## Location\nWe are on MG Road.", "FAQ");
    expect(s.top("warrenty on repairs")?.topic).toBe("Warranty");
    expect(s.top("how to book apointment")?.topic).toBe("Appointments");
  });

  it("gives the whole answer when it spans several passages", () => {
    const long = Array.from({ length: 12 }, (_, i) => `Step ${i + 1} of the installation is described here in enough words to fill a passage.`).join(" ");
    const s = searcher("md", `## Installation\n${long} Finally the technician tests the earthing connection.`, "Manual");
    const hit = s.top("technician tests earthing connection");
    expect(hit?.text).toContain("earthing");
    expect(hit?.text.length).toBeGreaterThan(400);
    expect(joinPassages("One sentence here. Shared sentence that overlaps.", "Shared sentence that overlaps. Next part.")).toBe("One sentence here. Shared sentence that overlaps. Next part.");
  });
});

describe("upload quality check", () => {
  const chunks = (kind: Parameters<typeof prepareChunks>[0], text: string, title = "Doc") => prepareChunks(kind, text, title);

  it("passes a well-structured FAQ", () => {
    const faq = ["Opening hours", "Home loan", "Site visits", "Booking amount", "Parking", "Possession date"].map((t, i) => `## ${t}\nAnswer number ${i} about ${t.toLowerCase()} with details.`).join("\n\n");
    const q = checkQuality(chunks("md", faq), { title: "Doc", chars: faq.length });
    expect(q.selfTest).toEqual({ asked: 6, found: 6 });
    expect(q.warnings).toEqual([]);
  });

  it("warns about scanned pages, missing headings and duplicates", () => {
    const wall = "the product works well and customers like it a lot. ".repeat(400);
    const q = checkQuality(chunks("txt", wall), { title: "Doc", chars: wall.length, pages: 200 });
    expect(q.warnings.join(" ")).toMatch(/little or no text/);
    expect(q.warnings.join(" ")).toMatch(/without headings/);
    expect(q.warnings.join(" ")).toMatch(/repeat the same text/);
  });

  it("is fast on a 100-page document", () => {
    const big = Array.from({ length: 600 }, (_, i) => `## Topic ${i} about item ${i * 7}\nDetails for topic ${i}: price ${i * 100} rupees, warranty ${i % 5} years, colour code ${i * 13}.`).join("\n\n");
    const t = Date.now();
    const q = checkQuality(chunkSections(toSections("md", big, "Big")).map((c) => ({ heading: c.heading ?? null, text: c.text })), { title: "Big", chars: big.length, pages: 100 });
    // Generous bound: the suite runs ~50 workers in parallel, so wall-clock time varies; this still catches quadratic blow-ups.
    expect(Date.now() - t).toBeLessThan(1500);
    expect(q.selfTest.asked).toBe(20);
    expect(q.selfTest.found).toBeGreaterThanOrEqual(18);
  });
});

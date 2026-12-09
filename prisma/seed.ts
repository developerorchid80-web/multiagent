/**
 * Starting data for a fresh database: the platform owner's organization (it may use the provider keys in
 * the server environment) with its first admin. Safe to run again: it only adds what is missing.
 * Everyone else creates their own workspace at /signup.
 *
 *   npm run db:seed
 */
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { PrismaClient } from "@prisma/client";
import { chunkSections } from "../src/lib/knowledge/chunker";
import { toSections } from "../src/lib/knowledge/loaders";
import { INDUSTRIES } from "../src/lib/industries";

const prisma = new PrismaClient();

/** Same format as src/lib/crypto.ts (that file is server-only, so it is not imported here). */
function encrypt(plain: string) {
  const k = process.env.ENCRYPTION_KEY?.trim() || process.env.AUTH_SECRET?.trim();
  if (!k || k.length < 32) throw new Error("Set AUTH_SECRET (or ENCRYPTION_KEY), 32+ characters, before seeding.");
  const key = createHash("sha256").update(`mv-secrets:${k}`).digest();
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return ["v1", iv.toString("base64url"), c.getAuthTag().toString("base64url"), body.toString("base64url")].join(".");
}

async function main() {
  const email = process.env.SEED_ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.SEED_ADMIN_PASSWORD ?? "";
  const company = process.env.SEED_COMPANY?.trim() || "My Business";
  const industry = (process.env.SEED_INDUSTRY?.trim() || "general") as keyof typeof INDUSTRIES;
  const ind = INDUSTRIES[industry] ?? INDUSTRIES.general;

  let org = await prisma.organization.findFirst({ where: { usePlatformKeys: true }, orderBy: { id: "asc" } });
  if (!org) {
    org = await prisma.organization.create({ data: { name: company, industry: ind.id, publicKey: randomBytes(18).toString("base64url"), usePlatformKeys: true, kind: "platform" } });
    console.log(`✓ owner organization created: ${org.name}`);
  } else console.log(`• owner organization exists: ${org.name}`);

  await prisma.settings.upsert({
    where: { organizationId: org.id },
    update: {},
    create: { organizationId: org.id, businessName: org.name, webhookSecretEnc: encrypt(randomBytes(32).toString("base64url")) },
  });
  console.log("✓ settings");

  if (!(await prisma.agent.findFirst({ where: { organizationId: org.id } }))) {
    await prisma.agent.create({ data: { organizationId: org.id, name: "Main agent", industry: ind.id, agentName: ind.agentName, isDefault: true } });
    console.log(`✓ default agent (${ind.name}, ${ind.agentName})`);
  } else console.log("• agents exist");

  if (email && password.length >= 12) {
    const exists = await prisma.user.findUnique({ where: { email } });
    if (!exists) {
      await prisma.user.create({ data: { organizationId: org.id, email, name: process.env.SEED_ADMIN_NAME || "Admin", role: "SUPER_ADMIN", passwordHash: await bcrypt.hash(password, 12) } });
      console.log(`✓ admin user created: ${email}`);
    } else console.log(`• admin user exists: ${email}`);
  } else console.warn("! SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD (12+ chars) not set, no admin created");

  const title = `${ind.name} FAQ (sample — replace)`;
  if (!(await prisma.knowledgeDocument.findFirst({ where: { organizationId: org.id } }))) {
    const chunks = chunkSections(toSections("md", ind.sampleFaq, title));
    const doc = await prisma.knowledgeDocument.create({ data: { organizationId: org.id, title, category: "faq", fileName: "sample-faq.md", chars: ind.sampleFaq.length } });
    await prisma.knowledgeChunk.createMany({ data: chunks.map((c, i) => ({ organizationId: org!.id, documentId: doc.id, position: i, heading: c.heading?.slice(0, 300) ?? null, text: c.text })) });
    console.log(`✓ sample FAQ (${chunks.length} passages)`);
  } else console.log("• knowledge exists");
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());

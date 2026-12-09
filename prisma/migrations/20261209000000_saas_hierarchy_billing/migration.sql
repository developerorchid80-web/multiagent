-- SaaS hierarchy (platform -> merchant -> sub-merchant), minute packages with expiry, call reservations for
-- concurrency-safe billing, multiple voice-platform accounts (Vapi keys), an LLM model registry and the
-- live demo studio. Additive only: existing rows keep working (every workspace stays a per-minute merchant).
-- DropIndex
DROP INDEX "WalletTransaction_callId_key";

-- AlterTable
ALTER TABLE "Call" ADD COLUMN     "llmModel" VARCHAR(100),
ADD COLUMN     "providerAccountId" UUID,
ADD COLUMN     "reservation" JSONB,
ADD COLUMN     "reservedSeconds" INTEGER;

-- AlterTable
ALTER TABLE "Organization" ADD COLUMN     "billingMode" VARCHAR(12) NOT NULL DEFAULT 'per_minute',
ADD COLUMN     "billingNotes" TEXT,
ADD COLUMN     "childRatePaisePerMin" INTEGER,
ADD COLUMN     "kind" VARCHAR(12) NOT NULL DEFAULT 'merchant',
ADD COLUMN     "maxConcurrentCalls" INTEGER,
ADD COLUMN     "packageOverage" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "parentId" INTEGER,
ADD COLUMN     "suspendedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "WalletTransaction" ADD COLUMN     "balanceBeforePaise" INTEGER,
ADD COLUMN     "currency" VARCHAR(3) NOT NULL DEFAULT 'INR',
ADD COLUMN     "packageAssignmentId" UUID,
ADD COLUMN     "packageSeconds" INTEGER;

-- CreateTable
CREATE TABLE "Package" (
    "id" UUID NOT NULL,
    "ownerOrgId" INTEGER NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "description" VARCHAR(300),
    "minutes" INTEGER NOT NULL,
    "pricePaise" INTEGER NOT NULL,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'INR',
    "validityDays" INTEGER NOT NULL DEFAULT 30,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "Package_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PackageAssignment" (
    "id" UUID NOT NULL,
    "organizationId" INTEGER NOT NULL,
    "packageId" UUID,
    "name" VARCHAR(80) NOT NULL,
    "secondsTotal" INTEGER NOT NULL,
    "secondsUsed" INTEGER NOT NULL DEFAULT 0,
    "pricePaise" INTEGER NOT NULL,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'INR',
    "startsAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "status" VARCHAR(12) NOT NULL DEFAULT 'active',
    "paidFrom" VARCHAR(10) NOT NULL DEFAULT 'manual',
    "autoRenew" BOOLEAN NOT NULL DEFAULT false,
    "renewedFromId" UUID,
    "reference" VARCHAR(120),
    "assignedById" INTEGER,
    "note" VARCHAR(300),
    "lowNotifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PackageAssignment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProviderAccount" (
    "id" UUID NOT NULL,
    "provider" VARCHAR(12) NOT NULL DEFAULT 'vapi',
    "label" VARCHAR(80) NOT NULL,
    "apiKeyEnc" TEXT NOT NULL,
    "keyHint" VARCHAR(8) NOT NULL,
    "publicKey" VARCHAR(80),
    "active" BOOLEAN NOT NULL DEFAULT true,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "status" VARCHAR(12) NOT NULL DEFAULT 'untested',
    "lastTestedAt" TIMESTAMP(3),
    "lastError" VARCHAR(300),
    "accountInfo" JSONB,
    "maxConcurrent" INTEGER,
    "config" JSONB,
    "callsTotal" INTEGER NOT NULL DEFAULT 0,
    "errorsTotal" INTEGER NOT NULL DEFAULT 0,
    "lastUsedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProviderAccount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProviderAccountAssignment" (
    "providerAccountId" UUID NOT NULL,
    "organizationId" INTEGER NOT NULL,
    "priority" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProviderAccountAssignment_pkey" PRIMARY KEY ("providerAccountId","organizationId")
);

-- CreateTable
CREATE TABLE "LlmProvider" (
    "id" UUID NOT NULL,
    "provider" VARCHAR(20) NOT NULL,
    "label" VARCHAR(80) NOT NULL,
    "apiKeyEnc" TEXT,
    "keyHint" VARCHAR(8),
    "active" BOOLEAN NOT NULL DEFAULT true,
    "status" VARCHAR(12) NOT NULL DEFAULT 'untested',
    "lastTestedAt" TIMESTAMP(3),
    "lastError" VARCHAR(300),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LlmProvider_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LlmModel" (
    "id" UUID NOT NULL,
    "providerId" UUID NOT NULL,
    "model" VARCHAR(80) NOT NULL,
    "label" VARCHAR(80) NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "temperature" DOUBLE PRECISION,
    "maxTokens" INTEGER,
    "inputUsdCentsPer1M" INTEGER,
    "outputUsdCentsPer1M" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LlmModel_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LlmModelAssignment" (
    "modelId" UUID NOT NULL,
    "organizationId" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LlmModelAssignment_pkey" PRIMARY KEY ("modelId","organizationId")
);

-- CreateTable
CREATE TABLE "LiveDemoConfig" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "title" VARCHAR(120) NOT NULL DEFAULT 'Talk to our AI voice agent',
    "agentName" VARCHAR(60) NOT NULL DEFAULT 'Ava',
    "llmProvider" VARCHAR(20) NOT NULL DEFAULT 'openai',
    "llmModel" VARCHAR(80) NOT NULL DEFAULT 'gpt-4.1-mini',
    "voiceProvider" VARCHAR(12) NOT NULL DEFAULT 'vapi',
    "voiceId" VARCHAR(80) NOT NULL DEFAULT 'Naina',
    "language" VARCHAR(10) NOT NULL DEFAULT 'multi',
    "temperature" DOUBLE PRECISION NOT NULL DEFAULT 0.6,
    "systemPrompt" TEXT NOT NULL,
    "firstMessage" VARCHAR(400) NOT NULL,
    "maxDurationSec" INTEGER NOT NULL DEFAULT 180,
    "perIpPerHour" INTEGER NOT NULL DEFAULT 4,
    "maxSessionsPerDay" INTEGER NOT NULL DEFAULT 200,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LiveDemoConfig_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LiveDemoSession" (
    "id" UUID NOT NULL,
    "ipHash" VARCHAR(64) NOT NULL,
    "vapiCallId" VARCHAR(80),
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),
    "durationSec" INTEGER,

    CONSTRAINT "LiveDemoSession_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Package_ownerOrgId_deletedAt_idx" ON "Package"("ownerOrgId", "deletedAt");

-- CreateIndex
CREATE UNIQUE INDEX "PackageAssignment_reference_key" ON "PackageAssignment"("reference");

-- CreateIndex
CREATE INDEX "PackageAssignment_organizationId_status_expiresAt_idx" ON "PackageAssignment"("organizationId", "status", "expiresAt");

-- CreateIndex
CREATE INDEX "PackageAssignment_status_expiresAt_idx" ON "PackageAssignment"("status", "expiresAt");

-- CreateIndex
CREATE INDEX "ProviderAccount_provider_active_idx" ON "ProviderAccount"("provider", "active");

-- CreateIndex
CREATE INDEX "ProviderAccountAssignment_organizationId_priority_idx" ON "ProviderAccountAssignment"("organizationId", "priority");

-- CreateIndex
CREATE UNIQUE INDEX "LlmProvider_provider_key" ON "LlmProvider"("provider");

-- CreateIndex
CREATE UNIQUE INDEX "LlmModel_providerId_model_key" ON "LlmModel"("providerId", "model");

-- CreateIndex
CREATE INDEX "LlmModelAssignment_organizationId_idx" ON "LlmModelAssignment"("organizationId");

-- CreateIndex
CREATE INDEX "LiveDemoSession_startedAt_idx" ON "LiveDemoSession"("startedAt");

-- CreateIndex
CREATE INDEX "LiveDemoSession_ipHash_startedAt_idx" ON "LiveDemoSession"("ipHash", "startedAt");

-- CreateIndex
CREATE UNIQUE INDEX "WalletTransaction_organizationId_callId_key" ON "WalletTransaction"("organizationId", "callId");

-- AddForeignKey
ALTER TABLE "Organization" ADD CONSTRAINT "Organization_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Package" ADD CONSTRAINT "Package_ownerOrgId_fkey" FOREIGN KEY ("ownerOrgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PackageAssignment" ADD CONSTRAINT "PackageAssignment_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PackageAssignment" ADD CONSTRAINT "PackageAssignment_packageId_fkey" FOREIGN KEY ("packageId") REFERENCES "Package"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProviderAccountAssignment" ADD CONSTRAINT "ProviderAccountAssignment_providerAccountId_fkey" FOREIGN KEY ("providerAccountId") REFERENCES "ProviderAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProviderAccountAssignment" ADD CONSTRAINT "ProviderAccountAssignment_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LlmModel" ADD CONSTRAINT "LlmModel_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "LlmProvider"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LlmModelAssignment" ADD CONSTRAINT "LlmModelAssignment_modelId_fkey" FOREIGN KEY ("modelId") REFERENCES "LlmModel"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LlmModelAssignment" ADD CONSTRAINT "LlmModelAssignment_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill: the platform owner's workspace is the platform.
UPDATE "Organization" SET "kind" = 'platform' WHERE "usePlatformKeys" = true;

-- Database-level guards (the app checks these too; the database is the last line of defence).
ALTER TABLE "Organization" ADD CONSTRAINT "Organization_kind_check" CHECK ("kind" IN ('platform', 'merchant', 'sub_merchant'));
ALTER TABLE "Organization" ADD CONSTRAINT "Organization_billingMode_check" CHECK ("billingMode" IN ('per_minute', 'package'));
ALTER TABLE "Organization" ADD CONSTRAINT "Organization_parent_not_self" CHECK ("parentId" IS NULL OR "parentId" <> "id");
ALTER TABLE "Organization" ADD CONSTRAINT "Organization_creditLimit_nonneg" CHECK ("creditLimitPaise" >= 0);
ALTER TABLE "Package" ADD CONSTRAINT "Package_values_check" CHECK ("minutes" > 0 AND "pricePaise" >= 0 AND "validityDays" > 0);
ALTER TABLE "PackageAssignment" ADD CONSTRAINT "PackageAssignment_seconds_check"
  CHECK ("secondsTotal" > 0 AND "secondsUsed" >= 0 AND "secondsUsed" <= "secondsTotal");
ALTER TABLE "PackageAssignment" ADD CONSTRAINT "PackageAssignment_status_check" CHECK ("status" IN ('active', 'exhausted', 'expired', 'cancelled'));

-- The wallet ledger is append-only: a row can never be edited (corrections are new rows).
CREATE OR REPLACE FUNCTION wallet_tx_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'WalletTransaction rows are immutable; add a correcting entry instead';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS wallet_tx_no_update ON "WalletTransaction";
CREATE TRIGGER wallet_tx_no_update BEFORE UPDATE ON "WalletTransaction" FOR EACH ROW EXECUTE FUNCTION wallet_tx_immutable();
DROP TRIGGER IF EXISTS wallet_tx_no_delete ON "WalletTransaction";
CREATE TRIGGER wallet_tx_no_delete BEFORE DELETE ON "WalletTransaction" FOR EACH ROW EXECUTE FUNCTION wallet_tx_immutable();

CREATE INDEX "Organization_parentId_idx" ON "Organization"("parentId");
CREATE INDEX "Call_providerAccountId_idx" ON "Call"("providerAccountId");
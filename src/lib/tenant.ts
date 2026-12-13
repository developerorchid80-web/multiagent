import "server-only";
import { prisma } from "./db";

/**
 * Tenant isolation. `forOrg(id)` returns a Prisma client that automatically limits every query on
 * customer data to one organization: reads and updates get `organizationId = id` added to their filter,
 * creates get it added to their data, and an update can never move a row to another organization.
 * Pages, actions and webhooks only touch customer data through this client, so one account can never
 * read or change another account's contacts, calls, recordings or settings.
 */

/** Models that carry organizationId (CallMessage and PasswordResetToken are reached through their parent). */
export const TENANT_MODELS = new Set([
  "User", "Agent", "AuditLog", "Contact", "Call", "Task", "Appointment", "DoNotCall", "KnowledgeDocument", "KnowledgeChunk", "Settings", "ProviderState",
  // Conversation Intelligence & Data Automation
  "Questionnaire", "QuestionnaireField", "QuestionCondition", "CallEvent", "CallAnalysis", "ExtractedAnswer", "ExportJob", "Integration",
  "AutomationLog", "ApiToken", "PhoneNumber",
  // Prepaid wallet ledger
  "WalletTransaction",
  // Consultations booked on calls, customer support tickets
  "Consultation", "SupportTicket",
  // Minute packages given to a workspace
  "PackageAssignment",
  // Provider account and LLM model assignments per workspace
  "ProviderAccountAssignment", "LlmModelAssignment",
]);

const FILTERED = new Set([
  "findUnique", "findUniqueOrThrow", "findFirst", "findFirstOrThrow", "findMany", "count", "aggregate", "groupBy",
  "update", "updateMany", "updateManyAndReturn", "delete", "deleteMany", "upsert",
]);

type Args = { where?: Record<string, unknown>; data?: unknown; create?: Record<string, unknown>; update?: Record<string, unknown> };

/** Adds the organization to one query's arguments (pure; unit-tested). */
export function scopeArgs(model: string, operation: string, args: Args | undefined, organizationId: number): Args | undefined {
  if (!TENANT_MODELS.has(model)) return args;
  const a: Args = { ...(args ?? {}) };
  if (FILTERED.has(operation)) a.where = { ...(a.where ?? {}), organizationId };
  if (operation === "create") a.data = { ...((a.data as Record<string, unknown>) ?? {}), organizationId };
  if (operation === "createMany" || operation === "createManyAndReturn") {
    const rows = Array.isArray(a.data) ? a.data : [a.data];
    a.data = rows.map((r) => ({ ...(r as Record<string, unknown>), organizationId }));
  }
  if (operation === "upsert") {
    a.create = { ...(a.create ?? {}), organizationId };
    if (a.update && "organizationId" in a.update) {
      const { organizationId: _drop, ...rest } = a.update;
      void _drop;
      a.update = rest;
    }
  }
  // Never let an update move a row into another organization.
  if ((operation === "update" || operation === "updateMany" || operation === "updateManyAndReturn") && a.data && typeof a.data === "object" && "organizationId" in (a.data as object)) {
    const { organizationId: _drop, ...rest } = a.data as Record<string, unknown>;
    void _drop;
    a.data = rest;
  }
  return a;
}

function build(organizationId: number) {
  return prisma.$extends({
    name: `org-${organizationId}`,
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          return query(scopeArgs(model, operation, args as Args, organizationId) as typeof args);
        },
      },
    },
  });
}

export type TenantDb = ReturnType<typeof build>;

const g = globalThis as unknown as { tenantClients?: Map<number, TenantDb> };
const clients = (g.tenantClients ??= new Map());

/** A client limited to one organization (cached per organization; it shares the one connection pool). */
export function forOrg(organizationId: number): TenantDb {
  if (!Number.isSafeInteger(organizationId) || organizationId <= 0) throw new Error("Invalid organization");
  let c = clients.get(organizationId);
  if (!c) {
    c = build(organizationId);
    if (clients.size > 500) clients.clear();
    clients.set(organizationId, c);
  }
  return c;
}

import { apiAuth } from "@/lib/api/auth";
import { badRequest, notFound, ok, withApi } from "@/lib/api/errors";
import { verifyConversation } from "@/lib/intel/answers";
import { MANAGERS } from "@/lib/roles";

type Ctx = { params: Promise<{ id: string }> };

/** POST /api/v1/conversations/:id/verify — mark every current extracted answer as verified. */
export const POST = withApi<Ctx>(async (req, { params }) => {
  const ctx = await apiAuth(req, { roles: MANAGERS });
  if (ctx.userId === null) throw badRequest("Verification records who verified: sign in to verify (API tokens cannot verify answers).");
  const callId = Number((await params).id);
  if (!Number.isSafeInteger(callId) || callId <= 0) throw notFound("Conversation");
  if (!(await ctx.db.call.findUnique({ where: { id: callId }, select: { id: true } }))) throw notFound("Conversation");
  const r = await verifyConversation({ id: ctx.orgId, db: ctx.db }, callId, ctx.userId);
  return ok({ data: r });
});

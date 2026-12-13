import { apiAuth } from "@/lib/api/auth";
import { notFound, ok, withApi } from "@/lib/api/errors";
import { getConversation } from "@/lib/intel-admin/conversations";

type Ctx = { params: Promise<{ id: string }> };

/** GET /api/v1/conversations/:id/answers — current answers; ?history=1 adds superseded versions. */
export const GET = withApi<Ctx>(async (req, { params }) => {
  const ctx = await apiAuth(req);
  const id = Number((await params).id);
  if (!Number.isSafeInteger(id) || id <= 0) throw notFound("Conversation");
  const history = new URL(req.url).searchParams.get("history") === "1";
  const c = await getConversation(ctx.db, id, { history });
  if (!c) throw notFound("Conversation");
  return ok({ data: { callId: c.call.id, questionnaire: c.questionnaire, fields: c.fields, answers: c.answers, history: c.history, progress: c.progress } });
});

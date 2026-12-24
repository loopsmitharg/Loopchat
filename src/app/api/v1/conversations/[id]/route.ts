import { tenantRoute } from "@/server/http/api";
import { getConversationDetail, markRead } from "@/server/services/conversations";

export const GET = tenantRoute(async ({ ctx, params }) => {
  const detail = await getConversationDetail(ctx, params.id);
  await markRead(ctx, params.id);
  return detail;
});

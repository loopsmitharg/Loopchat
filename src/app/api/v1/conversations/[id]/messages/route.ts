import { tenantRoute, readJson } from "@/server/http/api";
import { z } from "zod";
import { getThreadPage } from "@/server/services/conversations";
import { sendOutbound } from "@/server/services/outbound";

/** Mensajes anteriores (`?before=<cursor>`; sin cursor, los últimos). No marca como leído ni cambia el estado. */
export const GET = tenantRoute(async ({ req, ctx, params }) => getThreadPage(ctx, params.id, req.nextUrl.searchParams.get("before") ?? undefined));

export const POST = tenantRoute(
  async ({ req, ctx, params }) => {
    const body = await readJson(req, z.object({ text: z.string().min(1).max(4096), idempotencyKey: z.string().min(8).max(200) }));
    return sendOutbound(ctx, { conversationId: params.id, text: body.text, idempotencyKey: `ui:${body.idempotencyKey}` });
  },
  { permission: "conversation:reply", rateLimit: { max: 40 } },
);

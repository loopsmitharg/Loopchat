import "server-only";
import { and, eq, sql } from "drizzle-orm";
import { ars, confirmPayment, type CheckoutState } from "@/lib/checkout";
import { typingDelayMs } from "@/lib/message-split";
import { actorUserId, assertCan, type Ctx } from "../authz/context";
import { db } from "../db";
import { bots, botVersions, conversationActivity, conversations } from "../db/schema";
import { handoffWithPolicy } from "../flows/policy";
import { settingsFromVersion } from "../flows/settings";
import { badRequest, forbidden, notFound } from "../http/errors";
import { enqueue } from "../jobs/queue";
import { log } from "../log";
import { retryOutbound, sendOutbound } from "./outbound";
import { assertOperational } from "./usage";

/** Configuración con la que el bot llevó el proceso (la versión exacta, aunque después se haya publicado otra). */
async function flowOf(tenantId: string, st: CheckoutState) {
  if (!st.botId || !st.versionId) return null;
  const [bot, version] = await Promise.all([
    db.query.bots.findFirst({ where: and(eq(bots.id, st.botId), eq(bots.tenantId, tenantId)) }),
    db.query.botVersions.findFirst({ where: and(eq(botVersions.id, st.versionId), eq(botVersions.tenantId, tenantId)) }),
  ]);
  if (!bot || !version) return null;
  const config = settingsFromVersion(bot, version.settings).config;
  const flow = config.checkout.flows.find((f) => f.key === st.flow);
  return flow ? { bot, config, flow } : null;
}

/**
 * Confirmación MANUAL del pago base: la única vía para darlo por confirmado (no hay integración con el
 * medio de cobro). Si el bot sigue a cargo, continúa solo (adicional o derivación); si la conversación ya
 * está en manos de una persona, solo queda registrado.
 */
export async function confirmCheckoutPayment(ctx: Ctx, conversationId: string): Promise<{ next: "bot" | "human"; pendingUpsell: string | null }> {
  assertCan(ctx, "conversation:reply");
  if (ctx.actor.kind !== "user") throw forbidden("Solo una persona del equipo puede confirmar un pago.");
  const { role, userId } = ctx.actor;
  await assertOperational(ctx.tenantId);
  return db.transaction(async (tx) => {
    await tx.execute(sql`select id from conversations where id = ${conversationId} and tenant_id = ${ctx.tenantId} for update`);
    const conv = await tx.query.conversations.findFirst({ where: and(eq(conversations.id, conversationId), eq(conversations.tenantId, ctx.tenantId)) });
    if (!conv) throw notFound("Conversación no encontrada.");
    if (role === "agent" && conv.assigneeUserId && conv.assigneeUserId !== userId) throw forbidden("Esta conversación tiene otro responsable.");
    const found = conv.checkout ? await flowOf(ctx.tenantId, conv.checkout) : null;
    const r = found && confirmPayment(found.flow, conv.checkout!);
    if (!found || !r) throw badRequest("Esta conversación no tiene un pago pendiente de confirmar.");
    const botInCharge = conv.attentionMode === "bot";
    const state: CheckoutState = botInCharge ? r.state : { ...r.state, step: "done" };
    await tx.update(conversations).set({ checkout: state, version: conv.version + 1, updatedAt: new Date() }).where(eq(conversations.id, conv.id));
    const [act] = await tx
      .insert(conversationActivity)
      .values({ tenantId: ctx.tenantId, conversationId: conv.id, kind: "payment_confirmed", actorKind: "user", actorUserId: actorUserId(ctx), reason: `${found.flow.label}: pago de ${ars(found.flow.amount)}`, data: { flow: found.flow.key, amount: found.flow.amount } })
      .returning({ id: conversationActivity.id });
    if (botInCharge) await enqueue("checkout.paid", { conversationId: conv.id, confirmationId: act.id, messages: r.messages, handoff: r.handoff }, { tenantId: ctx.tenantId, dedupKey: `checkout:${act.id}`, maxAttempts: 3 }, tx);
    const u = found.flow.upsell;
    return { next: botInCharge ? "bot" : "human", pendingUpsell: !botInCharge && u ? `${u.label} (${ars(u.amount)})` : null };
  });
}

/** Después de la confirmación: envía los textos fijos y, si el flujo no tiene adicional, deriva. Idempotente. */
export async function continueAfterPayment(tenantId: string, job: { conversationId: string; confirmationId: string; messages: string[]; handoff: string | null }, lastAttempt: boolean) {
  const conv = await db.query.conversations.findFirst({ where: and(eq(conversations.id, job.conversationId), eq(conversations.tenantId, tenantId)) });
  if (!conv?.checkout || conv.attentionMode !== "bot") return;
  const found = await flowOf(tenantId, conv.checkout);
  if (!found) return;
  const { bot, config, flow } = found;
  const ctx: Ctx = { tenantId, actor: { kind: "bot", botId: bot.id } };
  let failure: string | null = null;
  try {
    for (const [i, text] of job.messages.entries()) {
      if (i > 0) await new Promise((r) => setTimeout(r, typingDelayMs(text)));
      const res = await sendOutbound(ctx, { conversationId: conv.id, text, idempotencyKey: `checkout:${job.confirmationId}:${i}`, origin: { botId: bot.id, versionId: conv.checkout.versionId ?? undefined } });
      if (res.duplicate && res.status === "failed") await retryOutbound(ctx, res.messageId);
      if (res.skipped) {
        failure = "otro bot o una persona tomó la conversación";
        break;
      }
    }
  } catch (e) {
    // ventana de 24 h cerrada, número desconectado…: no tiene sentido reintentar; un error de envío sí
    if ((e as { status?: number }).status === 502 && !lastAttempt) throw e;
    failure = (e as Error).message;
    log.warn("checkout.paid_messages_failed", { tenantId, conversationId: conv.id, err: failure });
  }
  if (!failure && !job.handoff) return; // queda esperando la respuesta sobre el adicional
  const u = flow.upsell;
  const reason = job.handoff ?? `${flow.label}: pago base de ${ars(flow.amount)} CONFIRMADO. No se pudo ofrecer ${u?.label ?? "el adicional"}${u ? ` (${ars(u.amount)})` : ""} por chat (${failure}): ofrecelo vos.`;
  await handoffWithPolicy({ tenantId, conversationId: conv.id, botId: bot.id, reason, code: "checkout", config, sendTransfer: !failure, transferKey: `checkout:${job.confirmationId}:transfer` });
  await db.update(conversations).set({ checkout: sql`jsonb_set(${conversations.checkout}, '{step}', '"done"')` }).where(eq(conversations.id, conv.id));
}

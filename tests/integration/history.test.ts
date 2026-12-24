import { and, eq, isNotNull } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import type { Ctx } from "@/server/authz/context";
import { db } from "@/server/db";
import { channelConnections, contacts, conversationActivity, conversations, messages } from "@/server/db/schema";
import { getConversationDetail, getThreadPage, listConversations, setConversationStatus } from "@/server/services/conversations";
import { purgeOldWebhookPayloads } from "@/server/services/ops";
import { twoTenants } from "../helpers/factory";
import { localConversation, provisionWithChannel, settle, simIncoming, simMessages, startWebhookRelay } from "../helpers/chatwoot";

beforeAll(startWebhookRelay);

const sim = (path: string, body: unknown) => fetch(`http://localhost:3011/__sim/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const texts = (n: number) => Array.from({ length: n }, (_, i) => `mensaje ${i + 1}`);
let seq = 0;

async function chat(count: number) {
  const { A, ctxA, ctxB } = await twoTenants();
  const { accountId } = await provisionWithChannel(ctxA);
  const phone = `+54911${String(Date.now()).slice(-5)}${String(seq++).padStart(3, "0")}`;
  const send = async (content: string) => (await simIncoming(accountId, { phone, content })).conversationId;
  let cw = 0;
  for (const t of texts(count)) cw = await send(t);
  await settle(8000);
  return { A, ctx: ctxA, ctxB, accountId, cw, send, conv: (await localConversation(A.id, cw))! };
}

/** Todas las páginas hacia atrás, como "Ver mensajes anteriores". */
async function walk(ctx: Ctx, id: string) {
  const pages: string[][] = [];
  let cursor: string | undefined;
  do {
    const p = await getThreadPage(ctx, id, cursor);
    expect(p.remoteError).toBeNull();
    pages.push(p.thread.map((m) => m.content!));
    cursor = p.olderCursor ?? undefined;
  } while (cursor);
  return { sizes: pages.map((p) => p.length), all: pages.reverse().flat() };
}

describe("páginas del historial", () => {
  it("65 mensajes: están en Chatwoot y registrados en Loopchat, y se entregan completos, en orden y sin repetir", async () => {
    const c = await chat(65);
    expect((await simMessages(c.accountId, c.cw)).map((m) => m.content)).toEqual(texts(65));
    expect(await db.select().from(messages).where(and(eq(messages.conversationId, c.conv.id), isNotNull(messages.chatwootMessageId)))).toHaveLength(65);
    const first = await getConversationDetail(c.ctx, c.conv.id);
    expect(first.thread.map((m) => m.content)).toEqual(texts(65).slice(-20));
    expect((await getConversationDetail(c.ctx, c.conv.id)).thread).toEqual(first.thread); // recargar
    expect(await walk(c.ctx, c.conv.id)).toEqual({ sizes: [20, 20, 20, 5], all: texts(65) });
    await purgeOldWebhookPayloads(0); // la limpieza diaria no toca el historial
    expect((await walk(c.ctx, c.conv.id)).all).toEqual(texts(65));
  });

  it("los avisos internos no ocultan mensajes ni cortan la paginación, aunque llenen páginas enteras", async () => {
    const c = await chat(30);
    await sim("activity", { accountId: c.accountId, conversationId: c.cw, count: 45 });
    await c.send("último");
    await settle();
    const d = await getConversationDetail(c.ctx, c.conv.id);
    expect(d.thread.length).toBeGreaterThanOrEqual(10);
    expect(d.olderCursor).not.toBeNull();
    expect((await walk(c.ctx, c.conv.id)).all).toEqual([...texts(30), "último"]);
  });

  it("un envío fallido aparece una sola vez, en la página que le corresponde", async () => {
    const c = await chat(45);
    // horas distintas para poder ubicarlo entre mensajes
    const base = Math.floor(Date.now() / 1000) - 5000;
    await sim("spread", { accountId: c.accountId, conversationId: c.cw, from: base });
    for (const [text, i] of [["falló reciente", 44], ["falló en el medio", 12], ["falló al principio", -5]] as const)
      await db.insert(messages).values({ tenantId: c.A.id, conversationId: c.conv.id, direction: "out", senderKind: "agent", status: "failed", pendingContent: text, createdAt: new Date((base + i) * 1000 + 500) });
    const { all } = await walk(c.ctx, c.conv.id);
    const expected = texts(45);
    expected.splice(45, 0, "falló reciente");
    expected.splice(13, 0, "falló en el medio");
    expected.unshift("falló al principio");
    expect(all).toEqual(expected);
  });

  it("si Chatwoot falla no se inventa un historial vacío; un cursor inválido se rechaza", async () => {
    const c = await chat(25);
    const { olderCursor } = await getThreadPage(c.ctx, c.conv.id);
    await db.update(conversations).set({ chatwootConversationId: 999_999 }).where(eq(conversations.id, c.conv.id));
    expect(await getThreadPage(c.ctx, c.conv.id, olderCursor!)).toMatchObject({ thread: [], olderCursor, remoteError: expect.any(String) });
    await expect(getThreadPage(c.ctx, c.conv.id, "1; drop table")).rejects.toThrow();
  });
});

describe("conversaciones previas", () => {
  it("resuelto + nuevo: la previa queda aparte, completa, con su estado, y verla no la reabre ni cambia nada", async () => {
    const c = await chat(65);
    // reabrir a mano conserva la misma conversación y todo su historial
    for (const st of ["resolved", "open", "resolved"] as const) {
      await setConversationStatus(c.ctx, c.conv.id, st);
      await settle();
    }
    const cw2 = await c.send("volví");
    await settle();
    const second = (await localConversation(c.A.id, cw2))!;
    expect(second.id).not.toBe(c.conv.id);
    const snapshot = async () => ({ conv: await localConversation(c.A.id, c.cw), activity: (await db.select().from(conversationActivity).where(eq(conversationActivity.conversationId, c.conv.id))).length, total: (await simMessages(c.accountId, c.cw)).length });
    const before = await snapshot();

    const d = await getConversationDetail(c.ctx, second.id);
    expect(d.thread.map((m) => m.content)).toEqual(["volví"]);
    expect(d.previous).toEqual([{ id: c.conv.id, status: "resolved", lastMessageAt: before.conv!.lastMessageAt }]);
    expect((await walk(c.ctx, c.conv.id)).all).toEqual(texts(65));
    expect((await walk(c.ctx, second.id)).all).toEqual(["volví"]);
    expect(await snapshot()).toEqual(before);
    expect(before.conv!.unreadCount).toBeGreaterThan(0); // tampoco la marca como leída
    // desde la vieja no se ofrecen las posteriores
    expect((await getConversationDetail(c.ctx, c.conv.id)).previous).toEqual([]);
  });

  it("solo las del mismo contacto, empresa y canal", async () => {
    const { A, B, ctxA, ctxB } = await twoTenants();
    const channel = async (tenantId: string, n: number) => (await db.insert(channelConnections).values({ tenantId, displayName: `Canal ${n}`, phoneNumber: `+5491100${String(Date.now()).slice(-5)}${n}`, phoneNumberId: `p${Date.now()}${n}`, wabaId: "w", status: "connected", accessTokenEnc: "x", tokenHint: "x" }).returning())[0];
    const [ch1, ch2, chB] = [await channel(A.id, 1), await channel(A.id, 2), await channel(B.id, 3)];
    const contact = async (tenantId: string, name: string) => (await db.insert(contacts).values({ tenantId, name }).returning())[0];
    const [ana, otro, anaB] = [await contact(A.id, "Ana"), await contact(A.id, "Otro"), await contact(B.id, "Ana")];
    const conv = async (tenantId: string, contactId: string, channelConnectionId: string | null, n: number, chatwootInboxId: number | null = null) =>
      (await db.insert(conversations).values({ tenantId, contactId, channelConnectionId, chatwootInboxId, chatwootConversationId: n, status: n % 2 ? "resolved" : "open" }).returning())[0];
    const p1 = await conv(A.id, ana.id, ch1.id, 1);
    const p2 = await conv(A.id, ana.id, ch1.id, 2);
    await conv(A.id, ana.id, ch2.id, 3); // otro canal
    await conv(A.id, otro.id, ch1.id, 4); // otro contacto
    await conv(B.id, anaB.id, chB.id, 5); // otra empresa
    const noChannel = await conv(A.id, ana.id, null, 6, 70);
    const now = await conv(A.id, ana.id, ch1.id, 7);
    const noChannel2 = await conv(A.id, ana.id, null, 8, 70);
    await conv(A.id, ana.id, null, 9, 71);
    const prev = async (ctx: Ctx, id: string) => (await getConversationDetail(ctx, id)).previous.map((p) => [p.id, p.status]);
    expect(await prev(ctxA, now.id)).toEqual([[p2.id, "open"], [p1.id, "resolved"]]);
    expect(await prev(ctxA, noChannel2.id)).toEqual([[noChannel.id, "open"]]); // canal eliminado: misma bandeja
    // el permiso se verifica en cada conversación, también al pedir páginas de una previa
    await expect(getThreadPage(ctxB, p1.id)).rejects.toThrow(/no encontrada/i);
    await expect(getConversationDetail(ctxB, now.id)).rejects.toThrow(/no encontrada/i);
    await expect(getThreadPage({ tenantId: A.id, actor: { kind: "user", userId: "x", name: "x", role: "sin-rol" as never } }, p1.id)).rejects.toThrow();
  });
});

describe("lista de chats", () => {
  it("\"Cargar más\" muestra todos aunque tengan la misma hora o ninguna", async () => {
    const { A, ctxA } = await twoTenants();
    const [contact] = await db.insert(contacts).values({ tenantId: A.id, name: "Lista" }).returning();
    const at = new Date("2026-01-01T12:00:00Z");
    await db.insert(conversations).values(Array.from({ length: 65 }, (_, i) => ({ tenantId: A.id, contactId: contact.id, chatwootConversationId: 9000 + i, lastMessageAt: i < 60 ? at : null })));
    const pages = [];
    for (const limit of [30, 60, 90]) pages.push(await listConversations(ctxA, { limit }));
    expect(pages.map((p) => [p.items.length, p.hasMore])).toEqual([[30, true], [60, true], [65, false]]);
    expect(pages[2].items.slice(0, 30).map((i) => i.id)).toEqual(pages[0].items.map((i) => i.id));
    expect(new Set(pages[2].items.map((i) => i.id)).size).toBe(65);
  });
});

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// sin las pausas "de tipeo" entre mensajes (no cambian el orden ni el contenido)
vi.mock("@/lib/message-split", async (orig) => ({ ...(await orig<typeof import("@/lib/message-split")>()), typingDelayMs: () => 5 }));

import { db } from "@/server/db";
import { conversations, tasks } from "@/server/db/schema";
import { createAiConnection } from "@/server/services/ai-connections";
import { createBot, publishBot, setBotStatus } from "@/server/services/bots";
import { createProduct, setBotProducts } from "@/server/services/products";
import { confirmCheckoutPayment } from "@/server/services/checkout";
import { setAttentionMode } from "@/server/services/conversations";
import type { Ctx } from "@/server/authz/context";
import { BOTS, CHECKOUT_FLOWS, HANDOFF_KEYWORDS, PRODUCTS, TRANSFER_MESSAGE, WHATSAPP_STYLE } from "../../scripts/lib/todo-trabajo-data";
import { twoTenants } from "../helpers/factory";
import { localConversation, provisionWithChannel, settle, simIncoming, simMessages, startWebhookRelay } from "../helpers/chatwoot";
import { decision, scriptedAi } from "../helpers/scripted-ai";

/** Bot real de Todo Trabajo (datos del script de configuración) con una IA guionada: clientes y pagos ficticios. */
const ai = scriptedAi(3016);
beforeAll(async () => {
  await startWebhookRelay();
  await ai.start();
});
afterAll(() => ai.stop());
beforeEach(() => ai.reset());

const [kit, ats] = CHECKOUT_FLOWS;
const ALIAS = "YESO.PLANO.REMERO";
let seq = 0;

async function chat() {
  const { A, ctxA, ctxB } = await twoTenants();
  const { accountId } = await provisionWithChannel(ctxA);
  const spec = BOTS.find((b) => b.key === "cv")!;
  const conn = await createAiConnection(ctxA, { provider: "openai_compatible", label: "Guionado", apiKey: "sk-tenant-key-CHK", baseUrl: ai.url, defaultModel: "gpt-4o-mini" });
  const bot = await createBot(ctxA, {
    name: spec.name,
    role: spec.role,
    mode: "instructions",
    aiConnectionId: conn.id,
    instructions: `${spec.instructions}\n${WHATSAPP_STYLE}`,
    allowedTools: spec.tools as never,
    handoffKeywords: HANDOFF_KEYWORDS,
    config: { ...spec.config, operation: { ...spec.config.operation, waitForMoreSeconds: 0 } } as never,
  });
  const ids: string[] = [];
  for (const p of PRODUCTS.filter((x) => spec.products.includes(x.key))) ids.push((await createProduct(ctxA, { title: p.title, description: p.description, price: p.price, stock: null, active: true })).id);
  await setBotProducts(ctxA, bot.id, { add: ids, remove: [] });
  await publishBot(ctxA, bot.id);
  await setBotStatus(ctxA, bot.id, "active");
  const phone = `+54911${String(Date.now()).slice(-5)}${String(seq++).padStart(3, "0")}`;
  let cw = 0;
  let seen = 0;
  const fresh = async () => {
    const all = (await simMessages(accountId, cw)).filter((m) => m.message_type === 1).map((m) => m.content);
    const out = all.slice(seen);
    seen = all.length;
    return out;
  };
  const conv = async () => (await localConversation(A.id, cw))!;
  return {
    ctx: ctxA as Ctx,
    other: ctxB as Ctx,
    conv,
    fresh,
    /** Mensaje del cliente + lo que "decide" la IA → mensajes que salen por WhatsApp. */
    async say(content: string, ...answers: Record<string, unknown>[]) {
      ai.push(...answers.map((a) => decision(a)));
      cw = (await simIncoming(accountId, { phone, content })).conversationId;
      await settle();
      return fresh();
    },
    async confirm() {
      const r = await confirmCheckoutPayment(ctxA, (await conv()).id);
      await settle();
      return { r, out: await fresh() };
    },
    tasks: async () => db.select().from(tasks).where(eq(tasks.tenantId, A.id)),
  };
}
const ev = (event: string, flow?: string, extra: Record<string, unknown> = {}) => ({ reply: null, checkout: { event, flow }, ...extra });

describe("Profesionalizar CV", () => {
  for (const accept of [true, false]) {
    it(`flujo completo; el cliente ${accept ? "acepta" : "rechaza"} las 48 h y se deriva`, async () => {
      const c = await chat();
      expect(await c.say("Quiero avanzar con el Kit CV", ev("start", "kit_cv"))).toEqual(["Enviá tu CV más una fotografía tuya para editar a:", "todotrabajoarg@gmail.com", "asunto: Kit CV"]);
      // todavía no envió el correo: sin datos de pago
      expect(await c.say("dale, a la tarde lo mando", { reply: "Dale, avisame cuando lo envíes" })).toEqual(["Dale, avisame cuando lo envíes"]);
      expect(await c.say("listo, ya lo envié", ev("email_sent"))).toEqual(["El precio base es de $17.975 ARS.", "Te adjuntamos el alias para avanzar.", ALIAS, "[Valeria Rousseau]"]);
      // mensaje repetido: no reenvía el alias
      expect((await c.say("listo, ya lo envié", ev("email_sent"))).join("\n")).not.toContain(ALIAS);
      // "ya pagué" no confirma ni deriva, aunque la IA pida una persona; avisa al equipo una sola vez
      const claimed = await c.say("ya pagué", ev("payment_claimed", undefined, { handoff: true, handoff_reason: "verificar pago" }));
      expect(claimed.join("\n")).toMatch(/validar el pago/);
      expect((await c.say("ya pagué", ev("payment_claimed"))).join("\n")).not.toMatch(/48|4\.975/);
      expect(await c.conv()).toMatchObject({ attentionMode: "bot", checkout: { step: "awaiting_payment", claimed: true, paid: [] } });
      expect((await c.tasks()).map((t) => t.title)).toEqual(["Validar pago: Kit CV Profesional ATS ($17.975)"]);

      const { r, out } = await c.confirm();
      expect(r.next).toBe("bot");
      expect(out).toEqual(["¡Listo! Ya confirmamos tu pago.", ...kit.upsell!.messages!]);
      await expect(c.confirm()).rejects.toThrow(/pago pendiente/);

      expect(await c.say(accept ? "sí, sumala" : "no, prefiero esperar", ev(accept ? "upsell_accepted" : "upsell_declined"))).toEqual([TRANSFER_MESSAGE]);
      expect((await c.conv()).attentionMode).toBe("requested");
      const handoff = (await c.tasks()).filter((t) => t.title.startsWith("Atender"));
      expect(handoff).toHaveLength(1);
      expect(handoff[0].description).toMatch(/pago base de \$17\.975 CONFIRMADO/);
      expect(handoff[0].description).toMatch(accept ? /ACEPTADO por el cliente\. Falta gestionar el cobro/ : /NO, prefiere esperar/);
      // derivada: el bot no responde encima ni deriva otra vez
      const calls = ai.calls.length;
      expect(await c.say("hola? siguen ahí?")).toEqual([]);
      expect(ai.calls.length).toBe(calls);
      expect((await c.tasks()).filter((t) => t.title.startsWith("Atender"))).toHaveLength(1);
      expect(JSON.stringify(ai.calls)).not.toMatch(/\balex\b/i);
    });
  }
});

describe("Escáner ATS", () => {
  it("oferta en dos mensajes, pide solo el CV, cobra después del correo y deriva solo con el pago confirmado", async () => {
    const c = await chat();
    const offer = await c.say("Mi CV pasa el filtro ATS?", ev("offer", "escaner_ats"));
    expect(offer).toEqual(ats.offer);
    expect(offer).toHaveLength(2);
    expect((await c.say("mmm no sé, lo pienso", { reply: "Dale, cualquier duda decime" })).join("\n")).not.toMatch(/YESO|gmail/);
    expect(await c.say("sí, me interesa", ev("start", "escaner_ats"))).toEqual(["Enviá tu CV a:", "todotrabajoarg@gmail.com", "asunto: Escaner CV"]);
    expect(await c.say("enviado", ev("email_sent"))).toEqual(["Te recordamos que el análisis cuesta $6.975 ARS.", "Te adjuntamos el alias para avanzar.", ALIAS, "[Valeria Rousseau]"]);
    await c.say("ya transferí", ev("payment_claimed", undefined, { handoff: true }));
    expect((await c.conv()).attentionMode).toBe("bot");
    const { out } = await c.confirm();
    expect(out).toEqual(["¡Listo! Ya confirmamos tu pago.", TRANSFER_MESSAGE]);
    expect(await c.conv()).toMatchObject({ attentionMode: "requested", checkout: { step: "done", paid: ["escaner_ats"] } });
    expect((await c.tasks()).filter((t) => t.title.startsWith("Atender")).map((t) => t.description)).toEqual([expect.stringMatching(/Escáner ATS: pago de \$6\.975 CONFIRMADO/)]);
  });
});

describe("guardas", () => {
  it("la IA se saltea pasos o escribe el alias: el servidor no lo deja salir", async () => {
    const c = await chat();
    expect((await c.say("ya mandé el mail", ev("email_sent", undefined, { reply: "Qué servicio te interesa?" })))).toEqual(["Qué servicio te interesa?"]);
    await c.say("quiero avanzar con el kit", ev("start", "kit_cv"));
    const out = await c.say("a dónde pago?", { reply: `Transferí a ${ALIAS}` });
    expect(out).toHaveLength(1);
    expect(out[0]).not.toContain(ALIAS);
    // adicional ofrecido por la IA antes del pago: el control comercial lo retiene
    const early = await c.say("puede ser antes?", { reply: "Sí, en 48 horas por $4.975" });
    expect(early.join("\n")).not.toContain("4.975");
  });

  it("falla de envío a mitad de los datos de pago: el reintento completa sin repetir", async () => {
    const c = await chat();
    await c.say("quiero avanzar con el kit", ev("start", "kit_cv"));
    const { ChatwootAccountClient } = await import("@/server/chatwoot/client");
    const real = ChatwootAccountClient.prototype.sendMessage;
    let failed = false;
    const spy = vi.spyOn(ChatwootAccountClient.prototype, "sendMessage").mockImplementation(function (this: InstanceType<typeof ChatwootAccountClient>, ...a: Parameters<typeof real>) {
      if (!failed && (a[1] as { content: string }).content === ALIAS) {
        failed = true;
        return Promise.reject(new Error("corte simulado"));
      }
      return real.apply(this, a);
    });
    const first = await c.say("ya lo envié", ev("email_sent"));
    const end = Date.now() + 15000;
    const all = [...first];
    while (Date.now() < end && all.length < 4) {
      await settle(1500);
      all.push(...(await c.fresh()));
    }
    spy.mockRestore();
    expect(failed).toBe(true);
    expect(all).toEqual(kit.payment);
  });

  it("solo una persona de la empresa confirma; con la conversación ya tomada, el bot no escribe", async () => {
    const c = await chat();
    await c.say("quiero avanzar con el kit", ev("start", "kit_cv"));
    await expect(c.confirm()).rejects.toThrow(/pago pendiente/);
    await c.say("ya lo envié", ev("email_sent"));
    const conv = await c.conv();
    await expect(confirmCheckoutPayment(c.other, conv.id)).rejects.toThrow(/no encontrada/);
    await expect(confirmCheckoutPayment({ ...c.ctx, actor: { kind: "bot", botId: conv.checkout!.botId! } }, conv.id)).rejects.toThrow(/Solo una persona/);
    await expect(confirmCheckoutPayment({ ...c.ctx, actor: { kind: "user", userId: "x", name: "x", role: "viewer" } }, conv.id)).rejects.toThrow();
    await setAttentionMode(c.ctx, conv.id, { mode: "human" });
    const { r, out } = await c.confirm();
    expect(r).toEqual({ next: "human", pendingUpsell: "Entrega exprés en 48 horas ($4.975)" });
    expect(out).toEqual([]);
  });

  it("si no se puede escribir por chat (ventana de 24 h cerrada), el pago confirmado deriva a una persona", async () => {
    const c = await chat();
    await c.say("quiero avanzar con el kit", ev("start", "kit_cv"));
    await c.say("ya lo envié", ev("email_sent"));
    await db.update(conversations).set({ lastIncomingAt: new Date(Date.now() - 25 * 3600_000) }).where(eq(conversations.id, (await c.conv()).id));
    const { out } = await c.confirm();
    expect(out).toEqual([]);
    expect((await c.conv()).attentionMode).toBe("requested");
    expect((await c.tasks()).find((t) => t.title.startsWith("Atender"))?.description).toMatch(/No se pudo ofrecer Entrega exprés/);
  });
});

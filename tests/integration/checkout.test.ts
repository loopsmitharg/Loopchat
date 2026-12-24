import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// sin las pausas "de tipeo" entre mensajes (no cambian el orden ni el contenido)
vi.mock("@/lib/message-split", async (orig) => ({ ...(await orig<typeof import("@/lib/message-split")>()), typingDelayMs: () => 5 }));

import { db } from "@/server/db";
import { contacts, conversations, tasks } from "@/server/db/schema";
import { createAiConnection } from "@/server/services/ai-connections";
import { createBot, publishBot, setBotStatus } from "@/server/services/bots";
import { createProduct, setBotProducts } from "@/server/services/products";
import { confirmCheckoutPayment } from "@/server/services/checkout";
import { addContactTags } from "@/server/services/contacts";
import { setAttentionMode, setConversationStatus } from "@/server/services/conversations";
import { CLAIMED_REPLY } from "@/lib/checkout";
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
      const id = (await simIncoming(accountId, { phone, content })).conversationId;
      if (id !== cw) seen = 0;
      cw = id;
      await settle();
      return fresh();
    },
    async sendAttachment() {
      await simIncoming(accountId, { phone, content: "", attachment: true });
      await settle();
      return fresh();
    },
    async confirm() {
      const r = await confirmCheckoutPayment(ctxA, (await conv()).id);
      await settle();
      return { r, out: await fresh() };
    },
    contact: async () => (await db.query.contacts.findFirst({ where: eq(contacts.id, (await conv()).contactId) }))!,
    phone,
    tasks: async () => db.select().from(tasks).where(eq(tasks.tenantId, A.id)),
  };
}
const ev = (event: string, flow?: string, extra: Record<string, unknown> = {}) => ({ reply: null, checkout: { event, flow }, ...extra });

const PAID = "¡Listo! Ya confirmamos tu pago.";
const handoffs = (all: { title: string; description: string | null }[]) => all.filter((t) => t.title.startsWith("Atender")).map((t) => t.description);

describe("Profesionalizar CV", () => {
  for (const claims of [false, true]) {
    it(claims ? "'ya pagué': deriva como pendiente; la persona confirma y el bot no vuelve a escribir" : "pago confirmado por una persona: avisa y deriva de inmediato, sin ofrecer 48 h", async () => {
      const c = await chat();
      expect(await c.say("Quiero avanzar con el Kit CV", ev("start", "kit_cv"))).toEqual(["Enviá tu CV más una fotografía tuya para editar a:", "todotrabajoarg@gmail.com", "asunto: Kit CV"]);
      expect(await c.say("dale, a la tarde lo mando", { reply: "Dale, avisame cuando lo envíes" })).toEqual(["Dale, avisame cuando lo envíes"]);
      expect(await c.say("listo, ya lo envié", ev("email_sent"))).toEqual(["El precio base es de $17.975 ARS.", "Te adjuntamos el alias para avanzar.", ALIAS, "[Valeria Rousseau]"]);
      expect((await c.say("listo, ya lo envié", ev("email_sent"))).join("\n")).not.toContain(ALIAS);
      // pago pendiente: todavía no deriva
      expect((await c.conv()).attentionMode).toBe("bot");

      if (claims) {
        expect(await c.say("ya pagué", ev("payment_claimed"))).toEqual([CLAIMED_REPLY, TRANSFER_MESSAGE]);
        expect(await c.conv()).toMatchObject({ attentionMode: "requested", checkout: { step: "awaiting_payment", claimed: true, paid: [] } });
        const { r, out } = await c.confirm();
        expect(r).toEqual({ next: "human", note: kit.paidHandoffNote });
        expect(out).toEqual([]);
      } else {
        const { r, out } = await c.confirm();
        expect(r.next).toBe("bot");
        expect(out).toEqual([PAID, TRANSFER_MESSAGE]);
      }
      expect(await c.conv()).toMatchObject({ attentionMode: "requested", checkout: { step: "done", claimed: false, paid: ["kit_cv"] } });
      await expect(c.confirm()).rejects.toThrow(/pago pendiente/);
      expect(handoffs(await c.tasks())).toEqual([expect.stringMatching(claims ? /Kit CV.*\$17\.975 PENDIENTE, sin verificar/ : /Kit CV.*\$17\.975 CONFIRMADO.*48 h por \$4\.975/)]);
      // derivada: el bot no responde encima ni deriva otra vez
      const calls = ai.calls.length;
      expect(await c.say("ya pagué, hola?")).toEqual([]);
      expect(ai.calls.length).toBe(calls);
      expect(handoffs(await c.tasks())).toHaveLength(1);
      expect(JSON.stringify(ai.calls)).not.toMatch(/\balex\b/i);
    });
  }

  it("un comprobante (adjunto sin texto) se deriva como pendiente aunque la IA no lo interprete", async () => {
    const c = await chat();
    await c.say("quiero avanzar con el kit", ev("start", "kit_cv"));
    await c.say("ya lo envié", ev("email_sent"));
    ai.push(decision({ reply: "No puedo ver archivos por acá, me lo escribís?" }));
    expect(await c.sendAttachment()).toEqual([CLAIMED_REPLY, TRANSFER_MESSAGE]);
    expect(await c.conv()).toMatchObject({ attentionMode: "requested", checkout: { claimed: true, paid: [] } });
  });
});

describe("Escáner ATS", () => {
  /** Hasta el pago confirmado. */
  async function paidScan() {
    const c = await chat();
    const offer = await c.say("Mi CV pasa el filtro ATS?", ev("offer", "escaner_ats"));
    expect(offer).toEqual(ats.offer);
    expect((await c.say("mmm no sé, lo pienso", { reply: "Dale, cualquier duda decime" })).join("\n")).not.toMatch(/YESO|gmail/);
    expect(await c.say("sí, me interesa", ev("start", "escaner_ats"))).toEqual(["Enviá tu CV a:", "todotrabajoarg@gmail.com", "asunto: Escaner CV"]);
    expect(await c.say("enviado", ev("email_sent"))).toEqual(["Te recordamos que el análisis cuesta $6.975 ARS.", "Te adjuntamos el alias para avanzar.", ALIAS, "[Valeria Rousseau]"]);
    expect((await c.conv()).attentionMode).toBe("bot");
    expect((await c.confirm()).out).toEqual([PAID, TRANSFER_MESSAGE]);
    expect(await c.conv()).toMatchObject({ attentionMode: "requested", checkout: { step: "done", paid: ["escaner_ats"] } });
    expect(handoffs(await c.tasks())).toEqual([expect.stringMatching(/Escáner ATS: pago de \$6\.975 CONFIRMADO.*comunicarle el resultado/)]);
    return c;
  }

  for (const where of ["misma conversación, bot reanudado", "conversación nueva tras resolver"]) {
    it(`pago → Kit (${where}): explica el crédito, no cobra y deriva con el contexto`, async () => {
      const c = await paidScan();
      const first = await c.conv();
      if (where.startsWith("misma")) await setAttentionMode(c.ctx, first.id, { mode: "bot" });
      else await setConversationStatus(c.ctx, first.id, "resolved");
      const n = ai.calls.length;
      // aunque la IA informe un inicio de compra común, el servidor aplica el crédito
      const out = await c.say("quiero profesionalizar el CV", ev("start", "kit_cv"));
      expect(JSON.stringify(ai.calls.slice(n))).toContain("tiene registrado el pago de Escáner ATS");
      expect(out).toEqual([...kit.credit!.messages!, TRANSFER_MESSAGE]);
      expect(out.join()).toMatch(/\$11\.000/);
      expect(out.join()).not.toMatch(/YESO|gmail/);
      const conv = await c.conv();
      if (!where.startsWith("misma")) expect(conv.id).not.toBe(first.id);
      expect(conv).toMatchObject({ attentionMode: "requested", checkout: { credit: { from: "Escáner ATS", to: "Kit CV Profesional ATS", balance: 11000 } } });
      const h = handoffs(await c.tasks());
      expect(h).toHaveLength(2);
      expect(h.some((d) => /Pasa de Escáner ATS a Kit CV.*\$6\.975 CONFIRMADO.*crédito no se haya usado/.test(d ?? ""))).toBe(true);
      expect(await c.say("hola?")).toEqual([]);
    });
  }

  it("dice que ya pagó el Escáner y no hay registro: explica el crédito y deriva como pendiente", async () => {
    const c = await chat();
    expect(await c.say("ya pagué el escáner y ahora quiero el kit", ev("credit_request", "kit_cv"))).toEqual([...kit.credit!.messages!, TRANSFER_MESSAGE]);
    expect(await c.conv()).toMatchObject({ attentionMode: "requested", checkout: { flow: "escaner_ats", step: "awaiting_payment", claimed: true, paid: [] } });
    expect(handoffs(await c.tasks())).toEqual([expect.stringMatching(/\$6\.975 PENDIENTE, sin verificar/)]);
    expect((await c.confirm()).r.note).toMatch(/revisá el crédito/);
  });
});

describe("etiquetas del contacto", () => {
  const K = "Profesionalización de CV";
  const A = "CV Analyzer";

  it("un servicio: consultar no etiqueta; confirmar sí, sin esperar el pago; repetir no duplica ni borra otras", async () => {
    const c = await chat();
    await c.say("cuánto sale el escáner?", ev("offer", "escaner_ats"));
    expect((await c.contact()).tags).toEqual([]);
    await db.update(contacts).set({ tags: ["mayorista"] }).where(eq(contacts.id, (await c.contact()).id));
    await c.say("sí, quiero", ev("start", "escaner_ats"));
    expect((await c.contact()).tags).toEqual(["mayorista", A]);
    await c.say("sí, quiero", ev("start", "escaner_ats"));
    await c.say("listo, enviado", ev("email_sent"));
    await c.say("ya pagué", ev("payment_claimed"));
    expect((await c.contact()).tags).toEqual(["mayorista", A]);
  });

  it("los dos servicios sin pagar: quedan ambas", async () => {
    const c = await chat();
    await c.say("quiero el kit", ev("start", "kit_cv"));
    await c.say("mejor contame el escáner", ev("offer", "escaner_ats"));
    expect((await c.contact()).tags).toEqual([K]);
    await c.say("dale, el escáner", ev("start", "escaner_ats"));
    expect((await c.contact()).tags).toEqual([K, A]);
  });

  it("Kit después de pagar el Escáner: suma la etiqueta y deriva en el mismo mensaje", async () => {
    const c = await chat();
    await c.say("info escáner", ev("offer", "escaner_ats"));
    await c.say("sí", ev("start", "escaner_ats"));
    await c.say("enviado", ev("email_sent"));
    await c.confirm();
    await setAttentionMode(c.ctx, (await c.conv()).id, { mode: "bot" });
    expect(await c.say("quiero el kit", ev("start", "kit_cv"))).toEqual([...kit.credit!.messages!, TRANSFER_MESSAGE]);
    expect((await c.conv()).attentionMode).toBe("requested");
    expect((await c.contact()).tags).toEqual([A, K]);
  });

  it("no cruza empresas, y eventos simultáneos o con otras mayúsculas no duplican", async () => {
    const c = await chat();
    await c.say("hola", { reply: "Hola!" });
    const mine = await c.contact();
    const [other] = await db.insert(contacts).values({ tenantId: c.other.tenantId, name: "Otra empresa", phoneE164: c.phone }).returning();
    expect(await addContactTags(db, c.ctx.tenantId, other.id, [A])).toEqual([]);
    await c.say("quiero el kit", ev("start", "kit_cv"));
    expect((await db.query.contacts.findFirst({ where: eq(contacts.id, other.id) }))!.tags).toEqual([]);
    await Promise.all(Array.from({ length: 8 }, (_, i) => addContactTags(db, c.ctx.tenantId, mine.id, [A, i % 2 ? K : K.toUpperCase()])));
    expect((await c.contact()).tags).toEqual([K, A]);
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
    expect(r.next).toBe("human");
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
    expect((await c.tasks()).find((t) => t.title.startsWith("Atender"))?.description).toMatch(/CONFIRMADO.*No se le pudo avisar por chat/);
  });
});

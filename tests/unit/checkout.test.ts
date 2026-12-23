import { describe, expect, it } from "vitest";
import { applyCheckoutEvent, checkoutPrompt, confirmPayment, mentionsProtected, waitingReply, type CheckoutEvent, type CheckoutState } from "@/lib/checkout";
import { resolveBotConfig } from "@/lib/bot-config";
import { BOTS, CHECKOUT_FLOWS, COMPANY_PROFILE, COMPANY_RULES, WHATSAPP_STYLE } from "../../scripts/lib/todo-trabajo-data";

const flows = resolveBotConfig({ checkout: { flows: CHECKOUT_FLOWS } }).checkout.flows;
const [kit, ats] = flows;
const ALIAS = "YESO.PLANO.REMERO";
let n = 0;
/** Aplica eventos en orden y devuelve los mensajes de cada uno (null = rechazado). */
function run(events: [CheckoutEvent["event"], string?][], from: CheckoutState | null = null) {
  let state = from;
  const out = events.map(([event, flow]) => {
    const r = applyCheckoutEvent(flows, state, { event, flow: flow ?? null }, `k${n++}`);
    state = r.state;
    return r.effect;
  });
  return { state: state!, out };
}

describe("proceso de compra", () => {
  it("la configuración de Todo Trabajo es válida y los flujos no comparten precio, asunto ni pedido", () => {
    expect(flows.map((f) => f.key)).toEqual(["kit_cv", "escaner_ats"]);
    expect(kit.request).toEqual(["Enviá tu CV más una fotografía tuya para editar a:", "todotrabajoarg@gmail.com", "asunto: Kit CV"]);
    expect(ats.request).toEqual(["Enviá tu CV a:", "todotrabajoarg@gmail.com", "asunto: Escaner CV"]);
    const text = (f: typeof kit) => JSON.stringify([f.offer, f.request, f.payment, f.paid, f.upsell]);
    expect(text(kit)).not.toMatch(/6\.975|Escaner/);
    expect(text(ats)).not.toMatch(/17\.975|4\.975|Kit CV|foto|48/);
    expect(ats.upsell).toBeNull();
  });

  it("los datos de pago solo salen después de avisar que se envió el correo, una sola vez", () => {
    const { out, state } = run([["email_sent"], ["payment_claimed"], ["start", "kit_cv"], ["payment_claimed"], ["email_sent"], ["email_sent"], ["start", "kit_cv"]]);
    expect(out.map((e) => e?.messages ?? null)).toEqual([null, null, kit.request, null, kit.payment, null, null]);
    expect(state.step).toBe("awaiting_payment");
    expect(waitingReply(state)).not.toContain(ALIAS);
  });

  it("escáner: un 'sí' sin presentación previa manda primero la presentación", () => {
    const { out } = run([["start", "escaner_ats"], ["start", "escaner_ats"]]);
    expect(out.map((e) => e?.messages)).toEqual([ats.offer, ats.request]);
  });

  it("preguntar por el escáner en medio de la compra del Kit no pierde la compra; elegirlo la reemplaza si no hay pagos", () => {
    const a = run([["start", "kit_cv"], ["offer", "escaner_ats"], ["email_sent"]]);
    expect(a.out.at(-1)?.messages).toEqual(kit.payment);
    const b = run([["start", "kit_cv"], ["offer", "escaner_ats"], ["start", "escaner_ats"], ["email_sent"]]);
    expect(b.out.at(-1)?.messages).toEqual(ats.payment);
  });

  it("'ya pagué' no confirma: avisa al equipo una vez y no deriva; el adicional no se puede aceptar antes", () => {
    const { out, state } = run([["start", "kit_cv"], ["email_sent"], ["payment_claimed"], ["payment_claimed"], ["upsell_accepted"]]);
    expect(out[2]).toMatchObject({ verifyTask: true, handoff: null });
    expect(out.slice(3)).toEqual([null, null]);
    expect(state).toMatchObject({ step: "awaiting_payment", claimed: true, paid: [] });
  });

  it("con el pago confirmado: Kit ofrece 48 h; Escáner deriva", () => {
    const k = confirmPayment(kit, run([["start", "kit_cv"], ["email_sent"]]).state)!;
    expect(k.handoff).toBeNull();
    expect(k.messages.join("\n")).toMatch(/48 horas por \$4\.975/);
    expect(confirmPayment(kit, k.state)).toBeNull(); // dos clics no confirman dos veces
    expect(run([["upsell_accepted"]], k.state).out[0]?.handoff).toMatch(/pago base de \$17\.975 CONFIRMADO.*ACEPTADO.*no está pagado ni activado/);
    expect(run([["upsell_declined"]], k.state).out[0]?.handoff).toMatch(/pago base de \$17\.975 CONFIRMADO.*NO, prefiere esperar/);
    const s = confirmPayment(ats, run([["offer", "escaner_ats"], ["start", "escaner_ats"], ["email_sent"]]).state)!;
    expect(s.handoff).toMatch(/Escáner ATS: pago de \$6\.975 CONFIRMADO/);
    // después del escáner pago, el Kit lo cobra una persona (hay que acreditar lo abonado)
    expect(run([["start", "kit_cv"]], s.state).out[0]).toMatchObject({ messages: [], handoff: expect.stringContaining("acreditar") });
  });

  it("un reintento del mismo paso repite el resultado sin avanzar dos veces", () => {
    const st = run([["start", "kit_cv"]]).state;
    const a = applyCheckoutEvent(flows, st, { event: "email_sent", flow: null }, "same");
    const b = applyCheckoutEvent(flows, a.state, { event: "email_sent", flow: null }, "same");
    expect(b).toEqual(a);
  });

  it("la IA no recibe el alias ni el adicional antes de tiempo, y no puede escribir los datos de pago", () => {
    const cv = BOTS.find((b) => b.key === "cv")!;
    const before = [null, run([["start", "kit_cv"]]).state, run([["start", "kit_cv"], ["email_sent"]]).state].map((s) => checkoutPrompt(flows, s)).join("\n") + cv.instructions + WHATSAPP_STYLE + JSON.stringify(COMPANY_RULES);
    expect(before).not.toMatch(/YESO|Rousseau|4\.975|48 horas/);
    expect(mentionsProtected(flows, "el alias es yeso.plano.remero")).toBe(true);
  });

  it("las instrucciones de cada bot entran en el límite del servidor (8000)", () => {
    for (const b of BOTS) expect(`${b.instructions}\n${WHATSAPP_STYLE}`.length, b.name).toBeLessThanOrEqual(8000);
  });

  it("ningún texto de los bots usa «Alex»", () => {
    expect(JSON.stringify([BOTS, COMPANY_PROFILE, COMPANY_RULES, CHECKOUT_FLOWS]) + WHATSAPP_STYLE).not.toMatch(/\balex\b/i);
  });
});

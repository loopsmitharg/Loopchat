import { describe, expect, it } from "vitest";
import { applyCheckoutEvent, CLAIMED_REPLY, checkoutPrompt, confirmPayment, mentionsProtected, waitingReply, type CheckoutEvent, type CheckoutState, type PriorPayments } from "@/lib/checkout";
import { resolveBotConfig } from "@/lib/bot-config";
import { BOTS, CHECKOUT_FLOWS, COMPANY_PROFILE, COMPANY_RULES, WHATSAPP_STYLE } from "../../scripts/lib/todo-trabajo-data";

const flows = resolveBotConfig({ checkout: { flows: CHECKOUT_FLOWS } }).checkout.flows;
const [kit, ats] = flows;
const ALIAS = "YESO.PLANO.REMERO";
let n = 0;
/** Aplica eventos en orden y devuelve los mensajes de cada uno (null = rechazado). */
function run(events: [CheckoutEvent["event"], string?][], from: CheckoutState | null = null, prior?: PriorPayments) {
  let state = from;
  const out = events.map(([event, flow]) => {
    const r = applyCheckoutEvent(flows, state, { event, flow: flow ?? null }, `k${n++}`, prior);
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
    const text = (f: typeof kit) => JSON.stringify([f.offer, f.request, f.payment, f.paid]);
    expect(text(kit)).not.toMatch(/6\.975|Escaner/);
    expect(text(ats)).not.toMatch(/17\.975|4\.975|Kit CV|foto|48/);
  });

  it("el precio del Kit está en la ficha desde el inicio y el saldo con crédito cierra ($17.975 - $6.975)", () => {
    expect(BOTS.find((b) => b.key === "cv")!.instructions).toContain("*KIT CV PROFESIONAL ATS | $17.975 ARS*");
    expect(kit.amount - ats.amount).toBe(11000);
    expect(kit.credit!.messages.join(" ")).toMatch(/\$6\.975.*\$11\.000.*menor al 69%.*Con 69% o más/);
  });

  it("los datos de pago solo salen después de avisar que se envió el correo, una sola vez", () => {
    const { out, state } = run([["email_sent"], ["start", "kit_cv"], ["start", "kit_cv"], ["email_sent"], ["email_sent"], ["start", "kit_cv"]]);
    expect(out.map((e) => e?.messages ?? null)).toEqual([null, kit.request, null, kit.payment, null, null]);
    expect(waitingReply(state)).not.toContain(ALIAS);
  });

  it("escáner: un 'sí' sin presentación previa manda primero la presentación", () => {
    expect(run([["start", "escaner_ats"], ["start", "escaner_ats"]]).out.map((e) => e?.messages)).toEqual([ats.offer, ats.request]);
  });

  it("preguntar por el escáner en medio de la compra del Kit no la pierde; elegirlo la reemplaza si no hay pagos", () => {
    expect(run([["start", "kit_cv"], ["offer", "escaner_ats"], ["email_sent"]]).out.at(-1)?.messages).toEqual(kit.payment);
    expect(run([["start", "kit_cv"], ["offer", "escaner_ats"], ["start", "escaner_ats"], ["email_sent"]]).out.at(-1)?.messages).toEqual(ats.payment);
  });

  it("'ya pagué' deriva como pendiente, sin confirmar, en cualquier paso", () => {
    const a = run([["start", "kit_cv"], ["email_sent"], ["payment_claimed"]]);
    expect(a.out[2]).toMatchObject({ messages: [CLAIMED_REPLY], handoff: expect.stringMatching(/Kit CV.*\$17\.975 PENDIENTE, sin verificar.*48 h/) });
    expect(a.state).toMatchObject({ step: "awaiting_payment", claimed: true, paid: [] });
    // antes de avisar el correo: no salen los datos de pago y la persona sabe que falta el correo
    const b = run([["start", "kit_cv"], ["payment_claimed"]]).out[1]!;
    expect(b.messages).toEqual([CLAIMED_REPLY]);
    expect(b.handoff).toMatch(/No confirmó por chat el envío del correo/);
    // sin compra en curso
    expect(run([["payment_claimed", "escaner_ats"]]).out[0]?.handoff).toMatch(/Escáner ATS: pago de \$6\.975 PENDIENTE/);
    expect(run([["payment_claimed"]]).out[0]?.handoff).toMatch(/PENDIENTE.*preguntar solo de qué servicio/);
    expect(CLAIMED_REPLY).not.toMatch(/confirmad|acreditad|recibimos/i);
  });

  it("pago confirmado: ambos flujos derivan de inmediato, sin preguntas ni adicional", () => {
    const k = confirmPayment(kit, run([["start", "kit_cv"], ["email_sent"]]).state)!;
    const s = confirmPayment(ats, run([["offer", "escaner_ats"], ["start", "escaner_ats"], ["email_sent"]]).state)!;
    for (const r of [k, s]) {
      expect(r.messages.join()).not.toMatch(/\?|4\.975|48/);
      expect(r.state.step).toBe("done");
    }
    expect(k.handoff).toMatch(/Kit CV.*\$17\.975 CONFIRMADO.*48 h por \$4\.975/);
    expect(s.handoff).toMatch(/Escáner ATS.*\$6\.975 CONFIRMADO.*comunicarle el resultado/);
    expect(confirmPayment(kit, k.state)).toBeNull(); // dos clics no confirman dos veces
  });

  describe("de Escáner a Kit", () => {
    const paidAts = confirmPayment(ats, run([["offer", "escaner_ats"], ["start", "escaner_ats"], ["email_sent"]]).state)!.state;
    const cases: [string, CheckoutState | null, PriorPayments | undefined, RegExp][] = [
      ["pago confirmado en esta conversación", paidAts, undefined, /CONFIRMADO/],
      ["pago confirmado en otra conversación", null, { paid: ["escaner_ats"], claimed: [] }, /CONFIRMADO/],
      ["pago avisado sin verificar", run([["payment_claimed", "escaner_ats"]]).state, undefined, /PENDIENTE, sin verificar/],
      ["pago avisado en otra conversación", null, { paid: [], claimed: ["escaner_ats"] }, /PENDIENTE, sin verificar/],
    ];
    for (const [name, from, prior, status] of cases) {
      for (const event of ["start", "credit_request"] as const) {
        it(`${name} (${event}): explica el crédito y deriva sin cobrar`, () => {
          const { out, state } = run([[event, "kit_cv"]], from, prior);
          expect(out[0]!.messages).toEqual(kit.credit!.messages);
          expect(out[0]!.handoff).toMatch(/Pasa de Escáner ATS a Kit CV/);
          expect(out[0]!.handoff).toMatch(status);
          expect(out[0]!.handoff!.length).toBeLessThanOrEqual(300); // el motivo no se corta en la actividad
          expect(state.credit).toEqual({ from: "Escáner ATS", to: "Kit CV Profesional ATS", balance: 11000 });
        });
      }
    }

    it("sin registro previo, lo que dice el cliente queda pendiente y una persona puede confirmarlo", () => {
      const { out, state } = run([["start", "kit_cv"], ["email_sent"], ["credit_request", "kit_cv"]]);
      expect(out[2]!.handoff).toMatch(/PENDIENTE, sin verificar/);
      expect(confirmPayment(ats, state)).toMatchObject({ state: { paid: ["escaner_ats"] }, handoff: expect.stringContaining("revisar el crédito") });
    });

    it("con el Kit ya pagado no vuelve a ofrecer el crédito", () => {
      const r = run([["credit_request", "kit_cv"]], null, { paid: ["escaner_ats", "kit_cv"], claimed: [] }).out[0]!;
      expect(r.messages).toEqual([]);
      expect(r.handoff).toMatch(/si el crédito ya se usó/);
    });

    it("un Escáner sin pagar no da crédito: el Kit sigue su flujo normal", () => {
      expect(run([["offer", "escaner_ats"], ["start", "escaner_ats"], ["email_sent"], ["start", "kit_cv"]]).out[3]?.messages).toEqual(kit.request);
    });
  });

  it("un reintento del mismo paso repite el resultado sin avanzar dos veces", () => {
    for (const event of ["email_sent", "payment_claimed", "credit_request"] as const) {
      const st = run([["start", "kit_cv"]]).state;
      const a = applyCheckoutEvent(flows, st, { event, flow: null }, "same");
      expect(applyCheckoutEvent(flows, a.state, { event, flow: null }, "same")).toEqual(a);
    }
  });

  it("etiquetas: solo al confirmar que quiere el servicio, no al consultar", () => {
    const tags = (e: Parameters<typeof run>[0], from: CheckoutState | null = null, prior?: PriorPayments) => run(e, from, prior).out.map((x) => x?.tags ?? null);
    const [K, A] = ["Profesionalización de CV", "CV Analyzer"];
    // presentar el escáner (consulta) no etiqueta; el "sí" sí; el envío del correo no repite
    expect(tags([["offer", "escaner_ats"], ["start", "escaner_ats"], ["start", "escaner_ats"], ["email_sent"]])).toEqual([[], [A], null, []]);
    expect(tags([["start", "kit_cv"], ["offer", "escaner_ats"], ["start", "escaner_ats"]])).toEqual([[K], [], [A]]);
    expect(tags([["start", "kit_cv"]], null, { paid: ["escaner_ats"], claimed: [] })).toEqual([[A, K]]);
    expect(tags([["payment_claimed"]])).toEqual([[]]);
    expect(checkoutPrompt(flows, null)).toContain("Preguntar el precio o pedir información NO cuenta");
  });

  it("la IA no recibe el alias ni las 48 h, y no puede escribir los datos de pago", () => {
    const cv = BOTS.find((b) => b.key === "cv")!;
    const all = [null, run([["start", "kit_cv"]]).state, run([["start", "kit_cv"], ["email_sent"]]).state].map((s) => checkoutPrompt(flows, s)).join("\n") + cv.instructions + WHATSAPP_STYLE + JSON.stringify(COMPANY_RULES);
    expect(all).not.toMatch(/YESO|Rousseau|4\.975|48 h/);
    expect(mentionsProtected(flows, "el alias es yeso.plano.remero")).toBe(true);
    expect(checkoutPrompt(flows, null)).not.toContain("IMPORTANTE");
    expect(checkoutPrompt(flows, null, { paid: ["escaner_ats"], claimed: [] })).toContain('informá "credit_request" enseguida');
  });

  it("las instrucciones de cada bot entran en el límite del servidor (8000)", () => {
    for (const b of BOTS) expect(`${b.instructions}\n${WHATSAPP_STYLE}`.length, b.name).toBeLessThanOrEqual(8000);
  });

  it("ningún texto de los bots usa «Alex»", () => {
    expect(JSON.stringify([BOTS, COMPANY_PROFILE, COMPANY_RULES, CHECKOUT_FLOWS]) + WHATSAPP_STYLE).not.toMatch(/\balex\b/i);
  });
});

import type { BotConfig } from "./bot-config";

/**
 * Proceso de compra por chat (config.checkout del bot). La IA solo CLASIFICA qué hizo el cliente (evento);
 * los textos con datos de pago, el orden y los pasos los decide este módulo, sin IA:
 *   oferta → pedido del correo → (el cliente avisa que lo envió) → datos de pago → una PERSONA confirma
 *   el pago → adicional opcional → derivación.
 * Que el cliente diga "ya pagué" nunca confirma un pago.
 */
export type CheckoutFlow = BotConfig["checkout"]["flows"][number];

export const CHECKOUT_EVENTS = ["offer", "start", "email_sent", "payment_claimed", "upsell_accepted", "upsell_declined"] as const;
export type CheckoutEvent = { event: (typeof CHECKOUT_EVENTS)[number]; flow: string | null };
export type CheckoutStep = "awaiting_email" | "awaiting_payment" | "awaiting_upsell" | "done";

/** Estado guardado en la conversación (conversations.checkout). */
export type CheckoutState = {
  flow: string | null;
  step: CheckoutStep | null;
  /** Etiqueta e importe del servicio en curso (los ve el operador). */
  label: string;
  amount: number;
  /** Flujos cuya presentación ya se envió. */
  offered: string[];
  /** Flujos con pago confirmado por una persona. */
  paid: string[];
  /** El cliente dijo que pagó (pendiente de validar por una persona). */
  claimed: boolean;
  /** Bot y versión que llevan el proceso (para continuar cuando una persona confirma el pago). */
  botId: string | null;
  versionId: string | null;
  /** Último evento aplicado y su paso: un reintento repite el mismo resultado sin avanzar dos veces. */
  last: { key: string; event: CheckoutEvent["event"]; flow: string } | null;
};

export type CheckoutEffect = { messages: string[]; handoff: string | null; verifyTask: boolean };

export const emptyCheckout = (): CheckoutState => ({ flow: null, step: null, label: "", amount: 0, offered: [], paid: [], claimed: false, botId: null, versionId: null, last: null });

export const ars = (n: number) => `$${n.toLocaleString("es-AR")}`;

export const CLAIMED_REPLY = "¡Gracias por avisar! El equipo va a validar el pago y te respondemos por acá.";
const WAITING_EMAIL = "El correo y el asunto están en los mensajes de arriba. Cuando lo hayas enviado, avisame por acá y seguimos.";
const WAITING_PAYMENT = "Los datos para el pago están unos mensajes más arriba. Cuando el equipo lo valide, seguimos por acá.";

/** Respuesta fija cuando el evento no corresponde al paso (p. ej. mensaje repetido): nunca reenvía el alias. */
export function waitingReply(state: CheckoutState | null): string | null {
  if (state?.step === "awaiting_email") return WAITING_EMAIL;
  if (state?.step === "awaiting_payment") return state.claimed ? CLAIMED_REPLY : WAITING_PAYMENT;
  return null;
}

function upsellSummary(flow: CheckoutFlow, accepted: boolean) {
  const u = flow.upsell!;
  return `${flow.label}: pago base de ${ars(flow.amount)} CONFIRMADO. ${u.label} (${ars(u.amount)}): ${accepted ? "ACEPTADO por el cliente. Falta gestionar el cobro del adicional; no está pagado ni activado" : "NO, prefiere esperar el plazo habitual"}.`;
}

const effect = (messages: string[] = [], extra: Partial<CheckoutEffect> = {}): CheckoutEffect => ({ messages, handoff: null, verifyTask: false, ...extra });

/** Resultado de un evento ya aplicado (depende solo del evento: sirve también para los reintentos). */
function effectOf(flow: CheckoutFlow, event: CheckoutEvent["event"]): CheckoutEffect {
  switch (event) {
    case "offer":
      return effect(flow.offer);
    case "start":
      return effect(flow.request);
    case "email_sent":
      return effect(flow.payment);
    case "payment_claimed":
      return effect([CLAIMED_REPLY], { verifyTask: true });
    case "upsell_accepted":
    case "upsell_declined":
      return effect([], { handoff: upsellSummary(flow, event === "upsell_accepted") });
  }
}

/**
 * Aplica el evento sobre el estado. `effect: null` = no corresponde al paso actual (no cambia nada).
 * `key` identifica el paso de la ejecución (idempotencia ante reintentos).
 */
export function applyCheckoutEvent(flows: CheckoutFlow[], current: CheckoutState | null, ev: CheckoutEvent, key: string | null): { state: CheckoutState; effect: CheckoutEffect | null } {
  const st = current ?? emptyCheckout();
  const byKey = (k: string | null) => flows.find((f) => f.key === k);
  if (key && st.last?.key === key) {
    const f = byKey(st.last.flow);
    return { state: st, effect: f ? effectOf(f, st.last.event) : null };
  }
  const none = { state: st, effect: null };
  const apply = (flow: CheckoutFlow, event: CheckoutEvent["event"], patch: Partial<CheckoutState>) => ({ state: { ...st, ...patch, last: key ? { key, event, flow: flow.key } : null }, effect: effectOf(flow, event) });

  if (ev.event === "offer" || ev.event === "start") {
    const flow = byKey(ev.flow);
    if (!flow) return none;
    const active = st.step === "awaiting_email" || st.step === "awaiting_payment" || st.step === "awaiting_upsell";
    if (active && st.flow === flow.key) return none;
    // el pedido del correo solo sale después de presentar el servicio (si tiene presentación)
    if (ev.event === "offer" || (flow.offer.length && !st.offered.includes(flow.key))) {
      if (!flow.offer.length) return none;
      return apply(flow, "offer", { offered: [...new Set([...st.offered, flow.key])] });
    }
    // ya hay un pago hecho o por validar: lo que falta cobrar (p. ej. el descuento) lo resuelve una persona
    if (st.paid.length || st.claimed) {
      const paid = st.paid.map((k) => byKey(k)?.label ?? k).join(", ");
      return { state: st, effect: effect([], { handoff: `Quiere avanzar con ${flow.label}. ${paid ? `Ya tiene un pago CONFIRMADO de ${paid}` : `Dice haber pagado ${st.label} (SIN VALIDAR)`}: revisar qué corresponde acreditar antes de cobrar.` }) };
    }
    return apply(flow, "start", { flow: flow.key, step: "awaiting_email", label: flow.label, amount: flow.amount, claimed: false });
  }

  const flow = byKey(st.flow);
  if (!flow) return none;
  if (ev.event === "email_sent" && st.step === "awaiting_email") return apply(flow, "email_sent", { step: "awaiting_payment" });
  if (ev.event === "payment_claimed" && st.step === "awaiting_payment" && !st.claimed) return apply(flow, "payment_claimed", { claimed: true });
  if ((ev.event === "upsell_accepted" || ev.event === "upsell_declined") && st.step === "awaiting_upsell" && flow.upsell) return apply(flow, ev.event, { step: "done" });
  return none;
}

/** Una persona confirmó el pago base. Devuelve null si no había un pago pendiente. */
export function confirmPayment(flow: CheckoutFlow, st: CheckoutState): { state: CheckoutState; messages: string[]; handoff: string | null } | null {
  if (st.step !== "awaiting_payment" || st.flow !== flow.key) return null;
  return {
    state: { ...st, step: flow.upsell ? "awaiting_upsell" : "done", claimed: false, paid: [...new Set([...st.paid, flow.key])], last: null },
    messages: [...flow.paid, ...(flow.upsell?.messages ?? [])],
    handoff: flow.upsell ? null : `${flow.label}: pago de ${ars(flow.amount)} CONFIRMADO. ${flow.paidHandoffNote}`.trim(),
  };
}

/** La IA no puede escribir por su cuenta los datos de pago (los manda el servidor, una sola vez). */
export function mentionsProtected(flows: CheckoutFlow[], text: string) {
  const t = text.toLowerCase();
  return flows.some((f) => f.protectedTerms.some((p) => t.includes(p.toLowerCase())));
}

/** Bloque del prompt: qué eventos informar según el paso. No incluye el alias ni el adicional antes de tiempo. */
export function checkoutPrompt(flows: CheckoutFlow[], st: CheckoutState | null): string {
  const lines = [
    "PROCESO DE COMPRA (lo controla el sistema). Tu tarea es informar en \"checkout\" qué hizo el cliente en su último mensaje; el sistema envía los textos fijos (presentación, correo, precio y datos de pago). Cuando informes un evento, poné \"reply\": null y \"handoff\": false.",
    "Nunca escribas vos el alias, el titular ni la casilla de correo, y nunca digas que un pago está confirmado.",
    "Eventos:",
  ];
  for (const f of flows) {
    if (f.offer.length) lines.push(`- {"event":"offer","flow":"${f.key}"}: ${f.offerWhen}`);
    lines.push(`- {"event":"start","flow":"${f.key}"}: ${f.startWhen}`);
  }
  const flow = flows.find((f) => f.key === st?.flow);
  if (st?.step === "awaiting_email") {
    lines.push('- {"event":"email_sent"}: el cliente dice que YA envió el correo ("listo", "enviado", "ya lo mandé"). "Ahora lo mando" o "más tarde" NO cuentan.');
    lines.push(`PASO ACTUAL: ${flow?.label}: se le pidió que envíe el correo y falta que avise que lo envió. Todavía no hables de pagar. Si manda el archivo por acá, pedile que lo envíe por correo.`);
  } else if (st?.step === "awaiting_payment") {
    lines.push('- {"event":"payment_claimed"}: el cliente dice que ya pagó o transfirió, o manda un comprobante o un adjunto.');
    lines.push(`PASO ACTUAL: ${flow?.label}: ya recibió los datos de pago${st.claimed ? " y avisó que pagó; una persona del equipo tiene que validarlo" : ""}. Si pregunta por esos datos, decile que están unos mensajes más arriba.`);
  } else if (st?.step === "awaiting_upsell" && flow?.upsell) {
    lines.push(`- {"event":"upsell_accepted"}: acepta el adicional "${flow.upsell.label}".`, `- {"event":"upsell_declined"}: no lo quiere o prefiere esperar.`);
    lines.push(`PASO ACTUAL: el pago base de ${flow.label} está confirmado y se le ofreció "${flow.upsell.label}" por ${ars(flow.upsell.amount)} adicionales. No digas que ya está activado ni cobrado.`);
  }
  return lines.join("\n");
}

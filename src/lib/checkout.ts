import type { BotConfig } from "./bot-config";

/**
 * Proceso de compra por chat (config.checkout del bot). La IA solo CLASIFICA qué hizo el cliente (evento);
 * los textos con datos de pago, el orden y los pasos los decide este módulo, sin IA:
 *   oferta → pedido del correo → (el cliente avisa que lo envió) → datos de pago → derivación a una persona.
 * Se deriva cuando el cliente dice que pagó (queda PENDIENTE de verificar) o cuando una persona confirma el pago.
 * Que el cliente diga "ya pagué" nunca confirma un pago.
 */
export type CheckoutFlow = BotConfig["checkout"]["flows"][number];

export const CHECKOUT_EVENTS = ["offer", "start", "email_sent", "payment_claimed", "credit_request"] as const;
export type CheckoutEvent = { event: (typeof CHECKOUT_EVENTS)[number]; flow: string | null };
export type CheckoutStep = "awaiting_email" | "awaiting_payment" | "done";
/** `tags`: etiquetas a sumar al contacto porque confirmó que quiere el servicio (nunca se quitan). */
export type CheckoutEffect = { messages: string[]; handoff: string | null; tags: string[] };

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
  /** Pasa de un servicio ya abonado a otro que lo descuenta: lo resuelve una persona. */
  credit: { from: string; to: string; balance: number } | null;
  /** Bot y versión que llevan el proceso (para continuar cuando una persona confirma el pago). */
  botId: string | null;
  versionId: string | null;
  /** Último paso aplicado y su resultado: un reintento lo repite sin avanzar dos veces. */
  last: { key: string; effect: CheckoutEffect } | null;
};

/** Pagos del mismo contacto en otras conversaciones: confirmados y avisados sin verificar (claves de flujo). */
export type PriorPayments = { paid: string[]; claimed: string[] };
const NO_PRIOR: PriorPayments = { paid: [], claimed: [] };

export const emptyCheckout = (): CheckoutState => ({ flow: null, step: null, label: "", amount: 0, offered: [], paid: [], claimed: false, credit: null, botId: null, versionId: null, last: null });

export const ars = (n: number) => `$${n.toLocaleString("es-AR")}`;

/** El mensaje de transferencia del bot sale a continuación. */
export const CLAIMED_REPLY = "¡Gracias por avisar! El pago queda pendiente de verificación.";
const WAITING_EMAIL = "El correo y el asunto están en los mensajes de arriba. Cuando lo hayas enviado, avisame por acá y seguimos.";
const WAITING_PAYMENT = "Los datos para el pago están unos mensajes más arriba. Cuando lo hayas hecho, avisame por acá.";

/** Respuesta fija cuando el evento no corresponde al paso (p. ej. mensaje repetido): nunca reenvía el alias. */
export function waitingReply(state: CheckoutState | null): string | null {
  if (state?.step === "awaiting_email") return WAITING_EMAIL;
  if (state?.step === "awaiting_payment") return state.claimed ? CLAIMED_REPLY : WAITING_PAYMENT;
  return null;
}

/** El motivo se muestra dentro de otra oración: sin punto final. */
const reason = (t: string) => t.trim().replace(/\.$/, "");
const paidStatus = (flow: CheckoutFlow, confirmed: boolean) => `${flow.label}: pago de ${ars(flow.amount)} ${confirmed ? "CONFIRMADO" : "PENDIENTE, sin verificar (el cliente avisó que pagó)"}.`;
const isPaid = (st: CheckoutState, prior: PriorPayments, key: string) => st.paid.includes(key) || prior.paid.includes(key);
const isClaimed = (st: CheckoutState, prior: PriorPayments, key: string) => (st.claimed && st.flow === key) || prior.claimed.includes(key);

/**
 * Aplica el evento sobre el estado. `effect: null` = no corresponde al paso actual (no cambia nada).
 * `key` identifica el paso de la ejecución (idempotencia ante reintentos).
 */
export function applyCheckoutEvent(flows: CheckoutFlow[], current: CheckoutState | null, ev: CheckoutEvent, key: string | null, prior: PriorPayments = NO_PRIOR): { state: CheckoutState; effect: CheckoutEffect | null } {
  const st: CheckoutState = { ...emptyCheckout(), ...current };
  const byKey = (k: string | null) => flows.find((f) => f.key === k);
  if (key && st.last?.key === key) return { state: st, effect: st.last.effect };
  const none = { state: st, effect: null };
  const apply = (patch: Partial<CheckoutState>, messages: string[], handoff: string | null = null, services: CheckoutFlow[] = []) => {
    const effect = { messages, handoff: handoff && reason(handoff), tags: [...new Set(services.map((f) => f.tag).filter(Boolean))] };
    return { state: { ...st, ...patch, last: key ? { key, effect } : null }, effect };
  };
  const inFlow = (f: CheckoutFlow) => ({ flow: f.key, label: f.label, amount: f.amount });

  /** El cliente ya abonó (o dice que abonó) el servicio que se descuenta: explica el crédito y deriva, sin cobrar. */
  const credit = (to: CheckoutFlow, from: CheckoutFlow) => {
    const confirmed = isPaid(st, prior, from.key);
    const balance = Math.max(0, to.amount - from.amount);
    const otherClaim = st.claimed && st.flow !== from.key ? ` Además avisó el pago de ${st.label}, sin verificar.` : "";
    // con un pago sin verificar queda pendiente, para que una persona lo pueda confirmar desde la ficha
    const patch: Partial<CheckoutState> = otherClaim ? {} : confirmed ? { ...inFlow(from), step: "done", claimed: false, paid: [...new Set([...st.paid, from.key])] } : { ...inFlow(from), step: "awaiting_payment", claimed: true };
    return apply({ ...patch, credit: { from: from.label, to: to.label, balance } }, to.credit!.messages, `Pasa de ${from.label} a ${to.label}. ${paidStatus(from, confirmed)} ${to.credit!.note}${otherClaim}`.trim(), [from, to]);
  };

  if (ev.event === "credit_request") {
    const to = byKey(ev.flow) ?? flows.find((f) => f.credit);
    const from = byKey(to?.credit?.from ?? null);
    if (!to || !from) return none;
    if (isPaid(st, prior, to.key)) return apply({}, [], `Pide usar el crédito de ${from.label}, pero ya tiene un pago CONFIRMADO de ${to.label}: revisar si el crédito ya se usó.`, [from, to]);
    return credit(to, from);
  }

  if (ev.event === "offer" || ev.event === "start") {
    const flow = byKey(ev.flow);
    if (!flow) return none;
    const source = byKey(flow.credit?.from ?? null);
    const known = (k: string) => isPaid(st, prior, k) || isClaimed(st, prior, k);
    if (ev.event === "start" && source && known(source.key) && !known(flow.key)) return credit(flow, source);
    if ((st.step === "awaiting_email" || st.step === "awaiting_payment") && st.flow === flow.key) return none;
    // el pedido del correo solo sale después de presentar el servicio (si tiene presentación)
    if (ev.event === "offer" || (flow.offer.length && !st.offered.includes(flow.key))) {
      if (!flow.offer.length) return none;
      return apply({ offered: [...new Set([...st.offered, flow.key])] }, flow.offer);
    }
    // ya hay un pago hecho o por verificar: qué corresponde cobrar lo resuelve una persona
    const others = flows.filter((f) => known(f.key));
    if (others.length) return apply({}, [], `Quiere avanzar con ${flow.label}. ${others.map((f) => paidStatus(f, isPaid(st, prior, f.key))).join(" ")} Revisar qué corresponde antes de cobrar.`, [flow]);
    return apply({ ...inFlow(flow), step: "awaiting_email", claimed: false, credit: null }, flow.request, null, [flow]);
  }

  if (ev.event === "payment_claimed") {
    // el servicio en curso manda; si no hay ninguno, el que nombró el cliente
    const flow = (st.step && st.step !== "done" ? byKey(st.flow) : null) ?? byKey(ev.flow);
    if (!flow) return apply({}, [CLAIMED_REPLY], "Avisó un pago de un servicio de CV PENDIENTE, sin verificar. No hay una compra en curso: preguntar solo de qué servicio es.");
    if (isPaid(st, prior, flow.key)) return apply({}, [], `Avisó un pago. ${paidStatus(flow, true)} Revisar si es un pago nuevo.`, [flow]);
    const noEmail = st.step === "awaiting_payment" && st.flow === flow.key ? "" : " No confirmó por chat el envío del correo.";
    return apply({ ...inFlow(flow), step: "awaiting_payment", claimed: true, ...(st.flow === flow.key ? {} : { credit: null }) }, [CLAIMED_REPLY], `${paidStatus(flow, false)}${noEmail} ${flow.paidHandoffNote}`.trim(), [flow]);
  }

  const flow = byKey(st.flow);
  if (flow && ev.event === "email_sent" && st.step === "awaiting_email") return apply({ step: "awaiting_payment" }, flow.payment);
  return none;
}

/** Una persona confirmó el pago. Devuelve null si no había un pago pendiente. */
export function confirmPayment(flow: CheckoutFlow, st: CheckoutState): { state: CheckoutState; messages: string[]; handoff: string } | null {
  if (st.step !== "awaiting_payment" || st.flow !== flow.key) return null;
  return {
    state: { ...st, step: "done", claimed: false, paid: [...new Set([...st.paid, flow.key])], last: null },
    messages: flow.paid,
    handoff: reason(`${paidStatus(flow, true)} ${st.credit ? `Pasa a ${st.credit.to}: revisar el crédito` : flow.paidHandoffNote}`),
  };
}

/** La IA no puede escribir por su cuenta los datos de pago (los manda el servidor, una sola vez). */
export function mentionsProtected(flows: CheckoutFlow[], text: string) {
  const t = text.toLowerCase();
  return flows.some((f) => f.protectedTerms.some((p) => t.includes(p.toLowerCase())));
}

/** Bloque del prompt: qué eventos informar según el paso. No incluye el alias. */
export function checkoutPrompt(flows: CheckoutFlow[], st: CheckoutState | null, prior: PriorPayments = NO_PRIOR): string {
  const lines = [
    "PROCESO DE COMPRA (lo controla el sistema). Tu tarea es informar en \"checkout\" qué hizo el cliente en su último mensaje; el sistema envía los textos fijos (presentación, correo, precio y datos de pago) y deriva cuando corresponde. Cuando informes un evento, poné \"reply\": null y \"handoff\": false.",
    "Nunca escribas vos el alias, el titular ni la casilla de correo, y nunca digas que un pago está confirmado o acreditado.",
    "Eventos:",
  ];
  const state: CheckoutState = { ...emptyCheckout(), ...st };
  for (const f of flows) {
    const from = flows.find((x) => x.key === f.credit?.from);
    if (f.offer.length) lines.push(`- {"event":"offer","flow":"${f.key}"}: ${f.offerWhen}`);
    lines.push(`- {"event":"start","flow":"${f.key}"}: ${f.startWhen} Preguntar el precio o pedir información NO cuenta.`);
    if (from) {
      lines.push(`- {"event":"credit_request","flow":"${f.key}"}: dice que ya pagó o ya hizo el ${from.label} y ahora quiere ${f.label}. Tiene prioridad sobre los demás eventos.`);
      if (isPaid(state, prior, from.key) || isClaimed(state, prior, from.key)) lines.push(`  IMPORTANTE: este cliente ya avisó o tiene registrado el pago de ${from.label}. Si quiere ${f.label}, informá "credit_request" enseguida: sin preguntas, sin ficha y sin pedirle otro pago.`);
    }
  }
  lines.push(`- {"event":"payment_claimed","flow": ${flows.map((f) => `"${f.key}"`).join(" | ")} | null}: dice que ya pagó o transfirió un servicio de CV, o manda un comprobante (flow = el servicio, si se sabe).`);
  const flow = flows.find((f) => f.key === st?.flow);
  if (st?.step === "awaiting_email") {
    lines.push('- {"event":"email_sent"}: el cliente dice que YA envió el correo ("listo", "enviado", "ya lo mandé"). "Ahora lo mando" o "más tarde" NO cuentan.');
    lines.push(`PASO ACTUAL: ${flow?.label}: se le pidió que envíe el correo y falta que avise que lo envió. Todavía no le pidas que pague. Si manda el archivo por acá, pedile que lo envíe por correo.`);
  } else if (st?.step === "awaiting_payment") {
    lines.push(`PASO ACTUAL: ${flow?.label}: ya recibió los datos de pago. Un "listo" o un adjunto ahora cuentan como "payment_claimed". Si pregunta por esos datos, decile que están unos mensajes más arriba.`);
  }
  return lines.join("\n");
}

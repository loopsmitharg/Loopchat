/**
 * Envío en varios mensajes ("como una persona"): la IA separa cada mensaje con una línea que solo
 * contiene "---". Los renglones en blanco quedan DENTRO del mensaje (punto y aparte). Lo que pase
 * del máximo se une al último para no inundar el chat.
 */
export const MAX_SPLIT_MESSAGES = 6;

export function splitIntoMessages(text: string, max = MAX_SPLIT_MESSAGES): string[] {
  const parts = text
    .replace(/\r/g, "")
    .split(/^[ \t]*-{3,}[ \t]*$/m)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length <= max) return parts;
  return [...parts.slice(0, max - 1), parts.slice(max - 1).join("\n\n")];
}

/** Pausa antes de mandar un mensaje, según su largo (como si se estuviera escribiendo): 1,2 s a 4 s. */
export function typingDelayMs(text: string): number {
  return Math.min(4000, 1200 + text.length * 20);
}

/** Mensajes a enviar: se separan si el bot tiene la opción activada o usa textos fijos de un proceso de compra. */
export function outgoingParts(text: string, config: { personality: { splitMessages: boolean }; checkout: { flows: unknown[] } }): string[] {
  return config.personality.splitMessages || config.checkout.flows.length ? splitIntoMessages(text) : [text];
}

/** Texto que recibe el bot cuando el cliente manda un adjunto sin escribir nada. */
export const ATTACHMENT_ONLY = "(el cliente envió un adjunto)";

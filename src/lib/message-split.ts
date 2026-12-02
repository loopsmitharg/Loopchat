/**
 * Envío en varios mensajes ("como una persona"): cada bloque separado por una línea en blanco es un
 * mensaje de WhatsApp aparte. Lo que pase del máximo se une al último para no inundar el chat.
 */
export const MAX_SPLIT_MESSAGES = 6;

export function splitIntoMessages(text: string, max = MAX_SPLIT_MESSAGES): string[] {
  const parts = text
    .replace(/\r/g, "")
    .split(/\n[ \t]*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length <= max) return parts;
  return [...parts.slice(0, max - 1), parts.slice(max - 1).join("\n\n")];
}

/** Pausa antes de mandar un mensaje, según su largo (como si se estuviera escribiendo): 1,2 s a 4 s. */
export function typingDelayMs(text: string): number {
  return Math.min(4000, 1200 + text.length * 20);
}

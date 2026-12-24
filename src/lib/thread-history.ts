/** Historial cargado en pantalla de la conversación abierta: páginas anteriores + la última página, que se refresca sola. */
type Msg = { key: string; localId: string | null; chatwootId: number | null; createdAt: string };
type Page<M> = { thread: M[]; olderCursor: string | null; remoteError: string | null };
export type LoadedThread<M> = { messages: M[]; olderCursor: string | null };

const byTime = (a: Msg, b: Msg) => a.createdAt.localeCompare(b.createdAt) || (a.chatwootId ?? Infinity) - (b.chatwootId ?? Infinity);

/** Antepone la página pedida con `cursor`. Si el hilo cambió mientras tanto, la descarta: pegarla dejaría un hueco. */
export function prependPage<M extends Msg>(cur: LoadedThread<M>, cursor: string, page: Page<M>): LoadedThread<M> {
  if (cur.olderCursor !== cursor) return cur;
  const seen = new Set(cur.messages.map((m) => m.key));
  return { messages: [...page.thread.filter((m) => !seen.has(m.key)), ...cur.messages], olderCursor: page.olderCursor };
}

/**
 * Incorpora la última página recién leída sin perder lo ya cargado. Si entre dos lecturas llegaron tantos mensajes
 * que las páginas no se tocan, se descarta lo anterior: es preferible volver a pedirlo que mostrar un hueco.
 */
export function mergeLatest<M extends Msg>(cur: LoadedThread<M>, page: Page<M>): LoadedThread<M> {
  if (page.remoteError) return cur.messages.length ? cur : { messages: page.thread, olderCursor: page.olderCursor };
  const old = cur.messages.filter((m) => m.chatwootId !== null);
  const fresh = new Set(page.thread.map((m) => m.key));
  // solo mensajes internos en lo último: no hay nada nuevo para mostrar
  if (old.length && page.olderCursor && !page.thread.some((m) => m.chatwootId !== null)) return cur;
  if (!old.length || (page.olderCursor && !old.some((m) => fresh.has(m.key)))) return { messages: page.thread, olderCursor: page.olderCursor };
  // página completa: es todo el hilo
  if (!page.olderCursor) return { messages: page.thread, olderCursor: null };
  const start = Number(page.olderCursor.split("_")[1]) * 1000;
  const sent = new Set(page.thread.filter((m) => m.chatwootId !== null).map((m) => m.localId));
  const kept = cur.messages.filter((m) => {
    if (fresh.has(m.key)) return false;
    // un envío sin id que ya salió, o que la página nueva cubre y no trae, dejó de existir como pendiente
    return m.chatwootId !== null || (!sent.has(m.localId) && Date.parse(m.createdAt) < start);
  });
  return { messages: [...kept, ...page.thread].sort(byTime), olderCursor: cur.olderCursor };
}

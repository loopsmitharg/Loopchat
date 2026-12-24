import { describe, expect, it } from "vitest";
import { mergeLatest, prependPage, type LoadedThread } from "@/lib/thread-history";

type M = { key: string; localId: string | null; chatwootId: number | null; createdAt: string };
const at = (s: number) => new Date(s * 1000).toISOString();
const cw = (id: number, localId: string | null = null): M => ({ key: `cw-${id}`, localId, chatwootId: id, createdAt: at(id) });
const lc = (id: string, s: number): M => ({ key: `lc-${id}`, localId: id, chatwootId: null, createdAt: at(s) });
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => cw(a + i));
/** Página de 20 terminada en `last`, como la entrega la API. */
const page = (last: number, extra: M[] = []) => {
  const first = Math.max(1, last - 19);
  return { thread: [...range(first, last), ...extra], olderCursor: first > 1 ? `${first}_${first}` : null, remoteError: null };
};
const ids = (t: LoadedThread<M>) => t.messages.map((m) => m.chatwootId ?? m.key);

describe("historial en pantalla", () => {
  it("carga hacia atrás y sigue recibiendo mensajes nuevos sin huecos ni repetidos", () => {
    let t: LoadedThread<M> = mergeLatest({ messages: [], olderCursor: null }, page(65));
    t = prependPage(t, "46_46", page(45));
    // la última página se corre 12 lugares: 46-57 ya no vienen en ella, pero siguen en pantalla
    t = mergeLatest(t, page(77));
    expect(ids(t)).toEqual(range(26, 77).map((m) => m.chatwootId));
    t = prependPage(t, "26_26", page(25));
    t = prependPage(t, "6_6", page(5));
    expect(ids(t)).toEqual(range(1, 77).map((m) => m.chatwootId));
    expect(t.olderCursor).toBeNull();
  });

  it("si llegaron más mensajes de los que entran en una página, vuelve a empezar en lugar de mostrar un hueco", () => {
    let t: LoadedThread<M> = prependPage(mergeLatest({ messages: [], olderCursor: null }, page(65)), "46_46", page(45));
    t = mergeLatest(t, page(100));
    expect(ids(t)[0]).toBe(81);
    expect(t.olderCursor).toBe("81_81");
    // una página pedida antes del corte no se pega
    expect(prependPage(t, "26_26", page(25))).toBe(t);
  });

  it("un envío pendiente se reemplaza por el enviado; uno fallido viejo se conserva", () => {
    let t: LoadedThread<M> = mergeLatest({ messages: [], olderCursor: null }, page(65, [lc("a", 66)]));
    t = { ...t, messages: [lc("viejo", 40), ...t.messages] };
    t = mergeLatest(t, { ...page(66), thread: [...range(47, 65), cw(66, "a")] });
    expect(ids(t)).toEqual(["lc-viejo", ...range(46, 66).map((m) => m.chatwootId)]);
  });

  it("un error de lectura o una página solo con avisos internos no borra lo que se ve", () => {
    const t = mergeLatest<M>({ messages: [], olderCursor: null }, page(65));
    expect(mergeLatest(t, { thread: [], olderCursor: null, remoteError: "caído" })).toBe(t);
    expect(mergeLatest(t, { thread: [], olderCursor: "90_90", remoteError: null })).toBe(t);
  });
});

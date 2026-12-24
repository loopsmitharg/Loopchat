"use client";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { History } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { api, type ApiError } from "@/lib/api-client";
import { formatDateTime } from "@/lib/format";
import { mergeLatest, prependPage, type LoadedThread } from "@/lib/thread-history";
import { STATUS_LABEL } from "./labels";
import { Thread } from "./thread";
import type { ConvDetail, ThreadMessage, ThreadPage } from "./types";

type Block = LoadedThread<ThreadMessage> & { id: string };

/**
 * Hilo de la conversación abierta y, al agotarla, las conversaciones previas del contacto como bloques aparte.
 * Los bloques previos son de solo lectura: verlos no cambia su estado ni los reabre.
 */
export function ThreadHistory({ detail, retrying, onRetry }: { detail: ConvDetail; retrying: string | null; onRetry: (localId: string) => void }) {
  const [live, setLive] = useState(detail);
  const [current, setCurrent] = useState<LoadedThread<ThreadMessage>>({ messages: detail.thread, olderCursor: detail.olderCursor });
  // de la más reciente a la más vieja
  const [blocks, setBlocks] = useState<Block[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (live !== detail) {
    setLive(detail);
    setCurrent((c) => mergeLatest(c, detail));
  }

  const scroller = useRef<HTMLDivElement>(null);
  const bottom = useRef<HTMLDivElement>(null);
  /** Distancia al final antes de anteponer mensajes: se restaura para que no salte lo que se estaba leyendo. */
  const anchor = useRef<number | null>(null);
  const lastKey = current.messages.at(-1)?.key;
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "end" });
  }, [lastKey]);
  useLayoutEffect(() => {
    if (anchor.current === null || !scroller.current) return;
    scroller.current.scrollTop = scroller.current.scrollHeight - anchor.current;
    anchor.current = null;
  }, [current, blocks]);

  const nextPrevious = detail.previous.find((p) => !blocks.some((b) => b.id === p.id));
  const oldest = blocks.at(-1);
  const pendingCursor = current.olderCursor ?? oldest?.olderCursor ?? null;
  const hasMore = Boolean(pendingCursor || nextPrevious);

  async function loadOlder() {
    setLoading(true);
    setError(null);
    try {
      const target = current.olderCursor ? detail.conversation.id : oldest?.olderCursor ? oldest.id : nextPrevious!.id;
      const page = await api<ThreadPage>(`/api/v1/conversations/${target}/messages${pendingCursor ? `?before=${pendingCursor}` : ""}`);
      if (page.remoteError) throw new Error(page.remoteError);
      if (scroller.current) anchor.current = scroller.current.scrollHeight - scroller.current.scrollTop;
      if (current.olderCursor) setCurrent((c) => prependPage(c, current.olderCursor!, page));
      else if (pendingCursor) setBlocks((bs) => bs.map((b) => (b.id === target ? { id: b.id, ...prependPage(b, pendingCursor, page) } : b)));
      else setBlocks((bs) => [...bs, { id: target, messages: page.thread, olderCursor: page.olderCursor }]);
    } catch (e) {
      setError((e as ApiError).message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto bg-background">
      <div className="flex flex-col items-center gap-1.5 px-3 pt-3">
        {hasMore ? (
          <Button size="sm" variant="secondary" loading={loading} onClick={loadOlder}>
            <History className="size-3.5" aria-hidden /> Ver mensajes anteriores
          </Button>
        ) : blocks.length || current.messages.length > 20 ? (
          <p className="text-[12px] text-fg-muted">Inicio del historial</p>
        ) : null}
        {error ? (
          <p role="alert" className="text-[12px] text-danger">
            {error}
          </p>
        ) : null}
      </div>
      {[...blocks].reverse().map((b) => {
        // el estado sale de la última lectura; el bloque nunca lo modifica
        const info = detail.previous.find((p) => p.id === b.id);
        const from = b.olderCursor ? undefined : b.messages[0]?.createdAt;
        const status = STATUS_LABEL[info?.status ?? ""] ?? "Sin estado";
        const title = `Conversación previa · ${from ? `${formatDateTime(from)} a ` : "hasta "}${formatDateTime(b.messages.at(-1)?.createdAt ?? info?.lastMessageAt)}`;
        return (
          <section key={b.id} aria-label={`${title} · ${status}`} className="mx-2 mt-3 rounded-lg border border-border bg-surface-muted sm:mx-4">
            <header className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2 text-[12px] text-fg-secondary">
              <span className="font-medium">{title}</span>
              <Badge>{status}</Badge>
            </header>
            {b.messages.length ? <Thread messages={b.messages} label="Mensajes de la conversación previa" /> : <p className="px-3 py-4 text-[12.5px] text-fg-muted">Sin mensajes para mostrar.</p>}
          </section>
        );
      })}
      {blocks.length ? <p className="mt-4 text-center text-[12px] font-medium text-fg-secondary">Conversación actual · {STATUS_LABEL[detail.conversation.status]}</p> : null}
      <div aria-live="polite">
        <Thread messages={current.messages} retrying={retrying} onRetry={onRetry} />
      </div>
      <div ref={bottom} />
    </div>
  );
}

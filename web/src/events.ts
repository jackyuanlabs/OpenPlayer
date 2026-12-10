import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ClientMessage, LogEntry, ServerMessage, SourceView } from '@openplayer/shared';

export type ConnectionState = 'connecting' | 'live' | 'reconnecting';

type LogListener = (sourceId: string, entries: LogEntry[], replace: boolean) => void;

/**
 * One WebSocket per tab. Status and stats messages patch the ['sources'] query cache in place;
 * log lines are routed to whoever subscribed. Reconnects with backoff and refetches on reconnect.
 */
class EventsConnection {
  #ws: WebSocket | null = null;
  #state: ConnectionState = 'connecting';
  #listeners = new Set<() => void>();
  #logListeners = new Set<LogListener>();
  #logSubscriptions = new Set<string>();
  #retry = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #closed = false;
  #onMessage: (m: ServerMessage) => void;
  #onReconnect: () => void;

  constructor(onMessage: (m: ServerMessage) => void, onReconnect: () => void) {
    this.#onMessage = onMessage;
    this.#onReconnect = onReconnect;
    this.#connect();
  }

  get state(): ConnectionState {
    return this.#state;
  }

  subscribe = (fn: () => void) => {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  };

  subscribeLogs(sourceId: string, listener: LogListener): () => void {
    this.#logListeners.add(listener);
    this.#logSubscriptions.add(sourceId);
    this.#send({ type: 'subscribe_logs', sourceId });
    return () => {
      this.#logListeners.delete(listener);
      this.#logSubscriptions.delete(sourceId);
      this.#send({ type: 'unsubscribe_logs', sourceId });
    };
  }

  close(): void {
    this.#closed = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#ws?.close();
  }

  #setState(s: ConnectionState) {
    this.#state = s;
    for (const fn of this.#listeners) fn();
  }

  #send(m: ClientMessage) {
    if (this.#ws?.readyState === WebSocket.OPEN) this.#ws.send(JSON.stringify(m));
  }

  #connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/api/events`);
    this.#ws = ws;
    ws.onopen = () => {
      const wasReconnect = this.#retry > 0;
      this.#retry = 0;
      this.#setState('live');
      for (const id of this.#logSubscriptions) this.#send({ type: 'subscribe_logs', sourceId: id });
      if (wasReconnect) this.#onReconnect();
    };
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data as string) as ServerMessage;
      if (m.type === 'log') for (const l of this.#logListeners) l(m.sourceId, [m.entry], false);
      else if (m.type === 'logs') for (const l of this.#logListeners) l(m.sourceId, m.entries, true);
      else this.#onMessage(m);
    };
    ws.onclose = (ev) => {
      if (this.#closed || ev.code === 4401) return; // 4401: session ended
      this.#setState('reconnecting');
      const delay = Math.min(30_000, 500 * 2 ** this.#retry++);
      this.#timer = setTimeout(() => this.#connect(), delay);
    };
  }
}

let current: EventsConnection | null = null;

const LIVE_STATES = new Set(['connecting', 'playing', 'reconnecting']);

/** Opens the event stream for the signed-in user and keeps the sources and settings caches live. */
export function useEventStream(): ConnectionState {
  const qc = useQueryClient();
  const [conn, setConn] = useState<EventsConnection | null>(null);
  useEffect(() => {
    const c = new EventsConnection(
      (m) => {
        if (m.type === 'status') {
          qc.setQueryData<SourceView[]>(['sources'], (list) =>
            list?.map((s) =>
              s.id === m.sourceId
                ? { ...s, status: m.status, desiredState: m.desiredState, stats: LIVE_STATES.has(m.status.state) ? s.stats : null }
                : s,
            ),
          );
        } else if (m.type === 'stats') {
          qc.setQueryData<SourceView[]>(['sources'], (list) =>
            list?.map((s) => (s.id === m.sourceId && LIVE_STATES.has(s.status.state) ? { ...s, stats: m.stats } : s)),
          );
        } else if (m.type === 'sources_changed') {
          void qc.invalidateQueries({ queryKey: ['sources'] });
        } else if (m.type === 'settings_changed') {
          void qc.invalidateQueries({ queryKey: ['settings'] });
        }
      },
      () => {
        void qc.invalidateQueries({ queryKey: ['sources'] });
        void qc.invalidateQueries({ queryKey: ['settings'] });
      },
    );
    current = c;
    setConn(c);
    return () => {
      c.close();
      if (current === c) current = null;
    };
  }, [qc]);
  return useSyncExternalStore(conn?.subscribe ?? noSubscribe, () => conn?.state ?? 'connecting');
}

const noSubscribe = () => () => undefined;

/** Live log lines of one source (backlog + new lines). */
export function useSourceLogs(sourceId: string): LogEntry[] {
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const idRef = useRef(sourceId);
  idRef.current = sourceId;
  useEffect(() => {
    setEntries([]);
    if (!current) return;
    return current.subscribeLogs(sourceId, (id, list, replace) => {
      if (id !== idRef.current) return;
      setEntries((prev) => (replace ? list : [...prev, ...list].slice(-500)));
    });
  }, [sourceId]);
  return entries;
}

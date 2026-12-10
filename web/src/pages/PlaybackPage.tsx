import { useMutation, useQuery } from '@tanstack/react-query';
import { useLayoutEffect, useRef, useState } from 'react';
import { canControl, MAX_PLAYING, type SourceView } from '@openplayer/shared';
import { api, errorText } from '../api.ts';
import { useUser } from '../auth.tsx';
import { VideoTile } from '../components/VideoTile.tsx';
import { STATE_LABEL, STATE_TONE, isLive, typeLabel } from '../format.ts';

const GAP = 8;
const ASPECT = 16 / 9;

/**
 * Columns, rows and tile size for n 16:9 tiles in a w × h area: the column count that gives the
 * largest tiles wins (8 tiles in a wide area are 4 × 2, in a squarer one 3 × 3).
 */
export function fitGrid(n: number, w: number, h: number): { cols: number; rows: number; tileW: number; tileH: number } {
  let best = { cols: 1, rows: Math.max(1, n), tileW: 0, tileH: 0 };
  for (let cols = 1; cols <= Math.max(1, n); cols++) {
    const rows = Math.ceil(n / cols);
    const cellW = (w - GAP * (cols - 1)) / cols;
    const cellH = (h - GAP * (rows - 1)) / rows;
    const tileW = Math.floor(Math.min(cellW, cellH * ASPECT));
    if (tileW > best.tileW) best = { cols, rows, tileW, tileH: Math.floor(tileW / ASPECT) };
  }
  return best;
}

function useElementSize<T extends HTMLElement>(): [React.RefObject<T | null>, { w: number; h: number }] {
  const ref = useRef<T>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => {
      const r = entry!.contentRect;
      setSize((prev) => (prev.w === Math.round(r.width) && prev.h === Math.round(r.height) ? prev : { w: Math.round(r.width), h: Math.round(r.height) }));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, size];
}

export function PlaybackPage({ onAddSource }: { onAddSource(): void }) {
  const user = useUser();
  const control = canControl(user.role);
  const sources = useQuery({ queryKey: ['sources'], queryFn: api.sources });
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.settings });
  const [error, setError] = useState<string | null>(null);
  const maxPlaying = settings.data?.info.maxPlaying ?? MAX_PLAYING;

  const play = useMutation({
    mutationFn: (id: string) => api.play(id),
    onMutate: () => setError(null),
    onError: (e) => setError(errorText(e)),
  });
  const stop = useMutation({
    mutationFn: (id: string) => api.stop(id),
    onError: (e) => setError(errorText(e)),
  });

  const list = sources.data ?? [];
  // Tiles keep a stable position: the source's slot order.
  const live = list.filter(isLive).sort((a, b) => a.slot - b.slot);
  const [areaRef, area] = useElementSize<HTMLElement>();
  const fit = fitGrid(live.length, area.w, area.h);
  const full = live.length >= maxPlaying;

  return (
    <div className="playback">
      <aside className="source-rail card" aria-label="Live sources">
        <div className="rail-head">
          <h2>Live sources</h2>
          <span className="muted small">
            {live.length}/{maxPlaying} playing
          </span>
        </div>
        {sources.isLoading && <p className="muted rail-empty">Loading…</p>}
        {!sources.isLoading && list.length === 0 && (
          <div className="rail-empty">
            <p className="muted">No live sources yet.</p>
            {user.role === 'admin' && (
              <button className="btn primary small" onClick={onAddSource}>
                Add a source
              </button>
            )}
          </div>
        )}
        <ul className="rail-list">
          {list.map((s) => (
            <RailItem
              key={s.id}
              source={s}
              control={control}
              disabled={!isLive(s) && full}
              busy={(play.isPending && play.variables === s.id) || (stop.isPending && stop.variables === s.id)}
              onPlay={() => play.mutate(s.id)}
              onStop={() => stop.mutate(s.id)}
            />
          ))}
        </ul>
        {error && <div className="alert error">{error}</div>}
      </aside>

      <section className="grid-area" aria-label="Playback" ref={areaRef}>
        {live.length === 0 ? (
          <div className="grid-empty">
            <PlayGlyph />
            <h2>Nothing is playing</h2>
            <p className="muted">
              {control
                ? `Press Play next to a live source. Up to ${maxPlaying} sources play at the same time, and every browser connected to this player sees the same windows.`
                : 'Windows appear here when an operator plays a live source.'}
            </p>
          </div>
        ) : (
          <div
            className="grid"
            style={
              fit.tileW > 0
                ? { gridTemplateColumns: `repeat(${fit.cols}, ${fit.tileW}px)`, gridTemplateRows: `repeat(${fit.rows}, ${fit.tileH}px)` }
                : undefined
            }
          >
            {live.map((s) => (
              <VideoTile
                key={s.id}
                source={s}
                canControl={control}
                stopping={stop.isPending && stop.variables === s.id}
                onStop={() => stop.mutate(s.id)}
              />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

function RailItem({
  source,
  control,
  disabled,
  busy,
  onPlay,
  onStop,
}: {
  source: SourceView;
  control: boolean;
  disabled: boolean;
  busy: boolean;
  onPlay(): void;
  onStop(): void;
}) {
  const live = isLive(source);
  const tone = STATE_TONE[source.status.state];
  return (
    <li className={`rail-item tone-${tone}`}>
      <div className="rail-text">
        <span className="rail-name" title={source.name}>
          {source.name}
        </span>
        <span className="rail-meta">
          <span className="kind">{typeLabel(source).split(' ')[0]}</span>
          <span className={`state-text tone-${tone}`} title={source.status.message}>
            {STATE_LABEL[source.status.state]}
          </span>
        </span>
      </div>
      {control &&
        (live ? (
          <button className="btn small" onClick={onStop} disabled={busy}>
            Stop
          </button>
        ) : (
          <button
            className="btn small primary"
            onClick={onPlay}
            disabled={busy || disabled}
            title={disabled ? 'The maximum number of sources is already playing' : undefined}
          >
            Play
          </button>
        ))}
    </li>
  );
}

const PlayGlyph = () => (
  <svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
    <rect x="2" y="4" width="20" height="16" rx="3" />
    <path d="M10 9v6l5-3z" fill="currentColor" />
  </svg>
);

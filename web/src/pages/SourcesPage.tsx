import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { canControl, canConfigure, type SourceView } from '@openplayer/shared';
import { api, errorText } from '../api.ts';
import { useUser } from '../auth.tsx';
import { LogPanel } from '../components/LogPanel.tsx';
import { SourceDialog } from '../components/SourceDialog.tsx';
import { STATE_LABEL, STATE_TONE, formatBitrate, isLive, sourceSummary, typeLabel } from '../format.ts';

export function SourcesPage({ adding, onAddingChange }: { adding: boolean; onAddingChange(v: boolean): void }) {
  const user = useUser();
  const qc = useQueryClient();
  const sources = useQuery({ queryKey: ['sources'], queryFn: api.sources });
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.settings });
  const [editing, setEditing] = useState<SourceView | null>(null);
  const [logsFor, setLogsFor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const admin = canConfigure(user.role);
  const control = canControl(user.role);

  const action = useMutation({
    mutationFn: async ({ id, kind }: { id: string; kind: 'play' | 'stop' | 'delete' }): Promise<void> => {
      if (kind === 'play') await api.play(id);
      else if (kind === 'stop') await api.stop(id);
      else await api.deleteSource(id);
    },
    onMutate: () => setError(null),
    onSuccess: (_r, v) => {
      if (v.kind === 'delete') qc.setQueryData<SourceView[]>(['sources'], (list) => list?.filter((s) => s.id !== v.id));
    },
    onError: (e) => setError(errorText(e)),
  });

  const list = sources.data ?? [];
  const playing = list.filter(isLive).length;
  const maxPlaying = settings.data?.info.maxPlaying ?? 8;
  const logsSource = list.find((s) => s.id === logsFor) ?? null;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Live sources</h1>
          <p className="muted">
            Every source has its own player process, kept ready so that Play starts quickly. {playing} of {maxPlaying} can play at the same time.
          </p>
        </div>
        {admin && (
          <button className="btn primary" onClick={() => onAddingChange(true)}>
            Add source
          </button>
        )}
      </div>
      {error && <div className="alert error page-alert">{error}</div>}

      {sources.isLoading ? (
        <div className="empty">Loading…</div>
      ) : list.length === 0 ? (
        <div className="empty card">
          <h3>No live sources</h3>
          <p className="muted">Add an SRT, WebRTC, RTMP, RTSP, UDP or HLS source to play it here.</p>
          {admin && (
            <button className="btn primary" onClick={() => onAddingChange(true)}>
              Add source
            </button>
          )}
        </div>
      ) : (
        <div className="stream-list">
          {list.map((s) => {
            const tone = STATE_TONE[s.status.state];
            const live = isLive(s);
            const busy = action.isPending && action.variables?.id === s.id;
            return (
              <article key={s.id} className={`card stream tone-${tone}`}>
                <div className="stream-main">
                  <div className="stream-title">
                    <h3 title={s.name}>{s.name}</h3>
                    <span className={`badge tone-${tone}`}>
                      <span className="dot" />
                      {STATE_LABEL[s.status.state]}
                    </span>
                    {s.status.engine && <span className="kind">{s.status.engine}</span>}
                  </div>
                  <dl className="stream-io">
                    <dt>{typeLabel(s).split(' ')[0]}</dt>
                    <dd>
                      <code title={sourceSummary(s)}>{sourceSummary(s)}</code>
                    </dd>
                  </dl>
                  {s.status.message && (
                    <p className={tone === 'bad' || tone === 'warn' ? 'status-msg bad' : 'status-msg'}>{s.status.message}</p>
                  )}
                </div>
                <div className="stream-side">
                  {s.stats && live && (
                    <div className="stats">
                      <Stat label="Input" value={formatBitrate(s.stats.inputBitrateKbps)} />
                      <Stat label="Video" value={s.stats.width ? `${s.stats.width}×${s.stats.height} ${s.stats.fpsIn.toFixed(0)} fps` : '—'} />
                      <Stat label="Output" value={`${s.stats.outputWidth}×${s.stats.outputHeight}`} />
                      <Stat label="Viewers" value={String(s.stats.viewers)} />
                    </div>
                  )}
                  <div className="actions">
                    {control &&
                      (live ? (
                        <button className="btn" disabled={busy} onClick={() => action.mutate({ id: s.id, kind: 'stop' })}>
                          Stop
                        </button>
                      ) : (
                        <button
                          className="btn primary"
                          disabled={busy || playing >= maxPlaying}
                          onClick={() => action.mutate({ id: s.id, kind: 'play' })}
                        >
                          Play
                        </button>
                      ))}
                    <button className="btn ghost" onClick={() => setLogsFor(s.id)}>
                      Logs
                    </button>
                    {admin && (
                      <>
                        <button className="btn ghost" onClick={() => setEditing(s)}>
                          Edit
                        </button>
                        <button
                          className="btn ghost"
                          disabled={busy}
                          onClick={() => confirm(`Delete "${s.name}"? Its player process is shut down.`) && action.mutate({ id: s.id, kind: 'delete' })}
                        >
                          Delete
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {(adding || editing) && (
        <SourceDialog
          source={editing}
          onClose={() => {
            setEditing(null);
            onAddingChange(false);
          }}
        />
      )}
      {logsSource && <LogPanel source={logsSource} onClose={() => setLogsFor(null)} />}
    </>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="stat">
      <span className="stat-label">{label}</span>
      <span className="stat-value">{value}</span>
    </div>
  );
}

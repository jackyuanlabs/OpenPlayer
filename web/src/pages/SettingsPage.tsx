import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type ReactNode } from 'react';
import { canConfigure, type SettingsView, type UpdateSettingsInput } from '@openplayer/shared';
import { api, errorText } from '../api.ts';
import { useUser } from '../auth.tsx';
import { encoderLabel } from '../format.ts';

const RESOLUTIONS: [number, number, string][] = [
  [1920, 1080, '1080p (1920×1080)'],
  [1280, 720, '720p (1280×720)'],
  [960, 540, '540p (960×540)'],
  [640, 360, '360p (640×360)'],
];

export function SettingsPage() {
  const user = useUser();
  const admin = canConfigure(user.role);
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.settings });
  const [saved, setSaved] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const update = useMutation({
    mutationFn: (input: UpdateSettingsInput) => api.updateSettings(input),
    onMutate: () => {
      setError(null);
      setSaved(null);
    },
    onSuccess: (view) => {
      qc.setQueryData(['settings'], view);
      setSaved('Saved.');
    },
    onError: (e) => setError(errorText(e)),
  });

  if (!settings.data) return <div className="empty">{settings.isError ? errorText(settings.error) : 'Loading…'}</div>;
  const s = settings.data;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Settings</h1>
          <p className="muted">Apply to every live source on this player.{!admin && ' Only administrators can change them.'}</p>
        </div>
      </div>
      {error && <div className="alert error page-alert">{error}</div>}
      {saved && <div className="alert success page-alert">{saved}</div>}

      <div className="settings">
        <EngineCard s={s} admin={admin} busy={update.isPending} onSave={(engine) => update.mutate({ engine })} />
        <OutputCard s={s} admin={admin} busy={update.isPending} onSave={(output) => update.mutate({ output })} />
        <NetworkCard s={s} admin={admin} busy={update.isPending} onSave={(network) => update.mutate({ network })} />
        <CertificateCard s={s} admin={admin} onError={setError} onSaved={setSaved} />
        <AboutCard s={s} />
      </div>
    </>
  );
}

function Card({ title, description, children }: { title: string; description?: ReactNode; children: ReactNode }) {
  return (
    <section className="card settings-card">
      <header>
        <h2>{title}</h2>
        {description && <p className="muted">{description}</p>}
      </header>
      {children}
    </section>
  );
}

function EngineCard({ s, admin, busy, onSave }: { s: SettingsView; admin: boolean; busy: boolean; onSave(e: 'gstreamer' | 'ffmpeg'): void }) {
  return (
    <Card
      title="Playback engine"
      description="Idle player processes switch right away. A source that is playing keeps its engine until it is stopped."
    >
      <div className="radio-cards" role="radiogroup">
        {(
          [
            ['gstreamer', 'GStreamer', 'Default. Hardware decoding and scaling on the GPU (Direct3D 11).'],
            ['ffmpeg', 'FFmpeg', 'FFmpeg libraries with hardware decoding (NVDEC or D3D11VA) and detailed SRT statistics.'],
          ] as const
        ).map(([value, label, help]) => (
          <label key={value} className={s.engine === value ? 'radio-card active' : 'radio-card'}>
            <input type="radio" name="engine" checked={s.engine === value} disabled={!admin || busy} onChange={() => onSave(value)} />
            <span>
              <strong>{label}</strong>
              <small className="muted">{help}</small>
            </span>
          </label>
        ))}
      </div>
    </Card>
  );
}

function OutputCard({ s, admin, busy, onSave }: { s: SettingsView; admin: boolean; busy: boolean; onSave(o: UpdateSettingsInput['output']): void }) {
  const [o, setO] = useState(s.output);
  useEffect(() => setO(s.output), [s.output]);
  const dirty = JSON.stringify(o) !== JSON.stringify(s.output);
  const resKey = `${o.maxWidth}x${o.maxHeight}`;
  return (
    <Card
      title="Browser video"
      description="Every source is re-encoded once as low-latency H.264 and Opus and sent to all browsers over WebRTC. Changes restart playing sources."
    >
      <div className="settings-grid">
        <label className="field">
          <span>Maximum resolution</span>
          <select
            value={resKey}
            disabled={!admin}
            onChange={(e) => {
              const [w, h] = e.target.value.split('x').map(Number);
              setO({ ...o, maxWidth: w!, maxHeight: h! });
            }}
          >
            {RESOLUTIONS.map(([w, h, label]) => (
              <option key={label} value={`${w}x${h}`}>
                {label}
              </option>
            ))}
            {!RESOLUTIONS.some(([w, h]) => `${w}x${h}` === resKey) && <option value={resKey}>{resKey}</option>}
          </select>
          <small className="muted">Smaller sources are not upscaled.</small>
        </label>
        <label className="field">
          <span>Bitrate (kbit/s)</span>
          <input
            inputMode="numeric"
            disabled={!admin}
            value={o.bitrateKbps}
            onChange={(e) => setO({ ...o, bitrateKbps: Number(e.target.value.replace(/\D/g, '')) || 0 })}
          />
          <small className="muted">Per source, for every viewer.</small>
        </label>
        <label className="field">
          <span>Keyframe interval (ms)</span>
          <input
            inputMode="numeric"
            disabled={!admin}
            value={o.gopMs}
            onChange={(e) => setO({ ...o, gopMs: Number(e.target.value.replace(/\D/g, '')) || 0 })}
          />
          <small className="muted">New viewers also get a keyframe immediately.</small>
        </label>
        <label className="field">
          <span>Encoder</span>
          <select value={o.encoder} disabled={!admin} onChange={(e) => setO({ ...o, encoder: e.target.value })}>
            <option value="auto">Automatic (best available)</option>
            {s.info.encoders.map((e) => (
              <option key={e} value={e}>
                {encoderLabel(e)} ({e})
              </option>
            ))}
          </select>
          <small className="muted">{s.info.encoders.length ? `Detected: ${[...new Set(s.info.encoders.map(encoderLabel))].join(', ')}` : 'Detected when a player process starts.'}</small>
        </label>
        <label className="field">
          <span>Viewers per source</span>
          <input
            inputMode="numeric"
            disabled={!admin}
            value={o.maxViewers}
            onChange={(e) => setO({ ...o, maxViewers: Number(e.target.value.replace(/\D/g, '')) || 0 })}
          />
          <small className="muted">Browsers watching one source at the same time.</small>
        </label>
      </div>
      {admin && (
        <div className="card-foot">
          <button className="btn" disabled={!dirty || busy} onClick={() => setO(s.output)}>
            Reset
          </button>
          <button className="btn primary" disabled={!dirty || busy} onClick={() => onSave(o)}>
            Save
          </button>
        </div>
      )}
    </Card>
  );
}

function NetworkCard({ s, admin, busy, onSave }: { s: SettingsView; admin: boolean; busy: boolean; onSave(n: UpdateSettingsInput['network']): void }) {
  const [base, setBase] = useState(String(s.network.iceUdpPortBase));
  const [addresses, setAddresses] = useState(s.network.iceAddresses.join(', '));
  useEffect(() => {
    setBase(String(s.network.iceUdpPortBase));
    setAddresses(s.network.iceAddresses.join(', '));
  }, [s.network]);
  const list = addresses.split(/[\s,]+/).filter(Boolean);
  const dirty = Number(base) !== s.network.iceUdpPortBase || list.join(',') !== s.network.iceAddresses.join(',');
  const first = Number(base) || s.network.iceUdpPortBase;
  return (
    <Card
      title="Network"
      description={
        <>
          Video reaches browsers over UDP: one port per source, from {first} to {first + s.info.iceUdpPortCount - 1}. The firewall must allow
          these UDP ports and TCP port {s.info.httpsPort}.
        </>
      }
    >
      <div className="settings-grid">
        <label className="field">
          <span>First WebRTC UDP port</span>
          <input inputMode="numeric" disabled={!admin} value={base} onChange={(e) => setBase(e.target.value.replace(/\D/g, '').slice(0, 5))} />
        </label>
        <label className="field wide">
          <span>Advertised addresses</span>
          <input disabled={!admin} value={addresses} onChange={(e) => setAddresses(e.target.value)} placeholder="all network interfaces" spellCheck={false} />
          <small className="muted">Optional: limit the IP addresses offered to browsers, e.g. when the PC has several networks or VPN adapters.</small>
        </label>
      </div>
      {admin && (
        <div className="card-foot">
          <button className="btn primary" disabled={!dirty || busy} onClick={() => onSave({ iceUdpPortBase: Number(base), iceAddresses: list })}>
            Save
          </button>
        </div>
      )}
    </Card>
  );
}

function CertificateCard({ s, admin, onError, onSaved }: { s: SettingsView; admin: boolean; onError(m: string | null): void; onSaved(m: string): void }) {
  const qc = useQueryClient();
  const [cert, setCert] = useState('');
  const [key, setKey] = useState('');
  const [open, setOpen] = useState(false);
  const run = useMutation({
    mutationFn: (kind: 'upload' | 'remove' | 'regenerate') =>
      kind === 'upload' ? api.uploadCertificate(cert, key) : kind === 'remove' ? api.removeCertificate() : api.regenerateCertificate(),
    onMutate: () => onError(null),
    onSuccess: (view, kind) => {
      qc.setQueryData(['settings'], view);
      setCert('');
      setKey('');
      setOpen(false);
      onSaved(kind === 'upload' ? 'Certificate installed. Reload the page to use it.' : 'Certificate updated. Reload the page to use it.');
    },
    onError: (e) => onError(errorText(e)),
  });
  const c = s.info.certificate;
  const readFile = (file: File | undefined, setter: (v: string) => void) => file && void file.text().then(setter);

  return (
    <Card
      title="HTTPS certificate"
      description="Browsers on other PCs warn about the built-in self-signed certificate. Install a certificate from your organisation to avoid the warning."
    >
      {c ? (
        <dl className="kv">
          <dt>Certificate</dt>
          <dd>{c.selfSigned ? 'Self-signed (generated by OpenPlayer)' : c.subject}</dd>
          <dt>Valid until</dt>
          <dd>{new Date(c.notAfter).toLocaleDateString()}</dd>
        </dl>
      ) : (
        <p className="muted">The manager is running without HTTPS.</p>
      )}
      {admin && c && (
        <>
          {open ? (
            <div className="cert-form">
              <label className="field">
                <span>Certificate (PEM, with intermediates)</span>
                <textarea value={cert} onChange={(e) => setCert(e.target.value)} rows={5} spellCheck={false} placeholder="-----BEGIN CERTIFICATE-----" />
                <input type="file" accept=".pem,.crt,.cer" onChange={(e) => readFile(e.target.files?.[0], setCert)} />
              </label>
              <label className="field">
                <span>Private key (PEM)</span>
                <textarea value={key} onChange={(e) => setKey(e.target.value)} rows={5} spellCheck={false} placeholder="-----BEGIN PRIVATE KEY-----" />
                <input type="file" accept=".pem,.key" onChange={(e) => readFile(e.target.files?.[0], setKey)} />
              </label>
            </div>
          ) : null}
          <div className="card-foot">
            {open ? (
              <>
                <button className="btn" onClick={() => setOpen(false)}>
                  Cancel
                </button>
                <button className="btn primary" disabled={!cert || !key || run.isPending} onClick={() => run.mutate('upload')}>
                  Install certificate
                </button>
              </>
            ) : (
              <>
                {c.selfSigned ? (
                  <button className="btn" disabled={run.isPending} onClick={() => run.mutate('regenerate')}>
                    Regenerate self-signed
                  </button>
                ) : (
                  <button className="btn" disabled={run.isPending} onClick={() => confirm('Go back to the self-signed certificate?') && run.mutate('remove')}>
                    Use self-signed
                  </button>
                )}
                <button className="btn primary" onClick={() => setOpen(true)}>
                  Install certificate…
                </button>
              </>
            )}
          </div>
        </>
      )}
    </Card>
  );
}

function AboutCard({ s }: { s: SettingsView }) {
  const scheme = s.info.certificate ? 'https' : 'http';
  return (
    <Card title="About this player">
      <dl className="kv">
        <dt>Version</dt>
        <dd>{s.info.version}</dd>
        <dt>Computer</dt>
        <dd>{s.info.hostname}</dd>
        <dt>Open from other PCs</dt>
        <dd className="links">
          {s.info.addresses.length === 0 && <span className="muted">no network address</span>}
          {s.info.addresses.map((a) => (
            <code key={a}>
              {scheme}://{a.includes(':') ? `[${a}]` : a}:{s.info.httpsPort}
            </code>
          ))}
        </dd>
        <dt>Limits</dt>
        <dd>
          {s.info.maxSources} sources, {s.info.maxPlaying} playing at once
        </dd>
      </dl>
    </Card>
  );
}

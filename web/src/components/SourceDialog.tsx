import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactNode } from 'react';
import {
  LiveSourceSchema,
  SOURCE_TYPES,
  SOURCE_TYPE_LABELS,
  SRT_MODES,
  buildSourceUrl,
  splitSourceUrl,
  type LiveSourceInput,
  type SourceType,
  type SourceView,
  type SrtMode,
} from '@openplayer/shared';
import { api, ApiRequestError } from '../api.ts';

type AddressMode = 'hostport' | 'url';

interface FormState {
  name: string;
  type: SourceType;
  addressMode: AddressMode;
  host: string;
  port: string;
  path: string;
  url: string;
  srtMode: SrtMode;
  passphrase: string;
  removePassphrase: boolean;
  pbkeylen: 0 | 16 | 24 | 32;
  streamId: string;
  latencyMs: string;
  bearerToken: string;
  removeBearerToken: boolean;
  rtspTcp: boolean;
  multicastInterface: string;
}

// Sources whose address usually needs a path are entered as a URL by default.
const DEFAULT_MODE: Record<SourceType, AddressMode> = {
  srt: 'hostport',
  udp: 'hostport',
  rtmp: 'url',
  rtsp: 'url',
  webrtc: 'url',
  hls: 'url',
};

const URL_PLACEHOLDER: Record<SourceType, string> = {
  srt: 'srt://192.168.1.50:9000',
  webrtc: 'https://media.example.com/whep/camera1',
  rtmp: 'rtmp://192.168.1.50/live/stream',
  rtsp: 'rtsp://192.168.1.60:554/stream1',
  udp: 'udp://239.1.1.1:5000',
  hls: 'https://example.com/live/index.m3u8',
};

const DEFAULT_PORT: Partial<Record<SourceType, string>> = { srt: '9000', rtmp: '1935', rtsp: '554', udp: '5000' };

const MODE_HELP: Record<SrtMode, string> = {
  caller: 'OpenPlayer connects to the sender, which is listening at this address.',
  listener: 'OpenPlayer listens on this port and the sender connects to it. Leave the IP empty to listen on all interfaces.',
  rendezvous: 'Both sides connect to each other at the same time (firewall traversal); use the same port on both.',
};

function initialState(s: SourceView | null): FormState {
  const type = s?.type ?? 'srt';
  const a = s?.address;
  return {
    name: s?.name ?? '',
    type,
    addressMode: a?.mode ?? DEFAULT_MODE[type],
    host: a?.mode === 'hostport' ? a.host : '',
    port: a?.mode === 'hostport' ? String(a.port) : (DEFAULT_PORT[type] ?? ''),
    path: a?.mode === 'hostport' ? a.path : '',
    url: a?.mode === 'url' ? a.url : '',
    srtMode: s?.srt.mode ?? 'caller',
    passphrase: '',
    removePassphrase: false,
    pbkeylen: s?.srt.pbkeylen ?? 0,
    streamId: s?.srt.streamId ?? '',
    latencyMs: s?.srt.latencyMs ? String(s.srt.latencyMs) : '',
    bearerToken: '',
    removeBearerToken: false,
    rtspTcp: s?.rtsp.tcp ?? false,
    multicastInterface: s?.udp.multicastInterface ?? '',
  };
}

export function SourceDialog({ source, onClose }: { source: SourceView | null; onClose(): void }) {
  const qc = useQueryClient();
  const [f, setF] = useState<FormState>(() => initialState(source));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const hadPassphrase = !!source?.srt.hasPassphrase;
  const hadToken = !!source?.webrtc.hasBearerToken;
  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setF((prev) => ({ ...prev, [k]: v }));

  function address(state: FormState): LiveSourceInput['address'] {
    return state.addressMode === 'url'
      ? { mode: 'url', url: state.url.trim() }
      : { mode: 'hostport', host: state.host.trim(), port: Number(state.port) || 0, path: state.path.trim() };
  }

  function changeType(type: SourceType) {
    setF((prev) => ({
      ...prev,
      type,
      addressMode: prev.url || prev.host ? prev.addressMode : DEFAULT_MODE[type],
      port: prev.port && prev.port !== DEFAULT_PORT[prev.type] ? prev.port : (DEFAULT_PORT[type] ?? ''),
    }));
    setErrors({});
  }

  // Switching between "IP and port" and "URL" carries the address over.
  function changeAddressMode(mode: AddressMode) {
    setF((prev) => {
      if (mode === prev.addressMode) return prev;
      if (mode === 'url') {
        const port = Number(prev.port);
        const url = port > 0 ? buildSourceUrl(prev.type, { mode: 'hostport', host: prev.host.trim(), port, path: prev.path.trim() }) : prev.url;
        return { ...prev, addressMode: mode, url };
      }
      const parts = splitSourceUrl(prev.url.trim());
      return parts ? { ...prev, addressMode: mode, host: parts.host, port: String(parts.port), path: parts.path } : { ...prev, addressMode: mode };
    });
  }

  function buildPayload(): LiveSourceInput {
    // Secrets: omitted = keep the stored one, null = remove, string = set a new one.
    let passphrase: string | null | undefined;
    if (f.removePassphrase) passphrase = null;
    else if (f.passphrase) passphrase = f.passphrase;
    else passphrase = source ? undefined : null;
    let bearerToken: string | null | undefined;
    if (f.removeBearerToken) bearerToken = null;
    else if (f.bearerToken) bearerToken = f.bearerToken;
    else bearerToken = source ? undefined : null;
    return {
      name: f.name,
      type: f.type,
      address: address(f),
      srt: {
        mode: f.srtMode,
        ...(passphrase !== undefined ? { passphrase } : {}),
        pbkeylen: f.pbkeylen,
        streamId: f.streamId,
        latencyMs: f.latencyMs ? Number(f.latencyMs) : 0,
      },
      webrtc: bearerToken !== undefined ? { bearerToken } : {},
      rtsp: { tcp: f.rtspTcp },
      udp: { multicastInterface: f.multicastInterface.trim() },
    };
  }

  const save = useMutation({
    mutationFn: (payload: LiveSourceInput) => (source ? api.updateSource(source.id, payload) : api.createSource(payload)),
    onSuccess: (saved) => {
      qc.setQueryData<SourceView[]>(['sources'], (list) =>
        source ? list?.map((x) => (x.id === saved.id ? saved : x)) : [...(list ?? []), saved],
      );
      onClose();
    },
    onError: (e) => {
      if (e instanceof ApiRequestError && e.issues) setErrors(Object.fromEntries(e.issues.map((i) => [i.path, i.message])));
      setFormError(e instanceof ApiRequestError ? e.message : 'request failed');
    },
  });

  function submit(e: FormEvent) {
    e.preventDefault();
    setFormError(null);
    const payload = buildPayload();
    const parsed = LiveSourceSchema.safeParse(payload);
    if (!parsed.success) {
      setErrors(Object.fromEntries(parsed.error.issues.map((i) => [i.path.join('.'), i.message])));
      return;
    }
    setErrors({});
    save.mutate(payload);
  }

  const encrypted = !f.removePassphrase && (f.passphrase !== '' || hadPassphrase);
  const hostOptional = (f.type === 'srt' && f.srtMode === 'listener') || f.type === 'udp';
  const preview =
    f.addressMode === 'hostport' && Number(f.port) > 0 && (f.host.trim() !== '' || hostOptional)
      ? buildSourceUrl(f.type, { mode: 'hostport', host: f.host.trim(), port: Number(f.port), path: f.type === 'srt' ? '' : f.path.trim() })
      : null;

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form className="dialog card" onSubmit={submit} role="dialog" aria-label="Live source">
        <header className="dialog-head">
          <h2>{source ? 'Edit live source' : 'Add live source'}</h2>
          <button type="button" className="btn ghost icon" onClick={onClose} aria-label="Close">
            ×
          </button>
        </header>

        <div className="form-row">
          <Field label="Name" error={errors.name}>
            <input value={f.name} onChange={(e) => set('name', e.target.value)} placeholder="Studio camera 1" autoFocus />
          </Field>
          <Field label="Source type" error={errors.type}>
            <select value={f.type} onChange={(e) => changeType(e.target.value as SourceType)}>
              {SOURCE_TYPES.map((t) => (
                <option key={t} value={t}>
                  {SOURCE_TYPE_LABELS[t]}
                </option>
              ))}
            </select>
          </Field>
        </div>

        <section className="section">
          <div className="section-head">
            <h3>Address</h3>
            <Segmented
              value={f.addressMode}
              onChange={changeAddressMode}
              options={[
                ['hostport', 'IP and port'],
                ['url', 'Full URL'],
              ]}
            />
          </div>
          {f.addressMode === 'url' ? (
            <Field label="URL" error={errors['address.url']} hint={urlHint(f.type)}>
              <input value={f.url} onChange={(e) => set('url', e.target.value)} placeholder={URL_PLACEHOLDER[f.type]} spellCheck={false} />
            </Field>
          ) : (
            <>
              <div className={f.type === 'srt' ? 'address-grid no-path' : 'address-grid'}>
                <Field label={hostLabel(f)} error={errors['address.host']} hint={hostOptional ? 'Optional' : undefined}>
                  <input
                    value={f.host}
                    onChange={(e) => set('host', e.target.value)}
                    placeholder={hostOptional ? 'all interfaces' : '192.168.1.50'}
                    spellCheck={false}
                  />
                </Field>
                <Field label="Port" error={errors['address.port']}>
                  <input inputMode="numeric" value={f.port} onChange={(e) => set('port', e.target.value.replace(/\D/g, '').slice(0, 5))} />
                </Field>
                {f.type !== 'srt' && (
                  <Field label="Path" error={errors['address.path']} hint="Optional">
                    <input value={f.path} onChange={(e) => set('path', e.target.value)} placeholder={pathPlaceholder(f.type)} spellCheck={false} />
                  </Field>
                )}
              </div>
              {preview && (
                <p className="muted small url-preview">
                  Opens <code>{preview}</code>
                </p>
              )}
            </>
          )}
        </section>

        {f.type === 'srt' && (
          <section className="section">
            <h3>SRT</h3>
            <div className="srt-grid">
              <Field label="Mode" error={errors['srt.mode']} hint={MODE_HELP[f.srtMode]}>
                <select value={f.srtMode} onChange={(e) => set('srtMode', e.target.value as SrtMode)}>
                  {SRT_MODES.map((m) => (
                    <option key={m} value={m}>
                      {m[0]!.toUpperCase() + m.slice(1)}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Stream ID" error={errors['srt.streamId']} hint="Optional (max 512 characters).">
                <input value={f.streamId} onChange={(e) => set('streamId', e.target.value)} placeholder="#!::r=live/camera1" spellCheck={false} />
              </Field>
              <Field label="Passphrase" error={errors['srt.passphrase']} hint="10–79 characters. Leave empty for no encryption.">
                <input
                  type="password"
                  autoComplete="new-password"
                  value={f.passphrase}
                  disabled={f.removePassphrase}
                  onChange={(e) => set('passphrase', e.target.value)}
                  placeholder={hadPassphrase ? '•••••••• (unchanged)' : 'none'}
                />
                {hadPassphrase && (
                  <label className="inline-check">
                    <input type="checkbox" checked={f.removePassphrase} onChange={(e) => set('removePassphrase', e.target.checked)} />
                    Remove passphrase
                  </label>
                )}
              </Field>
              <Field label="Key length" error={errors['srt.pbkeylen']} hint={encrypted ? 'Must match the sender.' : 'Used only with a passphrase.'}>
                <select value={f.pbkeylen} disabled={!encrypted} onChange={(e) => set('pbkeylen', Number(e.target.value) as FormState['pbkeylen'])}>
                  <option value={0}>Default (AES-128)</option>
                  <option value={16}>AES-128 (16 bytes)</option>
                  <option value={24}>AES-192 (24 bytes)</option>
                  <option value={32}>AES-256 (32 bytes)</option>
                </select>
              </Field>
              <Field label="Latency (ms)" error={errors['srt.latencyMs']} hint="Optional; empty = SRT default (120 ms).">
                <input inputMode="numeric" value={f.latencyMs} onChange={(e) => set('latencyMs', e.target.value.replace(/\D/g, ''))} placeholder="120" />
              </Field>
            </div>
          </section>
        )}

        {f.type === 'webrtc' && (
          <section className="section">
            <h3>WebRTC (WHEP)</h3>
            <Field label="Bearer token" error={errors['webrtc.bearerToken']} hint="Optional; sent as Authorization: Bearer to the WHEP endpoint.">
              <input
                type="password"
                autoComplete="off"
                value={f.bearerToken}
                disabled={f.removeBearerToken}
                onChange={(e) => set('bearerToken', e.target.value)}
                placeholder={hadToken ? '•••••••• (unchanged)' : 'none'}
              />
              {hadToken && (
                <label className="inline-check">
                  <input type="checkbox" checked={f.removeBearerToken} onChange={(e) => set('removeBearerToken', e.target.checked)} />
                  Remove token
                </label>
              )}
            </Field>
          </section>
        )}

        {f.type === 'rtsp' && (
          <section className="section">
            <h3>RTSP</h3>
            <label className="inline-check">
              <input type="checkbox" checked={f.rtspTcp} onChange={(e) => set('rtspTcp', e.target.checked)} />
              Receive RTP over TCP (interleaved) instead of UDP: use this through firewalls or NAT
            </label>
          </section>
        )}

        {f.type === 'udp' && (
          <section className="section">
            <h3>UDP / RTP</h3>
            <Field
              label="Multicast interface"
              error={errors['udp.multicastInterface']}
              hint="Optional: IP address of the local network interface that joins the multicast group."
            >
              <input value={f.multicastInterface} onChange={(e) => set('multicastInterface', e.target.value)} placeholder="default" spellCheck={false} />
            </Field>
          </section>
        )}

        {formError && <div className="alert error">{formError}</div>}
        <footer className="dialog-foot">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={save.isPending}>
            {save.isPending ? 'Saving…' : source ? 'Save changes' : 'Add source'}
          </button>
        </footer>
      </form>
    </div>
  );
}

function hostLabel(f: FormState): string {
  if (f.type === 'srt' && f.srtMode === 'listener') return 'Listen on IP';
  if (f.type === 'udp') return 'Receive on IP / multicast group';
  return 'IP address or host name';
}

function urlHint(type: SourceType): string {
  switch (type) {
    case 'srt':
      return 'srt://host:port. Mode, passphrase and stream ID go in the SRT fields below, not in the URL.';
    case 'webrtc':
      return 'The WHEP endpoint of the sender (https:// or http://).';
    case 'rtmp':
      return 'rtmp:// or rtmps:// URL that OpenPlayer pulls (server/app/stream).';
    case 'rtsp':
      return 'rtsp:// or rtsps://; credentials may be included (rtsp://user:password@host/path).';
    case 'udp':
      return 'udp://group-or-ip:port for MPEG-TS, or rtp://… for MPEG-TS over RTP.';
    case 'hls':
      return 'URL of the HLS playlist (.m3u8).';
  }
}

function pathPlaceholder(type: SourceType): string {
  return type === 'rtmp' ? '/live/stream' : type === 'rtsp' ? '/stream1' : type === 'udp' ? '' : '/path';
}

function Field({ label, error, hint, children }: { label: string; error?: string; hint?: string; children: ReactNode }) {
  return (
    <div className={error ? 'field invalid' : 'field'}>
      <span>{label}</span>
      {children}
      {error ? <small className="error-text">{error}</small> : hint ? <small className="muted">{hint}</small> : null}
    </div>
  );
}

export function Segmented<T extends string>({ value, onChange, options }: { value: T; onChange(v: T): void; options: [T, string][] }) {
  return (
    <div className="segmented" role="radiogroup">
      {options.map(([v, label]) => (
        <button type="button" key={v} role="radio" aria-checked={value === v} className={value === v ? 'active' : ''} onClick={() => onChange(v)}>
          {label}
        </button>
      ))}
    </div>
  );
}

// Schemas and types shared by OpenPlayerManager (validation) and the web UI (forms, rendering).
import { z } from 'zod';

// ---------------------------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------------------------

/** admin: everything; operator: play/stop; viewer: watch only. */
export const ROLES = ['admin', 'operator', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

export const UsernameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9_.-]{2,31}$/, '3-32 characters: letters, digits, "_", "." or "-"');

export const PasswordSchema = z.string().min(10, 'at least 10 characters').max(256);

export const LoginSchema = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(256),
});
export type LoginInput = z.infer<typeof LoginSchema>;

export const CreateUserSchema = z.object({
  username: UsernameSchema,
  password: PasswordSchema,
  role: z.enum(ROLES).default('viewer'),
});
export type CreateUserInput = z.input<typeof CreateUserSchema>;

export const UpdateUserSchema = z.object({
  password: PasswordSchema.optional(),
  role: z.enum(ROLES).optional(),
  disabled: z.boolean().optional(),
});
export type UpdateUserInput = z.infer<typeof UpdateUserSchema>;

export const ChangePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(256),
  newPassword: PasswordSchema,
});

export interface UserView {
  id: string;
  username: string;
  role: Role;
  disabled: boolean;
  createdAt: string;
}

export interface MeResponse {
  user: UserView;
  csrfToken: string;
}

export const canControl = (role: Role): boolean => role === 'admin' || role === 'operator';
export const canConfigure = (role: Role): boolean => role === 'admin';

// ---------------------------------------------------------------------------------------------
// Live Sources
// ---------------------------------------------------------------------------------------------

export const SOURCE_TYPES = ['srt', 'webrtc', 'rtmp', 'rtsp', 'udp', 'hls'] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];

export const SOURCE_TYPE_LABELS: Record<SourceType, string> = {
  srt: 'SRT',
  webrtc: 'WebRTC (WHEP)',
  rtmp: 'RTMP',
  rtsp: 'RTSP',
  udp: 'UDP / RTP (MPEG-TS)',
  hls: 'HLS / HTTP',
};

/** URL schemes accepted per source type; the first one is used when building from host+port. */
export const SOURCE_SCHEMES: Record<SourceType, readonly string[]> = {
  srt: ['srt'],
  webrtc: ['https', 'http'],
  rtmp: ['rtmp', 'rtmps'],
  rtsp: ['rtsp', 'rtsps'],
  udp: ['udp', 'rtp'],
  hls: ['https', 'http'],
};

export const SRT_MODES = ['caller', 'listener', 'rendezvous'] as const;
export type SrtMode = (typeof SRT_MODES)[number];
export const PBKEYLENS = [0, 16, 24, 32] as const; // 0 = library default (AES-128)

export const MAX_PLAYING = 8;

export function urlScheme(url: string): string {
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(url);
  return m?.[1]?.toLowerCase() ?? '';
}

const HostSchema = z
  .string()
  .trim()
  .max(253)
  .refine((h) => h === '' || /^[A-Za-z0-9.\-:\[\]]+$/.test(h), 'invalid host name or IP address');

// Secrets on create/update: omitted = keep the stored one, null = remove, string = set.
export const PassphraseSchema = z
  .string()
  .min(10, 'SRT passphrases are 10 to 79 characters')
  .max(79, 'SRT passphrases are 10 to 79 characters');

export const SrtSettingsSchema = z.object({
  mode: z.enum(SRT_MODES).default('caller'),
  passphrase: PassphraseSchema.nullable().optional(),
  pbkeylen: z.union([z.literal(0), z.literal(16), z.literal(24), z.literal(32)]).default(0),
  streamId: z.string().max(512).default(''),
  latencyMs: z.number().int().min(0).max(60_000).default(0),
});
export type SrtSettingsInput = z.input<typeof SrtSettingsSchema>;

export const WebRtcSettingsSchema = z.object({
  bearerToken: z.string().min(1).max(4096).nullable().optional(),
});

export const RtspSettingsSchema = z.object({ tcp: z.boolean().default(false) });
export const UdpSettingsSchema = z.object({ multicastInterface: HostSchema.default('') });

/**
 * How the user addressed the source: a full URL, or host + port (+ path for URL-based protocols).
 * The manager turns both into one URL for the render worker (buildSourceUrl).
 */
export const AddressSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('url'),
    url: z.string().trim().min(1, 'required').max(2048),
  }),
  z.object({
    mode: z.literal('hostport'),
    host: HostSchema,
    port: z.number().int().min(1, 'required').max(65535),
    path: z.string().trim().max(1024).default(''),
  }),
]);
export type AddressInput = z.input<typeof AddressSchema>;

export const LiveSourceSchema = z
  .object({
    name: z.string().trim().min(1, 'required').max(100),
    type: z.enum(SOURCE_TYPES),
    address: AddressSchema,
    srt: SrtSettingsSchema.default({ mode: 'caller', pbkeylen: 0, streamId: '', latencyMs: 0 }),
    webrtc: WebRtcSettingsSchema.default({}),
    rtsp: RtspSettingsSchema.default({ tcp: false }),
    udp: UdpSettingsSchema.default({ multicastInterface: '' }),
  })
  .superRefine((s, ctx) => {
    const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: 'custom', path, message });
    const a = s.address;
    if (a.mode === 'url') {
      const scheme = urlScheme(a.url);
      if (!SOURCE_SCHEMES[s.type].includes(scheme)) {
        issue(['address', 'url'], `must start with ${SOURCE_SCHEMES[s.type].map((x) => `${x}://`).join(' or ')}`);
        return;
      }
      if (s.type === 'srt' && a.url.includes('?')) {
        issue(['address', 'url'], 'put SRT options (mode, passphrase, stream ID...) in the SRT settings, not in the URL');
      }
      if (!parseUrl(a.url)) issue(['address', 'url'], 'not a valid URL');
    } else {
      const hostOptional = (s.type === 'srt' && s.srt.mode === 'listener') || s.type === 'udp';
      if (!a.host && !hostOptional) issue(['address', 'host'], 'required');
      if (s.type === 'srt' && a.path) issue(['address', 'path'], 'SRT has no path; use the stream ID');
    }
  });
export type LiveSourceInput = z.input<typeof LiveSourceSchema>;
export type LiveSourceConfig = z.output<typeof LiveSourceSchema>;

function parseUrl(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/** The single URL a render worker opens (secrets are passed separately, never in the URL). */
export function buildSourceUrl(type: SourceType, address: z.output<typeof AddressSchema>): string {
  if (address.mode === 'url') return address.url;
  const scheme = SOURCE_SCHEMES[type][0]!;
  const host = address.host === '' ? (type === 'udp' ? '' : '0.0.0.0') : address.host;
  const h = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const path = address.path ? (address.path.startsWith('/') ? address.path : `/${address.path}`) : '';
  return `${scheme}://${type === 'udp' && h === '' ? '' : h}:${address.port}${path}`;
}

/** Parses a pasted URL back into host/port/path (used by the form to switch modes). */
export function splitSourceUrl(url: string): { host: string; port: number; path: string } | null {
  const u = parseUrl(url);
  if (!u) return null;
  const port = Number(u.port);
  if (!Number.isInteger(port) || port < 1) return null;
  return { host: u.hostname.replace(/^\[|\]$/g, ''), port, path: `${u.pathname === '/' ? '' : u.pathname}${u.search}` };
}

export const SOURCE_STATES = [
  'starting', // render process launching / warming up
  'standby', // ready: Play starts in well under a second
  'connecting',
  'playing',
  'reconnecting',
  'stopping',
  'error', // last Play failed; Play retries
  'restarting', // render process died; being relaunched
  'failed', // render process keeps crashing; Play retries
] as const;
export type SourceState = (typeof SOURCE_STATES)[number];

export type EngineName = 'gstreamer' | 'ffmpeg';

export interface SourceStatus {
  state: SourceState;
  message: string;
  restarts: number;
  pid: number | null;
  engine: EngineName | null;
  updatedAt: string;
}

export interface SourceStats {
  inputBitrateKbps: number;
  inputBytes: number;
  inputPacketsLost: number;
  inputPacketsRetransmitted: number;
  inputRttMs: number;
  videoCodec: string;
  width: number;
  height: number;
  fpsIn: number;
  framesDecoded: number;
  framesDropped: number;
  audioCodec: string;
  audioSampleRate: number;
  audioChannels: number;
  encoder: string;
  outputWidth: number;
  outputHeight: number;
  fpsOut: number;
  outputBitrateKbps: number;
  viewers: number;
  uptimeMs: number;
  reconnects: number;
  startupMs: number;
}

/** A Live Source as returned by the API: secrets are never sent back. */
export interface SourceView {
  id: string;
  name: string;
  type: SourceType;
  address: z.output<typeof AddressSchema>;
  url: string;
  srt: { mode: SrtMode; hasPassphrase: boolean; pbkeylen: 0 | 16 | 24 | 32; streamId: string; latencyMs: number };
  webrtc: { hasBearerToken: boolean };
  rtsp: { tcp: boolean };
  udp: { multicastInterface: string };
  slot: number;
  desiredState: 'playing' | 'stopped';
  status: SourceStatus;
  stats: SourceStats | null;
  createdAt: string;
  updatedAt: string;
}

export interface LogEntry {
  time: string;
  level: 'debug' | 'info' | 'warning' | 'error';
  message: string;
}

// ---------------------------------------------------------------------------------------------
// Global settings
// ---------------------------------------------------------------------------------------------

export const ENGINES = ['gstreamer', 'ffmpeg'] as const;

export const OutputSettingsSchema = z.object({
  maxWidth: z.number().int().min(160).max(3840).default(1280),
  maxHeight: z.number().int().min(90).max(2160).default(720),
  bitrateKbps: z.number().int().min(200).max(50_000).default(4000),
  gopMs: z.number().int().min(250).max(10_000).default(2000),
  encoder: z.string().trim().min(1).max(64).default('auto'),
  maxViewers: z.number().int().min(1).max(32).default(8),
});

export const SettingsSchema = z.object({
  engine: z.enum(ENGINES).default('gstreamer'),
  output: OutputSettingsSchema.default({
    maxWidth: 1280,
    maxHeight: 720,
    bitrateKbps: 4000,
    gopMs: 2000,
    encoder: 'auto',
    maxViewers: 8,
  }),
  network: z
    .object({
      // HTTPS port of the web interface and API. null = http.port of manager.json (set by the
      // installer). Applies when the service restarts.
      apiPort: z.number().int().min(1).max(65535).nullable().default(null),
      iceUdpPortBase: z.number().int().min(1024).max(65000).default(50000),
      // Restrict the addresses advertised to browsers (empty = all LAN interfaces).
      iceAddresses: z.array(HostSchema).max(16).default([]),
    })
    .default({ apiPort: null, iceUdpPortBase: 50000, iceAddresses: [] }),
  // Windows Firewall rules for the web interface and the video, applied when the service starts.
  security: z
    .object({
      firewall: z.boolean().default(true),
      firewallPublic: z.boolean().default(true),
    })
    .default({ firewall: true, firewallPublic: true }),
});
export type Settings = z.output<typeof SettingsSchema>;
export const UpdateSettingsSchema = z.object({
  engine: z.enum(ENGINES).optional(),
  output: OutputSettingsSchema.partial().optional(),
  network: z
    .object({
      apiPort: z.number().int().min(1).max(65535).nullable().optional(),
      iceUdpPortBase: z.number().int().min(1024).max(65000).optional(),
      iceAddresses: z.array(HostSchema).max(16).optional(),
    })
    .optional(),
  security: z
    .object({
      firewall: z.boolean().optional(),
      firewallPublic: z.boolean().optional(),
    })
    .optional(),
});

/** Settings that the running service only picks up when it restarts. */
export const RESTART_SETTINGS = ['apiPort', 'firewall'] as const;
export type RestartSetting = (typeof RESTART_SETTINGS)[number];
export type UpdateSettingsInput = z.input<typeof UpdateSettingsSchema>;

export interface SettingsView extends Settings {
  /** Read-only information about this installation. */
  info: {
    version: string;
    /** Port the web interface runs on now. */
    httpsPort: number;
    /** Port it will use after the next restart (network.apiPort, else manager.json). */
    apiPort: number;
    /** Saved settings the running service does not use yet. */
    restartPending: RestartSetting[];
    /** The manager runs under OpenPlayerService and can be restarted from the web interface. */
    restartAvailable: boolean;
    /** Problems found while starting, e.g. a port that was in use. */
    startupWarnings: string[];
    firewall: {
      /** The service manages the Windows Firewall rules (installed OpenPlayer only). */
      managed: boolean;
      /** Why applying the rules failed at the last start. */
      error: string | null;
    };
    hostname: string;
    addresses: string[];
    maxPlaying: number;
    maxSources: number;
    iceUdpPortCount: number;
    encoders: string[];
    certificate: { subject: string; notAfter: string; selfSigned: boolean } | null;
  };
}

// ---------------------------------------------------------------------------------------------
// WebSocket /api/events (every authenticated client receives every event)
// ---------------------------------------------------------------------------------------------

export type ServerMessage =
  | { type: 'status'; sourceId: string; status: SourceStatus; desiredState: 'playing' | 'stopped' }
  | { type: 'stats'; sourceId: string; stats: SourceStats }
  | { type: 'log'; sourceId: string; entry: LogEntry }
  | { type: 'logs'; sourceId: string; entries: LogEntry[] }
  | { type: 'sources_changed' }
  | { type: 'settings_changed' }
  | { type: 'error'; message: string };

export type ClientMessage =
  | { type: 'subscribe_logs'; sourceId: string }
  | { type: 'unsubscribe_logs'; sourceId: string };

export const ClientMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('subscribe_logs'), sourceId: z.string().max(64) }),
  z.object({ type: z.literal('unsubscribe_logs'), sourceId: z.string().max(64) }),
]);

export interface ApiError {
  error: string;
  issues?: { path: string; message: string }[];
}

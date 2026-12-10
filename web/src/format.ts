import { SOURCE_TYPE_LABELS, type SourceState, type SourceView } from '@openplayer/shared';

export const STATE_LABEL: Record<SourceState, string> = {
  starting: 'Starting',
  standby: 'Ready',
  connecting: 'Connecting',
  playing: 'Playing',
  reconnecting: 'Reconnecting',
  stopping: 'Stopping',
  error: 'Error',
  restarting: 'Restarting',
  failed: 'Failed',
};

export type Tone = 'neutral' | 'busy' | 'good' | 'warn' | 'bad';

export const STATE_TONE: Record<SourceState, Tone> = {
  starting: 'busy',
  standby: 'neutral',
  connecting: 'busy',
  playing: 'good',
  reconnecting: 'warn',
  stopping: 'busy',
  error: 'bad',
  restarting: 'warn',
  failed: 'bad',
};

/** States in which a tile is shown and a WHEP session makes sense. */
export const isLive = (s: SourceView): boolean => s.desiredState === 'playing' || ['connecting', 'playing', 'reconnecting'].includes(s.status.state);

export function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
}

export function formatBitrate(kbps: number): string {
  return kbps >= 1000 ? `${(kbps / 1000).toFixed(2)} Mbit/s` : `${Math.round(kbps)} kbit/s`;
}

export function typeLabel(s: SourceView): string {
  return SOURCE_TYPE_LABELS[s.type];
}

/** One-line description of where a source comes from (no secrets). */
export function sourceSummary(s: SourceView): string {
  const parts = [s.url];
  if (s.type === 'srt') {
    parts.push(s.srt.mode);
    if (s.srt.hasPassphrase) parts.push(s.srt.pbkeylen ? `AES-${s.srt.pbkeylen * 8}` : 'encrypted');
    if (s.srt.streamId) parts.push(`id ${s.srt.streamId}`);
  } else if (s.type === 'rtsp') {
    parts.push(s.rtsp.tcp ? 'TCP' : 'UDP');
  } else if (s.type === 'webrtc' && s.webrtc.hasBearerToken) {
    parts.push('token');
  }
  return parts.join(' · ');
}

export const ENCODER_LABELS: Record<string, string> = {
  nvd3d11h264enc: 'NVIDIA NVENC',
  h264_nvenc: 'NVIDIA NVENC',
  qsvh264enc: 'Intel Quick Sync',
  h264_qsv: 'Intel Quick Sync',
  amfh264enc: 'AMD AMF',
  h264_amf: 'AMD AMF',
  mfh264enc: 'Media Foundation',
  h264_mf: 'Media Foundation',
  x264enc: 'x264 (CPU)',
  libx264: 'x264 (CPU)',
  openh264enc: 'OpenH264 (CPU)',
};

export const encoderLabel = (e: string): string => ENCODER_LABELS[e] ?? e;

import { useRef, useState } from 'react';
import type { SourceView } from '@openplayer/shared';
import { STATE_LABEL, STATE_TONE, encoderLabel, formatBitrate, formatDuration } from '../format.ts';
import { useWhep } from '../whep.ts';

interface Props {
  source: SourceView;
  canControl: boolean;
  onStop(): void;
  stopping: boolean;
}

/** One playback window: WebRTC video, state, mute / fullscreen / stats, and Stop for operators. */
export function VideoTile({ source, canControl, onStop, stopping }: Props) {
  const video = useRef<HTMLVideoElement>(null);
  const tile = useRef<HTMLDivElement>(null);
  const [muted, setMuted] = useState(true);
  const [showStats, setShowStats] = useState(false);
  const serverPlaying = source.status.state === 'playing';
  const whep = useWhep(source.id, serverPlaying, video);
  const tone = STATE_TONE[source.status.state];
  const showVideo = serverPlaying && whep.state === 'connected';

  let overlay: string | null = null;
  if (!serverPlaying) {
    overlay =
      source.status.state === 'reconnecting'
        ? `Reconnecting to the source… ${source.status.message}`
        : source.status.state === 'error' || source.status.state === 'failed'
          ? source.status.message || STATE_LABEL[source.status.state]
          : `${STATE_LABEL[source.status.state]}…`;
  } else if (whep.state !== 'connected') {
    overlay = whep.state === 'retrying' ? `Reconnecting video… ${whep.error ?? ''}` : 'Opening video…';
  }

  function toggleFullscreen() {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void tile.current?.requestFullscreen();
  }

  function toggleMute() {
    const v = video.current;
    if (!v) return;
    v.muted = !muted;
    setMuted(!muted);
    if (!v.muted) void v.play().catch(() => undefined);
  }

  const s = source.stats;
  const p = whep.stats;
  return (
    <div className={`tile tone-${tone}`} ref={tile} onDoubleClick={toggleFullscreen}>
      <video ref={video} className={showVideo ? 'tile-video' : 'tile-video hidden'} autoPlay playsInline muted={muted} />
      {overlay && (
        <div className="tile-overlay">
          {(source.status.state === 'connecting' || source.status.state === 'starting' || whep.state === 'connecting') && (
            <span className="spinner" aria-hidden />
          )}
          <span>{overlay}</span>
        </div>
      )}
      <div className="tile-bar">
        <span className={`badge tone-${tone}`}>
          <span className="dot" />
          {STATE_LABEL[source.status.state]}
        </span>
        <span className="tile-name" title={source.name}>
          {source.name}
        </span>
        <div className="tile-actions">
          <button className="tile-btn" onClick={toggleMute} title={muted ? 'Unmute' : 'Mute'} aria-label={muted ? 'Unmute' : 'Mute'}>
            {muted ? <IconMuted /> : <IconSound />}
          </button>
          <button
            className={showStats ? 'tile-btn active' : 'tile-btn'}
            onClick={() => setShowStats(!showStats)}
            title="Statistics"
            aria-label="Statistics"
          >
            <IconInfo />
          </button>
          <button className="tile-btn" onClick={toggleFullscreen} title="Fullscreen" aria-label="Fullscreen">
            <IconFullscreen />
          </button>
          {canControl && (
            <button className="tile-btn stop" onClick={onStop} disabled={stopping} title="Stop" aria-label="Stop">
              <IconStop />
            </button>
          )}
        </div>
      </div>
      {showStats && (
        <div className="tile-stats">
          {s ? (
            <>
              <Row k="Input" v={`${s.videoCodec || '—'} ${s.width}×${s.height} · ${s.fpsIn.toFixed(1)} fps · ${formatBitrate(s.inputBitrateKbps)}`} />
              {source.type === 'srt' && (
                <Row k="SRT" v={`RTT ${s.inputRttMs.toFixed(1)} ms · lost ${s.inputPacketsLost} · retrans ${s.inputPacketsRetransmitted}`} />
              )}
              <Row
                k="Audio"
                v={s.audioCodec ? `${s.audioCodec} ${s.audioSampleRate ? `${s.audioSampleRate / 1000} kHz` : ''} ${s.audioChannels ? `${s.audioChannels} ch` : ''}` : 'none'}
              />
              <Row k="Encoder" v={`${encoderLabel(s.encoder)} · ${s.outputWidth}×${s.outputHeight} · ${s.fpsOut.toFixed(1)} fps · ${formatBitrate(s.outputBitrateKbps)}`} />
              <Row k="Decode" v={`${s.framesDecoded} frames · ${s.framesDropped} dropped`} />
              <Row k="Session" v={`${formatDuration(s.uptimeMs)} · start ${s.startupMs} ms · ${s.reconnects} reconnects · ${s.viewers} viewers`} />
            </>
          ) : (
            <Row k="Player" v="no statistics yet" />
          )}
          {p && (
            <Row
              k="Browser"
              v={`${p.width}×${p.height} · ${p.fps.toFixed(0)} fps · buffer ${p.jitterBufferMs.toFixed(0)} ms${p.rttMs !== null ? ` · RTT ${p.rttMs.toFixed(0)} ms` : ''} · lost ${p.packetsLost} · dropped ${p.framesDropped}${p.decoder ? ` · ${p.decoder}` : ''}`}
            />
          )}
          <Row k="Engine" v={source.status.engine ?? '—'} />
        </div>
      )}
    </div>
  );
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="stat-row">
      <span>{k}</span>
      <span>{v}</span>
    </div>
  );
}

const svg = { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' } as const;
const IconMuted = () => (
  <svg {...svg}>
    <path d="M11 5 6 9H2v6h4l5 4z" />
    <path d="m23 9-6 6M17 9l6 6" />
  </svg>
);
const IconSound = () => (
  <svg {...svg}>
    <path d="M11 5 6 9H2v6h4l5 4z" />
    <path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14" />
  </svg>
);
const IconInfo = () => (
  <svg {...svg}>
    <circle cx="12" cy="12" r="10" />
    <path d="M12 16v-4M12 8h.01" />
  </svg>
);
const IconFullscreen = () => (
  <svg {...svg}>
    <path d="M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3M16 21h3a2 2 0 0 0 2-2v-3" />
  </svg>
);
const IconStop = () => (
  <svg {...svg}>
    <rect x="6" y="6" width="12" height="12" rx="1.5" fill="currentColor" />
  </svg>
);

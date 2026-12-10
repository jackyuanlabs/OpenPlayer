import { useEffect, useRef, useState } from 'react';
import { getCsrfToken } from './api.ts';

export type WhepState = 'idle' | 'connecting' | 'connected' | 'retrying' | 'error';

export interface PlaybackStats {
  fps: number;
  width: number;
  height: number;
  bitrateKbps: number;
  jitterBufferMs: number;
  packetsLost: number;
  framesDropped: number;
  rttMs: number | null;
  decoder: string;
}

interface Session {
  pc: RTCPeerConnection;
  resource: string | null;
  closed: boolean;
}

/**
 * Plays one Live Source over WHEP (RFC 9725) into a <video>: recvonly H.264 + Opus, lowest
 * possible jitter buffer. Reconnects with backoff while `active`, and tears down when it turns off.
 */
export function useWhep(sourceId: string, active: boolean, video: React.RefObject<HTMLVideoElement | null>) {
  const [state, setState] = useState<WhepState>('idle');
  const [error, setError] = useState<string | null>(null);
  const [stats, setStats] = useState<PlaybackStats | null>(null);
  const session = useRef<Session | null>(null);

  useEffect(() => {
    if (!active) {
      setState('idle');
      setStats(null);
      return;
    }
    let cancelled = false;
    let attempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let statsTimer: ReturnType<typeof setInterval> | null = null;

    const teardown = () => {
      const s = session.current;
      session.current = null;
      if (statsTimer) clearInterval(statsTimer);
      statsTimer = null;
      if (!s || s.closed) return;
      s.closed = true;
      s.pc.close();
      if (s.resource) {
        // keepalive: the DELETE must survive a page unload.
        void fetch(s.resource, { method: 'DELETE', headers: { 'x-csrf-token': getCsrfToken() }, keepalive: true }).catch(() => undefined);
      }
    };

    const retry = (message: string) => {
      teardown();
      if (cancelled) return;
      setError(message);
      setState('retrying');
      const delay = Math.min(10_000, 500 * 2 ** attempt++);
      retryTimer = setTimeout(() => void connect(), delay);
    };

    const connect = async () => {
      if (cancelled) return;
      setState(attempt === 0 ? 'connecting' : 'retrying');
      const pc = new RTCPeerConnection({ bundlePolicy: 'max-bundle' });
      const s: Session = { pc, resource: null, closed: false };
      session.current = s;
      const videoTx = pc.addTransceiver('video', { direction: 'recvonly' });
      pc.addTransceiver('audio', { direction: 'recvonly' });
      preferH264(videoTx);
      const stream = new MediaStream();
      pc.ontrack = (ev) => {
        // Live view: play as soon as possible instead of smoothing network jitter.
        const r = ev.receiver as unknown as { jitterBufferTarget?: number | null; playoutDelayHint?: number };
        try {
          if ('jitterBufferTarget' in r) r.jitterBufferTarget = 0;
          else r.playoutDelayHint = 0; // older Chromium
        } catch {
          /* not supported */
        }
        stream.addTrack(ev.track);
        if (video.current && video.current.srcObject !== stream) {
          video.current.srcObject = stream;
          void video.current.play().catch(() => undefined);
        }
      };
      pc.onconnectionstatechange = () => {
        if (s.closed) return;
        if (pc.connectionState === 'connected') {
          attempt = 0;
          setError(null);
          setState('connected');
        } else if (pc.connectionState === 'failed') {
          retry('connection to the player lost');
        } else if (pc.connectionState === 'disconnected') {
          // Give ICE a moment to recover before starting over.
          setTimeout(() => {
            if (!s.closed && pc.connectionState === 'disconnected') retry('connection to the player lost');
          }, 3000);
        }
      };

      try {
        await pc.setLocalDescription(await pc.createOffer());
        await waitForCandidates(pc, 700);
        const res = await fetch(`/api/sources/${encodeURIComponent(sourceId)}/whep`, {
          method: 'POST',
          headers: { 'content-type': 'application/sdp', 'x-csrf-token': getCsrfToken() },
          body: pc.localDescription!.sdp,
        });
        if (s.closed) return;
        if (res.status !== 201) {
          const text = await res.text();
          let message = `HTTP ${res.status}`;
          try {
            message = (JSON.parse(text) as { error?: string }).error ?? message;
          } catch {
            /* plain text */
          }
          retry(message);
          return;
        }
        s.resource = res.headers.get('location');
        await pc.setRemoteDescription({ type: 'answer', sdp: await res.text() });
        statsTimer = setInterval(() => void sample(pc).then((st) => !s.closed && setStats(st)), 1000);
      } catch (e) {
        if (!s.closed) retry(e instanceof Error ? e.message : String(e));
      }
    };

    void connect();
    const onUnload = () => teardown();
    window.addEventListener('pagehide', onUnload);
    return () => {
      cancelled = true;
      window.removeEventListener('pagehide', onUnload);
      if (retryTimer) clearTimeout(retryTimer);
      teardown();
      if (video.current) video.current.srcObject = null;
    };
  }, [sourceId, active, video]);

  return { state, error, stats };
}

function preferH264(tx: RTCRtpTransceiver) {
  const caps = typeof RTCRtpReceiver.getCapabilities === 'function' ? RTCRtpReceiver.getCapabilities('video') : null;
  if (!caps || typeof tx.setCodecPreferences !== 'function') return;
  // packetization-mode=1 first: that is what the player sends.
  const h264 = caps.codecs.filter((c) => c.mimeType.toLowerCase() === 'video/h264');
  const rank = (c: RTCRtpCodec) =>
    (c.sdpFmtpLine?.includes('packetization-mode=1') ? 0 : 2) + (c.sdpFmtpLine?.includes('42e01f') ? 0 : 1);
  h264.sort((a, b) => rank(a) - rank(b));
  const rest = caps.codecs.filter((c) => !['video/h264', 'video/vp8', 'video/vp9', 'video/av1', 'video/h265'].includes(c.mimeType.toLowerCase()));
  if (h264.length) tx.setCodecPreferences([...h264, ...rest]);
}

function waitForCandidates(pc: RTCPeerConnection, maxMs: number): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      pc.removeEventListener('icegatheringstatechange', check);
      clearTimeout(timer);
      resolve();
    };
    const check = () => pc.iceGatheringState === 'complete' && done();
    const timer = setTimeout(done, maxMs);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

const previous = new WeakMap<RTCPeerConnection, { bytes: number; time: number; jbDelay: number; jbCount: number }>();

async function sample(pc: RTCPeerConnection): Promise<PlaybackStats | null> {
  const report = await pc.getStats();
  let st: PlaybackStats | null = null;
  let rtt: number | null = null;
  report.forEach((r) => {
    if (r.type === 'inbound-rtp' && r.kind === 'video') {
      // Rates over the last interval (the counters are cumulative).
      const prev = previous.get(pc);
      const now = r.timestamp as number;
      const bytes = (r.bytesReceived as number) ?? 0;
      const jbDelay = (r.jitterBufferDelay as number) ?? 0;
      const jbCount = (r.jitterBufferEmittedCount as number) ?? 0;
      const kbps = prev && now > prev.time ? ((bytes - prev.bytes) * 8) / (now - prev.time) : 0;
      const dCount = prev ? jbCount - prev.jbCount : jbCount;
      const jb = dCount > 0 ? ((jbDelay - (prev?.jbDelay ?? 0)) / dCount) * 1000 : 0;
      previous.set(pc, { bytes, time: now, jbDelay, jbCount });
      st = {
        fps: r.framesPerSecond ?? 0,
        width: r.frameWidth ?? 0,
        height: r.frameHeight ?? 0,
        bitrateKbps: kbps,
        jitterBufferMs: jb,
        packetsLost: r.packetsLost ?? 0,
        framesDropped: r.framesDropped ?? 0,
        rttMs: null,
        decoder: r.decoderImplementation ?? '',
      };
    } else if (r.type === 'candidate-pair' && r.nominated && r.currentRoundTripTime !== undefined) {
      rtt = r.currentRoundTripTime * 1000;
    }
  });
  if (st) (st as PlaybackStats).rttMs = rtt;
  return st;
}

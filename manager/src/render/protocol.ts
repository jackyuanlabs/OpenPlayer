// TypeScript view of proto/openplayer/v1/render.proto as produced by @grpc/proto-loader with
// PROTO_LOADER_OPTIONS (camelCase fields, enums as strings, 64-bit ints as numbers, oneof
// discriminators). Keep in sync with the .proto file (test/protocol.test.ts checks the shape).
import path from 'node:path';

export const PROTO_LOADER_OPTIONS = {
  keepCase: false,
  longs: Number,
  enums: String,
  defaults: true,
  oneofs: true,
} as const;

export const RENDER_PROTO_FILE = 'openplayer/v1/render.proto';
export const renderProtoPath = (protoDir: string): string => path.join(protoDir, RENDER_PROTO_FILE);

export type ProtoEngine = 'ENGINE_UNSPECIFIED' | 'ENGINE_GSTREAMER' | 'ENGINE_FFMPEG';
export type ProtoRenderState =
  | 'RENDER_STATE_UNSPECIFIED'
  | 'RENDER_STATE_INITIALIZING'
  | 'RENDER_STATE_STANDBY'
  | 'RENDER_STATE_CONNECTING'
  | 'RENDER_STATE_PLAYING'
  | 'RENDER_STATE_RECONNECTING'
  | 'RENDER_STATE_STOPPING'
  | 'RENDER_STATE_ERROR';
export type ProtoSourceType =
  | 'SOURCE_TYPE_UNSPECIFIED'
  | 'SOURCE_TYPE_SRT'
  | 'SOURCE_TYPE_WEBRTC'
  | 'SOURCE_TYPE_RTMP'
  | 'SOURCE_TYPE_RTSP'
  | 'SOURCE_TYPE_UDP'
  | 'SOURCE_TYPE_HLS';
export type ProtoSrtMode = 'SRT_MODE_UNSPECIFIED' | 'SRT_MODE_CALLER' | 'SRT_MODE_LISTENER' | 'SRT_MODE_RENDEZVOUS';
export type ProtoLogLevel =
  | 'LOG_LEVEL_UNSPECIFIED'
  | 'LOG_LEVEL_DEBUG'
  | 'LOG_LEVEL_INFO'
  | 'LOG_LEVEL_WARNING'
  | 'LOG_LEVEL_ERROR';

export interface ProtoLiveSource {
  id: string;
  name: string;
  type: ProtoSourceType;
  url: string;
  srt: { mode: ProtoSrtMode; passphrase: string; pbkeylen: number; streamId: string; latencyMs: number };
  webrtc: { bearerToken: string };
  rtsp: { tcp: boolean };
  udp: { multicastInterface: string };
}

export interface ProtoOutputSettings {
  maxWidth: number;
  maxHeight: number;
  bitrateKbps: number;
  gopMs: number;
  encoder: string;
  maxViewers: number;
}

export interface ProtoRenderStats {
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

export interface Hello {
  workerId: string;
  token: string;
  pid: number;
  version: string;
  engine: ProtoEngine;
  encoders: string[];
}
export interface Heartbeat {
  seq: number;
  sentUnixMs: number;
  state: ProtoRenderState;
  lastPipelineTickUnixMs: number;
}
export interface StateChange {
  state: ProtoRenderState;
  message: string;
}
export interface WhepAnswer {
  requestId: string;
  sessionId: string;
  sdp: string;
  error: string;
}

export type RenderEvent =
  | { event: 'hello'; hello: Hello }
  | { event: 'heartbeat'; heartbeat: Heartbeat }
  | { event: 'state'; state: StateChange }
  | { event: 'stats'; stats: { stats: ProtoRenderStats } }
  | { event: 'log'; log: { level: ProtoLogLevel; message: string; unixMs: number } }
  | { event: 'whepAnswer'; whepAnswer: WhepAnswer };

export interface Configure {
  source: ProtoLiveSource;
  output: ProtoOutputSettings;
  heartbeatIntervalMs: number;
  iceUdpPort: number;
  iceAddresses: string[];
}

/** Outgoing commands: exactly one field set (proto-loader picks the oneof from the key). */
export type ManagerCommand =
  | { configure: Configure }
  | { play: Record<string, never> }
  | { stop: { reason: string } }
  | { whepOffer: { requestId: string; sdp: string } }
  | { whepDelete: { sessionId: string } }
  | { shutdown: { reason: string } };

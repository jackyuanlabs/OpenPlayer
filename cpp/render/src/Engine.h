#pragma once
// A playback engine: ingest -> decode -> scale -> low-latency H.264 + Opus encode. The encoded
// access units go to the WebRTC output, which fans them out to every connected browser.
//
// Two implementations: GstEngine (GStreamer, default) and FfEngine (FFmpeg libraries). Exactly one
// lives in a render process; it is chosen by the manager (--engine) for the process lifetime.

#include <atomic>
#include <cstdint>
#include <filesystem>
#include <functional>
#include <memory>
#include <string>
#include <vector>

#include "openplayer/v1/render.pb.h"

namespace openplayer::render {

struct EngineCallbacks {
    // One H.264 access unit, Annex-B (start codes), SPS/PPS in front of every IDR.
    std::function<void(const uint8_t* data, size_t size, int64_t ptsUs, bool keyframe)> onVideo;
    // One Opus packet (20 ms, 48 kHz stereo).
    std::function<void(const uint8_t* data, size_t size, int64_t ptsUs)> onAudio;
    // The pipeline failed or the source ended; the player decides whether to reconnect.
    std::function<void(const std::string& message)> onError;
    // Diagnostics forwarded to the manager (shown in the web UI log panel).
    std::function<void(v1::LogLevel level, const std::string& message)> onLog;
};

class Engine {
public:
    virtual ~Engine() = default;

    virtual const char* name() const = 0;
    virtual v1::Engine kind() const = 0;

    // Runs once at process start, before the manager handshake: loads libraries, builds the plugin
    // registry, creates hardware device contexts and probes the encoders. Makes Play fast.
    virtual void warmUp() = 0;

    // H.264 encoders usable on this machine, best first (valid after warmUp()).
    virtual std::vector<std::string> encoders() const = 0;

    // Starts the pipeline asynchronously; returns immediately. Errors arrive via onError.
    virtual void start(const v1::LiveSource& source, const v1::OutputSettings& output, EngineCallbacks callbacks) = 0;

    // Stops and tears the pipeline down. Blocks until no callback runs any more.
    virtual void stop() = 0;

    // Next encoded video frame must be an IDR (new viewer, PLI).
    virtual void forceKeyframe() = 0;

    // Input/decode statistics (the player adds output statistics).
    virtual void fillStats(v1::RenderStats& stats) = 0;

    // Advanced by the pipeline's own loop while running; see Heartbeat.last_pipeline_tick_unix_ms.
    virtual int64_t lastTickUnixMs() const = 0;
};

struct EngineEnvironment {
    std::filesystem::path exeDir;   // OpenPlayerRender.exe folder (runtime DLLs, gstreamer\ runtime)
    std::filesystem::path dataDir;  // writable (plugin registry cache)
};

std::unique_ptr<Engine> createGstEngine(const EngineEnvironment& env);
std::unique_ptr<Engine> createFfEngine(const EngineEnvironment& env);

}  // namespace openplayer::render

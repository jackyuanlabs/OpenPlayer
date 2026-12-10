#pragma once
// The render worker's control loop: applies manager commands, drives the engine through
// STANDBY -> CONNECTING -> PLAYING (-> RECONNECTING), serves WHEP offers and reports heartbeats,
// state changes, statistics and log lines.

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <deque>
#include <functional>
#include <list>
#include <memory>
#include <mutex>
#include <thread>

#include "ControlClient.h"
#include "Engine.h"
#include "webrtc/WebRtcOutput.h"

namespace openplayer::render {

class Player {
public:
    Player(std::unique_ptr<Engine> engine, ControlClient& control);
    ~Player();

    // Runs until Shutdown or until the manager connection is lost. Returns the process exit code.
    int run(const v1::Configure& initial);

    // Debug aid for watchdog tests: stop sending heartbeats after this many.
    void setStopHeartbeatsAfter(uint64_t n) { stopHeartbeatsAfter_ = n; }

private:
    using Clock = std::chrono::steady_clock;

    void post(std::function<void()> task);
    void onCommand(const v1::ManagerCommand& cmd);
    void applyConfigure(const v1::Configure& cfg);
    void play();
    void stop(const std::string& reason);
    void startEngine();
    void onEngineError(const std::string& message);
    void setState(v1::RenderState state, const std::string& message = {});
    void sendHeartbeat();
    void sendStats();
    void log(v1::LogLevel level, const std::string& message);
    void handleWhepOffer(const v1::WhepOffer& offer);
    void reapWhepThreads();

    std::unique_ptr<Engine> engine_;
    ControlClient& control_;
    WebRtcOutput output_;

    // loop
    std::mutex mutex_;
    std::condition_variable cv_;
    std::deque<std::function<void()>> tasks_;
    bool quit_ = false;
    int exitCode_ = 0;

    // state (loop thread)
    v1::Configure config_;
    std::atomic<v1::RenderState> state_{v1::RENDER_STATE_STANDBY};
    bool wantPlaying_ = false;
    std::atomic<bool> engineRunning_{false};
    uint64_t engineGeneration_ = 0;  // ignores late callbacks of a stopped pipeline
    Clock::time_point reconnectAt_ = Clock::time_point::max();
    int reconnectAttempt_ = 0;
    std::chrono::milliseconds heartbeatInterval_{1000};
    Clock::time_point nextHeartbeat_{};
    Clock::time_point nextStats_{};
    uint64_t heartbeatSeq_ = 0;
    uint64_t stopHeartbeatsAfter_ = 0;

    // statistics (engine threads write atomics)
    Clock::time_point playStartedAt_{};
    Clock::time_point lastStatsAt_{};
    std::atomic<int64_t> startupMs_{-1};
    std::atomic<uint64_t> framesOut_{0};
    std::atomic<uint64_t> bytesOut_{0};
    uint64_t lastFramesOut_ = 0, lastBytesOut_ = 0;
    double fpsOut_ = 0, kbpsOut_ = 0;
    uint32_t reconnects_ = 0;

    struct WhepThread {
        std::thread thread;
        std::shared_ptr<std::atomic<bool>> done;
    };
    std::list<WhepThread> whepThreads_;
};

}  // namespace openplayer::render

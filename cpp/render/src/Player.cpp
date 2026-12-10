#include "Player.h"

#include <algorithm>

#include <spdlog/spdlog.h>

#include "SourceOptions.h"
#include "openplayer/Util.h"

namespace openplayer::render {

namespace {

constexpr std::chrono::milliseconds kStatsInterval{1000};

std::chrono::milliseconds reconnectDelay(int attempt) {
    // 0.5 s, 1 s, 2 s, 4 s, then every 5 s.
    const int ms = std::min(500 << std::min(attempt, 4), 5000);
    return std::chrono::milliseconds(ms);
}

bool sameSource(const v1::LiveSource& a, const v1::LiveSource& b) { return a.SerializeAsString() == b.SerializeAsString(); }
bool sameOutput(const v1::OutputSettings& a, const v1::OutputSettings& b) { return a.SerializeAsString() == b.SerializeAsString(); }

}  // namespace

Player::Player(std::unique_ptr<Engine> engine, ControlClient& control)
    : engine_(std::move(engine)), control_(control), output_([this] {
          // Called from libdatachannel threads (new viewer, PLI); the engine method is thread-safe.
          if (engineRunning_) engine_->forceKeyframe();
      }) {}

Player::~Player() {
    for (auto& t : whepThreads_) {
        if (t.thread.joinable()) t.thread.join();
    }
}

void Player::post(std::function<void()> task) {
    {
        std::lock_guard lock(mutex_);
        tasks_.push_back(std::move(task));
    }
    cv_.notify_one();
}

int Player::run(const v1::Configure& initial) {
    applyConfigure(initial);
    setState(v1::RENDER_STATE_STANDBY);
    nextHeartbeat_ = Clock::now();
    control_.startReader([this](const v1::ManagerCommand& cmd) { onCommand(cmd); },
                         [this] {
                             post([this] {
                                 spdlog::error("lost the connection to the manager; exiting");
                                 exitCode_ = 3;
                                 quit_ = true;
                             });
                         });

    std::unique_lock lock(mutex_);
    while (!quit_) {
        const auto now = Clock::now();
        auto wake = std::min(nextHeartbeat_, reconnectAt_);
        if (state_ == v1::RENDER_STATE_PLAYING || state_ == v1::RENDER_STATE_CONNECTING ||
            state_ == v1::RENDER_STATE_RECONNECTING) {
            wake = std::min(wake, nextStats_);
        }
        if (tasks_.empty() && wake > now) cv_.wait_until(lock, wake);
        while (!tasks_.empty()) {
            auto task = std::move(tasks_.front());
            tasks_.pop_front();
            lock.unlock();
            task();
            lock.lock();
        }
        if (quit_) break;
        lock.unlock();
        const auto t = Clock::now();
        if (t >= reconnectAt_) {
            reconnectAt_ = Clock::time_point::max();
            if (wantPlaying_) startEngine();
        }
        if (t >= nextHeartbeat_) {
            sendHeartbeat();
            nextHeartbeat_ = t + heartbeatInterval_;
        }
        if (t >= nextStats_ && wantPlaying_) {
            sendStats();
            nextStats_ = t + kStatsInterval;
        }
        reapWhepThreads();
        lock.lock();
    }
    lock.unlock();

    if (engineRunning_) {
        engine_->stop();
        engineRunning_ = false;
    }
    output_.closeAll();
    for (auto& t : whepThreads_) {
        if (t.thread.joinable()) t.thread.join();
    }
    whepThreads_.clear();
    return exitCode_;
}

void Player::onCommand(const v1::ManagerCommand& cmd) {
    switch (cmd.command_case()) {
        case v1::ManagerCommand::kConfigure:
            post([this, c = cmd.configure()] { applyConfigure(c); });
            break;
        case v1::ManagerCommand::kPlay:
            post([this] { play(); });
            break;
        case v1::ManagerCommand::kStop:
            post([this, reason = cmd.stop().reason()] { stop(reason); });
            break;
        case v1::ManagerCommand::kWhepOffer:
            handleWhepOffer(cmd.whep_offer());  // blocking work runs on its own thread
            break;
        case v1::ManagerCommand::kWhepDelete:
            output_.removeSession(cmd.whep_delete().session_id());
            break;
        case v1::ManagerCommand::kShutdown:
            post([this, reason = cmd.shutdown().reason()] {
                spdlog::info("shutdown requested{}", reason.empty() ? "" : ": " + reason);
                stop("shutdown");
                exitCode_ = 0;
                std::lock_guard lock(mutex_);
                quit_ = true;
            });
            break;
        default:
            break;
    }
}

void Player::applyConfigure(const v1::Configure& cfg) {
    const bool sourceChanged = !sameSource(config_.source(), cfg.source());
    const bool outputChanged = !sameOutput(config_.output(), cfg.output());
    config_ = cfg;
    if (cfg.heartbeat_interval_ms() > 0) heartbeatInterval_ = std::chrono::milliseconds(cfg.heartbeat_interval_ms());

    WebRtcOutput::Options o;
    o.udpPort = static_cast<uint16_t>(cfg.ice_udp_port());
    o.iceAddresses.assign(cfg.ice_addresses().begin(), cfg.ice_addresses().end());
    o.maxViewers = cfg.output().max_viewers() ? cfg.output().max_viewers() : 8;
    output_.configure(o);

    if (const std::string err = validateSource(cfg.source()); !err.empty()) {
        log(v1::LOG_LEVEL_WARNING, "source configuration: " + err);
    }
    if (wantPlaying_ && (sourceChanged || outputChanged)) {
        spdlog::info("configuration changed while playing; restarting the pipeline");
        startEngine();
    }
}

void Player::play() {
    if (wantPlaying_ && state_ != v1::RENDER_STATE_ERROR) return;  // idempotent
    if (const std::string err = validateSource(config_.source()); !err.empty()) {
        wantPlaying_ = false;
        setState(v1::RENDER_STATE_ERROR, err);
        return;
    }
    wantPlaying_ = true;
    reconnects_ = 0;
    reconnectAttempt_ = 0;
    startupMs_ = -1;
    playStartedAt_ = Clock::now();
    lastStatsAt_ = playStartedAt_;
    framesOut_ = 0;
    bytesOut_ = 0;
    lastFramesOut_ = lastBytesOut_ = 0;
    fpsOut_ = kbpsOut_ = 0;
    nextStats_ = Clock::now() + kStatsInterval;
    startEngine();
}

void Player::stop(const std::string& reason) {
    const bool wasActive = wantPlaying_ || engineRunning_;
    wantPlaying_ = false;
    reconnectAt_ = Clock::time_point::max();
    if (engineRunning_) {
        setState(v1::RENDER_STATE_STOPPING, reason);
        engine_->stop();
        engineRunning_ = false;
    }
    output_.closeAll();
    if (wasActive || state_ != v1::RENDER_STATE_STANDBY) setState(v1::RENDER_STATE_STANDBY, reason);
}

void Player::startEngine() {
    if (engineRunning_) {
        engine_->stop();
        engineRunning_ = false;
    }
    setState(reconnectAttempt_ == 0 ? v1::RENDER_STATE_CONNECTING : v1::RENDER_STATE_RECONNECTING);
    const uint64_t generation = ++engineGeneration_;
    EngineCallbacks cb;
    cb.onVideo = [this, generation](const uint8_t* data, size_t size, int64_t ptsUs, bool key) {
        if (framesOut_.fetch_add(1) == 0 || state_ != v1::RENDER_STATE_PLAYING) {
            post([this, generation] {
                if (generation != engineGeneration_ || !engineRunning_ || !wantPlaying_ ||
                    state_ == v1::RENDER_STATE_PLAYING) {
                    return;
                }
                if (startupMs_ < 0) {
                    startupMs_ = std::chrono::duration_cast<std::chrono::milliseconds>(Clock::now() - playStartedAt_).count();
                    spdlog::info("first frame after {} ms", startupMs_.load());
                }
                reconnectAttempt_ = 0;
                setState(v1::RENDER_STATE_PLAYING);
            });
        }
        bytesOut_ += size;
        output_.sendVideo(data, size, ptsUs, key);
    };
    cb.onAudio = [this](const uint8_t* data, size_t size, int64_t ptsUs) {
        bytesOut_ += size;
        output_.sendAudio(data, size, ptsUs);
    };
    cb.onError = [this, generation](const std::string& message) {
        post([this, generation, message] {
            if (generation == engineGeneration_) onEngineError(message);
        });
    };
    cb.onLog = [this](v1::LogLevel level, const std::string& message) { log(level, message); };
    try {
        engine_->start(config_.source(), config_.output(), std::move(cb));
        engineRunning_ = true;
    } catch (const std::exception& e) {
        onEngineError(e.what());
    }
}

void Player::onEngineError(const std::string& message) {
    if (!wantPlaying_) return;
    spdlog::warn("pipeline: {}", message);
    log(v1::LOG_LEVEL_WARNING, message);
    if (engineRunning_) {
        engine_->stop();
        engineRunning_ = false;
    }
    ++reconnects_;
    const auto delay = reconnectDelay(reconnectAttempt_++);
    reconnectAt_ = Clock::now() + delay;
    setState(v1::RENDER_STATE_RECONNECTING, message);
}

void Player::setState(v1::RenderState state, const std::string& message) {
    const v1::RenderState prev = state_.exchange(state);
    if (prev == state && message.empty()) return;
    spdlog::info("state {} -> {}{}", stateName(prev), stateName(state), message.empty() ? "" : " (" + message + ")");
    v1::RenderEvent ev;
    ev.mutable_state()->set_state(state);
    ev.mutable_state()->set_message(message);
    control_.send(ev);
}

void Player::sendHeartbeat() {
    if (stopHeartbeatsAfter_ != 0 && heartbeatSeq_ >= stopHeartbeatsAfter_) return;
    v1::RenderEvent ev;
    auto* hb = ev.mutable_heartbeat();
    hb->set_seq(++heartbeatSeq_);
    hb->set_sent_unix_ms(nowUnixMs());
    hb->set_state(state_.load());
    // While a pipeline runs, its own loop advances the tick; a hung pipeline stops it.
    hb->set_last_pipeline_tick_unix_ms(engineRunning_ ? engine_->lastTickUnixMs() : nowUnixMs());
    control_.send(ev);
}

void Player::sendStats() {
    v1::RenderEvent ev;
    v1::RenderStats* s = ev.mutable_stats()->mutable_stats();
    if (engineRunning_) engine_->fillStats(*s);
    const auto now = Clock::now();
    const double dt = std::chrono::duration<double>(now - lastStatsAt_).count();
    if (dt > 0.2) {
        const uint64_t frames = framesOut_.load(), bytes = bytesOut_.load();
        fpsOut_ = static_cast<double>(frames - lastFramesOut_) / dt;
        kbpsOut_ = static_cast<double>(bytes - lastBytesOut_) * 8 / 1000 / dt;
        lastFramesOut_ = frames;
        lastBytesOut_ = bytes;
        lastStatsAt_ = now;
    }
    s->set_fps_out(fpsOut_);
    s->set_output_bitrate_kbps(kbpsOut_);
    s->set_viewers(output_.viewers());
    s->set_uptime_ms(static_cast<uint64_t>(std::chrono::duration_cast<std::chrono::milliseconds>(now - playStartedAt_).count()));
    s->set_reconnects(reconnects_);
    if (startupMs_ >= 0) s->set_startup_ms(static_cast<uint64_t>(startupMs_.load()));
    control_.send(ev);
}

void Player::log(v1::LogLevel level, const std::string& message) {
    v1::RenderEvent ev;
    ev.mutable_log()->set_level(level);
    ev.mutable_log()->set_message(message);
    ev.mutable_log()->set_unix_ms(nowUnixMs());
    control_.send(ev);
}

void Player::handleWhepOffer(const v1::WhepOffer& offer) {
    auto done = std::make_shared<std::atomic<bool>>(false);
    std::thread t([this, offer, done] {
        v1::RenderEvent ev;
        auto* ans = ev.mutable_whep_answer();
        ans->set_request_id(offer.request_id());
        const auto st = state_.load();
        if (st != v1::RENDER_STATE_PLAYING && st != v1::RENDER_STATE_CONNECTING && st != v1::RENDER_STATE_RECONNECTING) {
            ans->set_error("the source is not playing");
        } else {
            try {
                std::string sessionId;
                ans->set_sdp(output_.handleOffer(offer.sdp(), sessionId));
                ans->set_session_id(sessionId);
            } catch (const std::exception& e) {
                ans->set_error(e.what());
            }
        }
        control_.send(ev);
        done->store(true);
    });
    std::lock_guard lock(mutex_);
    whepThreads_.push_back(WhepThread{std::move(t), done});
}

void Player::reapWhepThreads() {
    std::list<WhepThread> finished;
    {
        std::lock_guard lock(mutex_);
        for (auto it = whepThreads_.begin(); it != whepThreads_.end();) {
            if (it->done->load()) {
                finished.splice(finished.end(), whepThreads_, it++);
            } else {
                ++it;
            }
        }
    }
    for (auto& t : finished) t.thread.join();
}

}  // namespace openplayer::render

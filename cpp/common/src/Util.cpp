#include "openplayer/Util.h"

#include <random>

#include <spdlog/sinks/stdout_color_sinks.h>

namespace openplayer {

int64_t nowUnixMs() {
    using namespace std::chrono;
    return duration_cast<milliseconds>(system_clock::now().time_since_epoch()).count();
}

std::string randomHex(size_t bytes) {
    static constexpr char kHex[] = "0123456789abcdef";
    // std::random_device is backed by the OS CSPRNG on MSVC (rand_s).
    thread_local std::random_device rd;
    std::string out;
    out.reserve(bytes * 2);
    uint32_t word = 0;
    for (size_t i = 0; i < bytes; ++i) {
        if (i % 4 == 0) word = rd();
        const auto b = static_cast<uint8_t>(word & 0xff);
        word >>= 8;
        out.push_back(kHex[b >> 4]);
        out.push_back(kHex[b & 0x0f]);
    }
    return out;
}

void initLogging(const std::string& name, spdlog::level::level_enum level) {
    auto logger = spdlog::stderr_color_mt(name);
    logger->set_pattern("%Y-%m-%d %H:%M:%S.%e [%n] [%^%l%$] %v");
    logger->set_level(level);
    logger->flush_on(spdlog::level::warn);
    spdlog::set_default_logger(logger);
    spdlog::flush_every(std::chrono::seconds(2));
}

const char* stateName(v1::RenderState state) {
    switch (state) {
        case v1::RENDER_STATE_INITIALIZING: return "initializing";
        case v1::RENDER_STATE_STANDBY: return "standby";
        case v1::RENDER_STATE_CONNECTING: return "connecting";
        case v1::RENDER_STATE_PLAYING: return "playing";
        case v1::RENDER_STATE_RECONNECTING: return "reconnecting";
        case v1::RENDER_STATE_STOPPING: return "stopping";
        case v1::RENDER_STATE_ERROR: return "error";
        default: return "unspecified";
    }
}

}  // namespace openplayer

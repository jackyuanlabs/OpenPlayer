#pragma once

#include <chrono>
#include <cstdint>
#include <string>

#include <spdlog/spdlog.h>

#include "openplayer/v1/render.pb.h"

namespace openplayer {

// Milliseconds since the Unix epoch (wall clock; used in protocol messages).
int64_t nowUnixMs();

using SteadyClock = std::chrono::steady_clock;
using SteadyTime = SteadyClock::time_point;

// Cryptographically random lowercase hex string of `bytes` random bytes.
std::string randomHex(size_t bytes);

// stderr logger with a consistent pattern (the manager redirects it into a per-source log file).
void initLogging(const std::string& name, spdlog::level::level_enum level);

const char* stateName(v1::RenderState state);

}  // namespace openplayer

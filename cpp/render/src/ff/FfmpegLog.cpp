#include "FfmpegLog.h"

#include <algorithm>
#include <chrono>
#include <cstdarg>
#include <mutex>

extern "C" {
#include <libavutil/log.h>
}

namespace openplayer::render {

namespace {

LogSink g_sink;
int g_level = AV_LOG_WARNING;

// Token bucket shared by all threads.
std::mutex g_rateMutex;
double g_tokens = 20;
std::chrono::steady_clock::time_point g_lastRefill = std::chrono::steady_clock::now();
uint64_t g_suppressed = 0;

v1::LogLevel mapLevel(int level) {
    if (level <= AV_LOG_ERROR) return v1::LOG_LEVEL_ERROR;
    if (level <= AV_LOG_WARNING) return v1::LOG_LEVEL_WARNING;
    if (level <= AV_LOG_INFO) return v1::LOG_LEVEL_INFO;
    return v1::LOG_LEVEL_DEBUG;
}

void emit(int level, std::string line) {
    uint64_t suppressed = 0;
    {
        std::lock_guard lock(g_rateMutex);
        const auto now = std::chrono::steady_clock::now();
        const double elapsed = std::chrono::duration<double>(now - g_lastRefill).count();
        g_lastRefill = now;
        g_tokens = std::min(20.0, g_tokens + elapsed * 20.0);
        if (g_tokens < 1.0) {
            ++g_suppressed;
            return;
        }
        g_tokens -= 1.0;
        suppressed = g_suppressed;
        g_suppressed = 0;
    }
    if (suppressed) {
        g_sink(v1::LOG_LEVEL_WARNING, "(" + std::to_string(suppressed) + " ffmpeg log lines suppressed)");
    }
    g_sink(mapLevel(level), "ffmpeg: " + line);
}

void callback(void* avcl, int level, const char* fmt, va_list vl) {
    if (level > g_level || !g_sink) return;

    // ffmpeg may emit one line in several calls; assemble per thread until '\n'.
    thread_local std::string pending;
    thread_local int printPrefix = 1;
    char buf[1024];
    va_list copy;
    va_copy(copy, vl);
    av_log_format_line2(avcl, level, fmt, copy, buf, sizeof(buf), &printPrefix);
    va_end(copy);
    pending += buf;

    size_t nl;
    while ((nl = pending.find('\n')) != std::string::npos) {
        std::string line = pending.substr(0, nl);
        pending.erase(0, nl + 1);
        while (!line.empty() && (line.back() == '\r' || line.back() == ' ')) line.pop_back();
        if (!line.empty()) emit(level, std::move(line));
    }
}

}  // namespace

void installFfmpegLog(LogSink sink, int avLevel) {
    g_sink = std::move(sink);
    g_level = avLevel;
    av_log_set_level(avLevel);
    av_log_set_callback(&callback);
}

}  // namespace openplayer::render

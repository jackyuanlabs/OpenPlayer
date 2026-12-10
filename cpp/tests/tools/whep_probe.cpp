// whep-probe: pulls a WHEP endpoint like a browser tile would and reports what arrives.
//
//   whep-probe <url> [--seconds N] [--header "Name: value"]... [--bearer TOKEN]
//
// Prints time to first video frame / first keyframe, frames and keyframes received, audio packets
// and the received bitrate. Exit code 0 if at least one keyframe and 10 video frames arrived.
#include <atomic>
#include <chrono>
#include <cstdio>
#include <iostream>
#include <map>
#include <string>
#include <thread>

#include "SourceOptions.h"
#include "webrtc/WhepClient.h"

using namespace openplayer::render;
using Clock = std::chrono::steady_clock;

int main(int argc, char** argv) {
    if (argc < 2) {
        std::cerr << "usage: whep-probe <url> [--seconds N] [--header \"Name: value\"]... [--bearer TOKEN]\n";
        return 2;
    }
    const std::string url = argv[1];
    int seconds = 5;
    std::string bearer;
    std::map<std::string, std::string> headers;
    for (int i = 2; i + 1 < argc; i += 2) {
        const std::string a = argv[i];
        const std::string v = argv[i + 1];
        if (a == "--seconds") {
            seconds = std::stoi(v);
        } else if (a == "--bearer") {
            bearer = v;
        } else if (a == "--header") {
            const auto colon = v.find(':');
            if (colon != std::string::npos) headers[v.substr(0, colon)] = v.substr(v.find_first_not_of(' ', colon + 1));
        }
    }

    std::atomic<int> video{0}, keyframes{0}, audio{0};
    std::atomic<int64_t> firstVideoMs{-1}, firstKeyMs{-1};
    std::atomic<bool> closed{false};
    const auto t0 = Clock::now();
    auto ms = [&] { return std::chrono::duration_cast<std::chrono::milliseconds>(Clock::now() - t0).count(); };

    WhepClient client(url, bearer,
                      WhepClient::Callbacks{
                          [&](std::vector<uint8_t>&& au, uint32_t) {
                              if (video++ == 0) firstVideoMs = ms();
                              if (annexBHasIdr(au.data(), au.size()) && keyframes++ == 0) firstKeyMs = ms();
                          },
                          [&](std::vector<uint8_t>&&, uint32_t) { ++audio; },
                          [&](const std::string& reason) {
                              std::cerr << "closed: " << reason << "\n";
                              closed = true;
                          }});
    client.setExtraHeaders(headers);
    try {
        client.connect(std::chrono::milliseconds(10000));
    } catch (const std::exception& e) {
        std::cerr << "connect failed: " << e.what() << "\n";
        return 1;
    }
    const int64_t answeredMs = ms();
    const auto end = Clock::now() + std::chrono::seconds(seconds);
    while (Clock::now() < end && !closed) std::this_thread::sleep_for(std::chrono::milliseconds(50));
    const double secs = std::chrono::duration<double>(Clock::now() - t0).count();
    std::printf("answer_ms=%lld first_frame_ms=%lld first_keyframe_ms=%lld video_frames=%d keyframes=%d audio_packets=%d kbps=%.0f\n",
                static_cast<long long>(answeredMs), static_cast<long long>(firstVideoMs.load()),
                static_cast<long long>(firstKeyMs.load()), video.load(), keyframes.load(), audio.load(),
                static_cast<double>(client.bytesReceived()) * 8 / 1000 / secs);
    client.close();
    return keyframes > 0 && video >= 10 ? 0 : 1;
}

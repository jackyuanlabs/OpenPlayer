#pragma once
// WHEP client (RFC 9725) used by the FFmpeg engine to pull a WebRTC source: recvonly H.264 + Opus,
// depacketized to Annex-B access units / Opus packets.

#include <atomic>
#include <chrono>
#include <cstdint>
#include <functional>
#include <map>
#include <memory>
#include <string>
#include <vector>

#include <rtc/rtc.hpp>

namespace openplayer::render {

class WhepClient {
public:
    struct Callbacks {
        std::function<void(std::vector<uint8_t>&& au, uint32_t rtpTimestamp)> onVideo;   // 90 kHz
        std::function<void(std::vector<uint8_t>&& pkt, uint32_t rtpTimestamp)> onAudio;  // 48 kHz
        std::function<void(const std::string& reason)> onClosed;
    };

    WhepClient(std::string endpoint, std::string bearerToken, Callbacks callbacks);
    ~WhepClient();

    // Additional HTTP headers for the WHEP requests (e.g. a session cookie).
    void setExtraHeaders(std::map<std::string, std::string> headers) { extraHeaders_ = std::move(headers); }

    // Sends the offer and applies the answer; throws std::runtime_error on failure.
    void connect(std::chrono::milliseconds timeout);
    void requestKeyframe();
    void close();  // DELETE the WHEP session (best effort)

    bool hasAudio() const { return audioOffered_; }
    uint64_t bytesReceived() const { return bytes_.load(); }

private:
    std::string endpoint_;
    std::string token_;
    Callbacks cb_;
    std::shared_ptr<rtc::PeerConnection> pc_;
    std::shared_ptr<rtc::Track> video_;
    std::shared_ptr<rtc::Track> audio_;
    std::map<std::string, std::string> extraHeaders_;
    std::string resourceUrl_;
    bool audioOffered_ = false;
    std::atomic<uint64_t> bytes_{0};
    std::atomic<bool> closed_{false};
};

}  // namespace openplayer::render

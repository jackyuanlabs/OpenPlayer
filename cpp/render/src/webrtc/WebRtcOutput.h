#pragma once
// WHEP server side of a render worker: every browser that opens this source gets its own
// PeerConnection (sendonly H.264 + Opus). The engine encodes once; each encoded access unit is
// packetized per peer (own SSRC/sequence numbers, SRTP keys). All peers share one UDP port
// (ICE UDP mux) so firewalls need exactly one port per source.

#include <atomic>
#include <chrono>
#include <cstdint>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

#include <rtc/rtc.hpp>

namespace openplayer::render {

class WebRtcOutput {
public:
    struct Options {
        uint16_t udpPort = 0;                    // 0 = ephemeral ports
        std::vector<std::string> iceAddresses;   // advertise only these host addresses (empty = all)
        uint32_t maxViewers = 8;
    };

    // `onKeyframeNeeded` runs when a viewer joins or reports picture loss.
    explicit WebRtcOutput(std::function<void()> onKeyframeNeeded);
    ~WebRtcOutput();

    void configure(const Options& options);

    // Handles a WHEP offer (blocking until ICE gathering finished). Returns the SDP answer and sets
    // `sessionId`. Throws std::runtime_error with a user-facing message if the offer is rejected.
    std::string handleOffer(const std::string& offerSdp, std::string& sessionId,
                            std::chrono::milliseconds timeout = std::chrono::milliseconds(5000));
    void removeSession(const std::string& sessionId);
    void closeAll();

    void sendVideo(const uint8_t* data, size_t size, int64_t ptsUs, bool keyframe);
    void sendAudio(const uint8_t* data, size_t size, int64_t ptsUs);

    uint32_t viewers();
    uint64_t bytesSent() const { return bytesSent_.load(); }

private:
    struct Peer;

    void reap();
    static std::string filterCandidates(const std::string& sdp, const std::vector<std::string>& allowed);

    std::function<void()> onKeyframeNeeded_;
    std::mutex mutex_;
    Options options_;
    std::map<std::string, std::shared_ptr<Peer>> peers_;
    std::atomic<uint64_t> bytesSent_{0};
    std::atomic<uint32_t> nextSsrc_{0};
};

}  // namespace openplayer::render

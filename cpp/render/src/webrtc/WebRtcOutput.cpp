#include "webrtc/WebRtcOutput.h"

#include <algorithm>
#include <condition_variable>
#include <random>
#include <sstream>
#include <stdexcept>
#include <utility>
#include <variant>

#include <spdlog/spdlog.h>

#include "openplayer/Util.h"

namespace openplayer::render {

namespace {

// Picks the browser's H.264 payload type we can serve: packetization-mode=1, preferably
// Constrained Baseline (42e0xx) which every browser decodes.
int pickH264(const rtc::Description::Media& m, std::string& fmtpOut) {
    int best = -1;
    int bestScore = -1;
    for (int pt : m.payloadTypes()) {
        const auto* map = m.rtpMap(pt);
        if (!map) continue;
        std::string fmt = map->format;
        std::transform(fmt.begin(), fmt.end(), fmt.begin(), ::tolower);
        if (fmt != "h264") continue;
        std::string fmtp;
        for (const auto& f : map->fmtps) fmtp += f + ";";
        if (fmtp.find("packetization-mode=1") == std::string::npos) continue;
        int score = 1;
        if (fmtp.find("profile-level-id=42e0") != std::string::npos) score = 3;
        else if (fmtp.find("profile-level-id=4200") != std::string::npos) score = 2;
        if (score > bestScore) {
            best = pt;
            bestScore = score;
            fmtpOut = fmtp;
        }
    }
    return best;
}

int pickOpus(const rtc::Description::Media& m) {
    for (int pt : m.payloadTypes()) {
        const auto* map = m.rtpMap(pt);
        if (!map) continue;
        std::string fmt = map->format;
        std::transform(fmt.begin(), fmt.end(), fmt.begin(), ::tolower);
        if (fmt == "opus") return pt;
    }
    return -1;
}

}  // namespace

struct WebRtcOutput::Peer {
    std::string id;
    std::shared_ptr<rtc::PeerConnection> pc;
    std::shared_ptr<rtc::Track> video;
    std::shared_ptr<rtc::Track> audio;
    std::atomic<bool> connected{false};
    std::atomic<bool> dead{false};
    std::atomic<bool> waitingForKeyframe{true};
};

WebRtcOutput::WebRtcOutput(std::function<void()> onKeyframeNeeded) : onKeyframeNeeded_(std::move(onKeyframeNeeded)) {
    std::random_device rd;
    nextSsrc_ = rd() | 1u;
}

WebRtcOutput::~WebRtcOutput() { closeAll(); }

void WebRtcOutput::configure(const Options& options) {
    bool portChanged;
    {
        std::lock_guard lock(mutex_);
        portChanged = options.udpPort != options_.udpPort;
        options_ = options;
    }
    if (portChanged) closeAll();  // existing peers are bound to the old port
}

std::string WebRtcOutput::handleOffer(const std::string& offerSdp, std::string& sessionId,
                                      std::chrono::milliseconds timeout) {
    reap();
    Options opts;
    {
        std::lock_guard lock(mutex_);
        opts = options_;
        if (peers_.size() >= opts.maxViewers) {
            throw std::runtime_error("too many viewers for this source (limit " + std::to_string(opts.maxViewers) + ")");
        }
    }

    rtc::Description offer(offerSdp, rtc::Description::Type::Offer);

    rtc::Configuration config;
    config.disableAutoNegotiation = true;
    if (opts.udpPort != 0) {
        config.enableIceUdpMux = true;
        config.portRangeBegin = opts.udpPort;
        config.portRangeEnd = opts.udpPort;
    }
    auto peer = std::make_shared<Peer>();
    peer->id = randomHex(12);
    peer->pc = std::make_shared<rtc::PeerConnection>(config);

    const std::string cname = "openplayer";
    const std::string msid = "openplayer-" + peer->id;
    bool haveVideo = false;
    for (int i = 0; i < offer.mediaCount(); ++i) {
        auto entry = std::as_const(offer).media(i);
        auto* const* mediaPtr = std::get_if<const rtc::Description::Media*>(&entry);
        if (!mediaPtr) continue;
        const rtc::Description::Media& remote = **mediaPtr;
        const std::string kind = remote.type();
        if (kind == "video" && !peer->video) {
            std::string fmtp;
            const int pt = pickH264(remote, fmtp);
            if (pt < 0) throw std::runtime_error("the browser did not offer H.264 (packetization-mode=1)");
            rtc::Description::Video media(remote.mid(), rtc::Description::Direction::SendOnly);
            media.addH264Codec(pt, "profile-level-id=42e01f;packetization-mode=1;level-asymmetry-allowed=1");
            const uint32_t ssrc = nextSsrc_.fetch_add(2);
            media.addSSRC(ssrc, cname, msid, "video");
            peer->video = peer->pc->addTrack(media);

            auto cfg = std::make_shared<rtc::RtpPacketizationConfig>(ssrc, cname, static_cast<uint8_t>(pt),
                                                                      rtc::H264RtpPacketizer::ClockRate);
            auto packetizer = std::make_shared<rtc::H264RtpPacketizer>(rtc::NalUnit::Separator::StartSequence, cfg);
            packetizer->addToChain(std::make_shared<rtc::RtcpSrReporter>(cfg));
            packetizer->addToChain(std::make_shared<rtc::RtcpNackResponder>(2048));
            std::weak_ptr<Peer> weak = peer;
            packetizer->addToChain(std::make_shared<rtc::PliHandler>([this, weak] {
                if (auto p = weak.lock()) p->waitingForKeyframe = true;
                if (onKeyframeNeeded_) onKeyframeNeeded_();
            }));
            peer->video->setMediaHandler(packetizer);
            haveVideo = true;
        } else if (kind == "audio" && !peer->audio) {
            const int pt = pickOpus(remote);
            if (pt < 0) continue;  // play video only
            rtc::Description::Audio media(remote.mid(), rtc::Description::Direction::SendOnly);
            media.addOpusCodec(pt, "minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1");
            const uint32_t ssrc = nextSsrc_.fetch_add(2);
            media.addSSRC(ssrc, cname, msid, "audio");
            peer->audio = peer->pc->addTrack(media);
            auto cfg = std::make_shared<rtc::RtpPacketizationConfig>(ssrc, cname, static_cast<uint8_t>(pt),
                                                                      rtc::OpusRtpPacketizer::DefaultClockRate);
            auto packetizer = std::make_shared<rtc::OpusRtpPacketizer>(cfg);
            packetizer->addToChain(std::make_shared<rtc::RtcpSrReporter>(cfg));
            packetizer->addToChain(std::make_shared<rtc::RtcpNackResponder>(256));
            peer->audio->setMediaHandler(packetizer);
        }
    }
    if (!haveVideo) throw std::runtime_error("the offer has no video m-line");

    std::mutex m;
    std::condition_variable cv;
    bool gathered = false;
    peer->pc->onGatheringStateChange([&](rtc::PeerConnection::GatheringState s) {
        if (s == rtc::PeerConnection::GatheringState::Complete) {
            std::lock_guard lock(m);
            gathered = true;
            cv.notify_all();
        }
    });
    std::weak_ptr<Peer> weak = peer;
    peer->pc->onStateChange([this, weak](rtc::PeerConnection::State s) {
        auto p = weak.lock();
        if (!p) return;
        if (s == rtc::PeerConnection::State::Connected) {
            p->connected = true;
            p->waitingForKeyframe = true;
            spdlog::info("viewer {} connected", p->id);
            if (onKeyframeNeeded_) onKeyframeNeeded_();
        } else if (s == rtc::PeerConnection::State::Failed || s == rtc::PeerConnection::State::Closed ||
                   s == rtc::PeerConnection::State::Disconnected) {
            if (!p->dead.exchange(true)) spdlog::info("viewer {} left ({})", p->id, static_cast<int>(s));
        }
    });

    peer->pc->setRemoteDescription(offer);
    peer->pc->setLocalDescription(rtc::Description::Type::Answer);
    {
        std::unique_lock lock(m);
        cv.wait_for(lock, timeout, [&] { return gathered; });
    }
    peer->pc->onGatheringStateChange(nullptr);
    auto local = peer->pc->localDescription();
    if (!local) {
        peer->pc->close();
        throw std::runtime_error("could not create a WebRTC answer");
    }
    std::string answer = std::string(*local);
    if (!opts.iceAddresses.empty()) answer = filterCandidates(answer, opts.iceAddresses);

    {
        std::lock_guard lock(mutex_);
        peers_[peer->id] = peer;
    }
    sessionId = peer->id;
    return answer;
}

std::string WebRtcOutput::filterCandidates(const std::string& sdp, const std::vector<std::string>& allowed) {
    std::istringstream in(sdp);
    std::string line, out;
    while (std::getline(in, line)) {
        if (!line.empty() && line.back() == '\r') line.pop_back();
        if (line.rfind("a=candidate:", 0) == 0) {
            // a=candidate:<foundation> <component> <transport> <priority> <address> <port> typ ...
            std::istringstream fields(line);
            std::string f, address;
            for (int i = 0; i < 5 && (fields >> f); ++i) address = f;
            if (std::find(allowed.begin(), allowed.end(), address) == allowed.end()) continue;
        }
        out += line + "\r\n";
    }
    return out;
}

void WebRtcOutput::removeSession(const std::string& sessionId) {
    std::shared_ptr<Peer> peer;
    {
        std::lock_guard lock(mutex_);
        auto it = peers_.find(sessionId);
        if (it == peers_.end()) return;
        peer = it->second;
        peers_.erase(it);
    }
    peer->pc->close();
}

void WebRtcOutput::closeAll() {
    std::map<std::string, std::shared_ptr<Peer>> peers;
    {
        std::lock_guard lock(mutex_);
        peers.swap(peers_);
    }
    for (auto& [_, p] : peers) p->pc->close();
}

void WebRtcOutput::reap() {
    std::vector<std::shared_ptr<Peer>> dead;
    {
        std::lock_guard lock(mutex_);
        for (auto it = peers_.begin(); it != peers_.end();) {
            if (it->second->dead) {
                dead.push_back(it->second);
                it = peers_.erase(it);
            } else {
                ++it;
            }
        }
    }
    // Close outside the lock (and outside libdatachannel's callbacks).
    for (auto& p : dead) p->pc->close();
}

uint32_t WebRtcOutput::viewers() {
    reap();
    std::lock_guard lock(mutex_);
    uint32_t n = 0;
    for (auto& [_, p] : peers_) n += p->connected && !p->dead ? 1 : 0;
    return n;
}

void WebRtcOutput::sendVideo(const uint8_t* data, size_t size, int64_t ptsUs, bool keyframe) {
    std::vector<std::shared_ptr<Peer>> peers;
    {
        std::lock_guard lock(mutex_);
        peers.reserve(peers_.size());
        for (auto& [_, p] : peers_) peers.push_back(p);
    }
    const auto ts = std::chrono::duration<double>(static_cast<double>(ptsUs) / 1e6);
    for (auto& p : peers) {
        if (!p->connected || p->dead || !p->video || !p->video->isOpen()) continue;
        if (p->waitingForKeyframe) {
            if (!keyframe) continue;  // a decoder can only start at an IDR
            p->waitingForKeyframe = false;
        }
        try {
            p->video->sendFrame(reinterpret_cast<const rtc::byte*>(data), size, rtc::FrameInfo(ts));
            bytesSent_ += size;
        } catch (const std::exception& e) {
            spdlog::debug("viewer {}: video send failed: {}", p->id, e.what());
        }
    }
}

void WebRtcOutput::sendAudio(const uint8_t* data, size_t size, int64_t ptsUs) {
    std::vector<std::shared_ptr<Peer>> peers;
    {
        std::lock_guard lock(mutex_);
        for (auto& [_, p] : peers_) peers.push_back(p);
    }
    const auto ts = std::chrono::duration<double>(static_cast<double>(ptsUs) / 1e6);
    for (auto& p : peers) {
        if (!p->connected || p->dead || !p->audio || !p->audio->isOpen()) continue;
        try {
            p->audio->sendFrame(reinterpret_cast<const rtc::byte*>(data), size, rtc::FrameInfo(ts));
            bytesSent_ += size;
        } catch (const std::exception& e) {
            spdlog::debug("viewer {}: audio send failed: {}", p->id, e.what());
        }
    }
}

}  // namespace openplayer::render

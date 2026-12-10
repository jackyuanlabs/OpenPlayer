#include "webrtc/WhepClient.h"

#include <condition_variable>
#include <mutex>
#include <stdexcept>
#include <utility>

#include <spdlog/spdlog.h>

#include "webrtc/HttpClient.h"

namespace openplayer::render {

WhepClient::WhepClient(std::string endpoint, std::string bearerToken, Callbacks callbacks)
    : endpoint_(std::move(endpoint)), token_(std::move(bearerToken)), cb_(std::move(callbacks)) {}

WhepClient::~WhepClient() { close(); }

void WhepClient::connect(std::chrono::milliseconds timeout) {
    rtc::Configuration config;
    config.disableAutoNegotiation = true;
    pc_ = std::make_shared<rtc::PeerConnection>(config);

    rtc::Description::Video videoDesc("0", rtc::Description::Direction::RecvOnly);
    videoDesc.addH264Codec(102, "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f");
    videoDesc.addH264Codec(106, "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640c1f");
    video_ = pc_->addTrack(videoDesc);
    auto vdepay = std::make_shared<rtc::H264RtpDepacketizer>(rtc::NalUnit::Separator::LongStartSequence);
    vdepay->addToChain(std::make_shared<rtc::RtcpReceivingSession>());
    video_->setMediaHandler(vdepay);
    video_->onFrame([this](rtc::binary data, rtc::FrameInfo info) {
        bytes_ += data.size();
        if (!cb_.onVideo) return;
        std::vector<uint8_t> au(reinterpret_cast<const uint8_t*>(data.data()),
                                reinterpret_cast<const uint8_t*>(data.data()) + data.size());
        cb_.onVideo(std::move(au), info.timestamp);
    });

    rtc::Description::Audio audioDesc("1", rtc::Description::Direction::RecvOnly);
    audioDesc.addOpusCodec(111, "minptime=10;useinbandfec=1");
    audio_ = pc_->addTrack(audioDesc);
    auto adepay = std::make_shared<rtc::OpusRtpDepacketizer>();
    adepay->addToChain(std::make_shared<rtc::RtcpReceivingSession>());
    audio_->setMediaHandler(adepay);
    audio_->onFrame([this](rtc::binary data, rtc::FrameInfo info) {
        bytes_ += data.size();
        if (!cb_.onAudio) return;
        std::vector<uint8_t> pkt(reinterpret_cast<const uint8_t*>(data.data()),
                                 reinterpret_cast<const uint8_t*>(data.data()) + data.size());
        cb_.onAudio(std::move(pkt), info.timestamp);
    });

    pc_->onStateChange([this](rtc::PeerConnection::State s) {
        if (s == rtc::PeerConnection::State::Failed || s == rtc::PeerConnection::State::Disconnected ||
            s == rtc::PeerConnection::State::Closed) {
            if (!closed_.exchange(true) && cb_.onClosed) cb_.onClosed("WebRTC connection to the source was lost");
        }
    });

    std::mutex m;
    std::condition_variable cv;
    bool gathered = false;
    pc_->onGatheringStateChange([&](rtc::PeerConnection::GatheringState s) {
        if (s == rtc::PeerConnection::GatheringState::Complete) {
            std::lock_guard lock(m);
            gathered = true;
            cv.notify_all();
        }
    });
    pc_->setLocalDescription(rtc::Description::Type::Offer);
    {
        std::unique_lock lock(m);
        cv.wait_for(lock, timeout, [&] { return gathered; });
    }
    pc_->onGatheringStateChange(nullptr);
    const auto offer = pc_->localDescription();
    if (!offer) throw std::runtime_error("could not create a WebRTC offer");

    std::map<std::string, std::string> headers = extraHeaders_;
    headers["Content-Type"] = "application/sdp";
    headers["Accept"] = "application/sdp";
    if (!token_.empty()) headers["Authorization"] = "Bearer " + token_;
    const HttpResponse resp = httpRequest("POST", endpoint_, headers, std::string(*offer), timeout);
    if (resp.status != 201 && resp.status != 200) {
        std::string detail = resp.body.substr(0, 200);
        throw std::runtime_error("WHEP endpoint answered HTTP " + std::to_string(resp.status) +
                                 (detail.empty() ? "" : ": " + detail));
    }
    if (auto it = resp.headers.find("location"); it != resp.headers.end()) resourceUrl_ = resolveUrl(endpoint_, it->second);
    rtc::Description answer(resp.body, rtc::Description::Type::Answer);
    for (int i = 0; i < answer.mediaCount(); ++i) {
        auto entry = std::as_const(answer).media(i);
        if (auto* const* media = std::get_if<const rtc::Description::Media*>(&entry)) {
            if ((*media)->type() == "audio" && (*media)->direction() != rtc::Description::Direction::Inactive) audioOffered_ = true;
        }
    }
    pc_->setRemoteDescription(answer);
}

void WhepClient::requestKeyframe() {
    if (video_ && video_->isOpen()) video_->requestKeyframe();
}

void WhepClient::close() {
    closed_ = true;
    if (pc_) {
        pc_->onStateChange(nullptr);
        pc_->close();
        pc_.reset();
    }
    video_.reset();
    audio_.reset();
    if (!resourceUrl_.empty()) {
        try {
            std::map<std::string, std::string> headers = extraHeaders_;
            if (!token_.empty()) headers["Authorization"] = "Bearer " + token_;
            httpRequest("DELETE", resourceUrl_, headers, {}, std::chrono::milliseconds(2000));
        } catch (const std::exception& e) {
            spdlog::debug("WHEP DELETE failed: {}", e.what());
        }
        resourceUrl_.clear();
    }
}

}  // namespace openplayer::render

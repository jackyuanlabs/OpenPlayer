// Loopback test: a libdatachannel "browser" (recvonly H.264 + Opus) negotiates with WebRtcOutput
// through the WHEP offer/answer path and must receive the frames the engine pushes.
#include <gtest/gtest.h>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <mutex>
#include <thread>

#include <rtc/rtc.hpp>

#include "webrtc/WebRtcOutput.h"

using namespace openplayer::render;
using namespace std::chrono_literals;

namespace {

struct Viewer {
    std::shared_ptr<rtc::PeerConnection> pc;
    std::shared_ptr<rtc::Track> video;
    std::shared_ptr<rtc::Track> audio;
    std::mutex m;
    std::condition_variable cv;
    bool gathered = false;
    std::atomic<bool> connected{false};
    std::atomic<int> videoFrames{0};
    std::atomic<int> audioFrames{0};
    std::atomic<bool> firstWasKeyframe{false};

    explicit Viewer(bool withH264 = true) {
        rtc::Configuration cfg;
        cfg.disableAutoNegotiation = true;
        pc = std::make_shared<rtc::PeerConnection>(cfg);
        rtc::Description::Video v("0", rtc::Description::Direction::RecvOnly);
        if (withH264) {
            v.addH264Codec(102, "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f");
        } else {
            v.addVP8Codec(96);
        }
        video = pc->addTrack(v);
        auto depay = std::make_shared<rtc::H264RtpDepacketizer>(rtc::NalUnit::Separator::LongStartSequence);
        depay->addToChain(std::make_shared<rtc::RtcpReceivingSession>());
        video->setMediaHandler(depay);
        video->onFrame([this](rtc::binary data, rtc::FrameInfo) {
            if (videoFrames.fetch_add(1) == 0) {
                for (size_t i = 0; i + 4 < data.size(); ++i) {
                    if (data[i] == std::byte{0} && data[i + 1] == std::byte{0} && data[i + 2] == std::byte{1} &&
                        (std::to_integer<int>(data[i + 3]) & 0x1f) == 7) {
                        firstWasKeyframe = true;
                    }
                }
            }
        });
        rtc::Description::Audio a("1", rtc::Description::Direction::RecvOnly);
        a.addOpusCodec(111);
        audio = pc->addTrack(a);
        auto adepay = std::make_shared<rtc::OpusRtpDepacketizer>();
        adepay->addToChain(std::make_shared<rtc::RtcpReceivingSession>());
        audio->setMediaHandler(adepay);
        audio->onFrame([this](rtc::binary, rtc::FrameInfo) { ++audioFrames; });
        pc->onStateChange([this](rtc::PeerConnection::State s) {
            if (s == rtc::PeerConnection::State::Connected) connected = true;
        });
        pc->onGatheringStateChange([this](rtc::PeerConnection::GatheringState s) {
            if (s == rtc::PeerConnection::GatheringState::Complete) {
                std::lock_guard lock(m);
                gathered = true;
                cv.notify_all();
            }
        });
    }

    std::string offer() {
        pc->setLocalDescription(rtc::Description::Type::Offer);
        std::unique_lock lock(m);
        cv.wait_for(lock, 5s, [&] { return gathered; });
        return std::string(*pc->localDescription());
    }

    void answer(const std::string& sdp) { pc->setRemoteDescription(rtc::Description(sdp, rtc::Description::Type::Answer)); }
};

// A tiny but well-formed access unit: SPS, PPS, IDR slice (decodability is irrelevant here).
const std::vector<uint8_t> kKeyframe{0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f, 0xda, 0x01, 0x40, 0x16, 0xe8,
                                     0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80, 0,    0,    0,    1,    0x65,
                                     0x88, 0x84, 0x00, 0x33, 0xff};
const std::vector<uint8_t> kDelta{0, 0, 0, 1, 0x41, 0x9a, 0x02, 0x03, 0x04};
const std::vector<uint8_t> kOpus{0xfc, 0xff, 0xfe};

template <typename Pred>
bool waitFor(Pred pred, std::chrono::milliseconds timeout) {
    const auto deadline = std::chrono::steady_clock::now() + timeout;
    while (!pred()) {
        if (std::chrono::steady_clock::now() > deadline) return false;
        std::this_thread::sleep_for(10ms);
    }
    return true;
}

}  // namespace

TEST(WebRtcOutput, DeliversFramesToAViewerStartingAtAKeyframe) {
    std::atomic<int> keyframeRequests{0};
    WebRtcOutput out([&] { ++keyframeRequests; });
    WebRtcOutput::Options opts;
    opts.udpPort = 0;
    opts.maxViewers = 4;
    out.configure(opts);

    Viewer viewer;
    std::string session;
    const std::string answer = out.handleOffer(viewer.offer(), session);
    EXPECT_FALSE(session.empty());
    EXPECT_NE(answer.find("a=sendonly"), std::string::npos);
    EXPECT_NE(answer.find("H264/90000"), std::string::npos);
    EXPECT_NE(answer.find("opus/48000"), std::string::npos);
    viewer.answer(answer);

    ASSERT_TRUE(waitFor([&] { return viewer.connected.load() && out.viewers() == 1; }, 10s));
    EXPECT_GE(keyframeRequests.load(), 1);  // a new viewer asks the engine for an IDR

    // Wait for the media tracks to open, then push a delta first (must be skipped) and then keyframes.
    ASSERT_TRUE(waitFor([&] { return viewer.video->isOpen(); }, 5s));
    int64_t pts = 0;
    out.sendVideo(kDelta.data(), kDelta.size(), pts, false);
    for (int i = 0; i < 30; ++i) {
        pts += 33'333;
        const auto& f = (i % 10 == 0) ? kKeyframe : kDelta;
        out.sendVideo(f.data(), f.size(), pts, i % 10 == 0);
        out.sendAudio(kOpus.data(), kOpus.size(), pts);
        std::this_thread::sleep_for(5ms);
    }
    ASSERT_TRUE(waitFor([&] { return viewer.videoFrames.load() >= 20; }, 5s)) << viewer.videoFrames.load();
    EXPECT_TRUE(viewer.firstWasKeyframe.load());
    EXPECT_TRUE(waitFor([&] { return viewer.audioFrames.load() >= 10; }, 5s)) << viewer.audioFrames.load();
    EXPECT_GT(out.bytesSent(), 0u);

    out.removeSession(session);
    EXPECT_EQ(out.viewers(), 0u);
}

TEST(WebRtcOutput, SharesOneUdpPortBetweenViewers) {
    WebRtcOutput out([] {});
    WebRtcOutput::Options opts;
    opts.udpPort = 50999;
    out.configure(opts);
    Viewer a, b;
    std::string sa, sb;
    const std::string ansA = out.handleOffer(a.offer(), sa);
    const std::string ansB = out.handleOffer(b.offer(), sb);
    EXPECT_NE(sa, sb);
    EXPECT_NE(ansA.find(" 50999 typ host"), std::string::npos);
    EXPECT_NE(ansB.find(" 50999 typ host"), std::string::npos);
    a.answer(ansA);
    b.answer(ansB);
    EXPECT_TRUE(waitFor([&] { return out.viewers() == 2; }, 10s)) << out.viewers();
    out.closeAll();
    EXPECT_EQ(out.viewers(), 0u);
}

TEST(WebRtcOutput, EnforcesTheViewerLimit) {
    WebRtcOutput out([] {});
    WebRtcOutput::Options opts;
    opts.maxViewers = 1;
    out.configure(opts);
    Viewer a, b;
    std::string sa, sb;
    out.handleOffer(a.offer(), sa);
    try {
        out.handleOffer(b.offer(), sb);
        FAIL() << "second viewer accepted";
    } catch (const std::runtime_error& e) {
        EXPECT_NE(std::string(e.what()).find("viewers"), std::string::npos);
    }
}

TEST(WebRtcOutput, RejectsOffersWithoutH264) {
    WebRtcOutput out([] {});
    out.configure({});
    Viewer vp8Only(false);
    std::string s;
    EXPECT_THROW(out.handleOffer(vp8Only.offer(), s), std::runtime_error);
}

TEST(WebRtcOutput, RestrictsAdvertisedAddresses) {
    WebRtcOutput out([] {});
    WebRtcOutput::Options opts;
    opts.iceAddresses = {"192.0.2.123"};  // not a local address: every candidate is filtered out
    out.configure(opts);
    Viewer v;
    std::string s;
    const std::string answer = out.handleOffer(v.offer(), s);
    EXPECT_EQ(answer.find("a=candidate:"), std::string::npos);
}

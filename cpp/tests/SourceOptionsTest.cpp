#include <gtest/gtest.h>

#include "SourceOptions.h"

using namespace openplayer;
using namespace openplayer::render;

namespace {

v1::LiveSource srtSource(const std::string& url, v1::SrtMode mode = v1::SRT_MODE_CALLER) {
    v1::LiveSource s;
    s.set_id("s1");
    s.set_type(v1::SOURCE_TYPE_SRT);
    s.set_url(url);
    s.mutable_srt()->set_mode(mode);
    return s;
}

}  // namespace

TEST(ParseUrl, HostPortPath) {
    auto p = parseUrl("RTMP://user:pw@cam.local:1935/live/key?x=1");
    ASSERT_TRUE(p);
    EXPECT_EQ(p->scheme, "rtmp");
    EXPECT_EQ(p->host, "cam.local");
    EXPECT_EQ(p->port, 1935);
    EXPECT_EQ(p->pathAndQuery, "/live/key?x=1");
}

TEST(ParseUrl, Ipv6AndNoPort) {
    auto p = parseUrl("srt://[fe80::1]:9000");
    ASSERT_TRUE(p);
    EXPECT_EQ(p->host, "fe80::1");
    EXPECT_EQ(p->port, 9000);
    auto q = parseUrl("https://example.com");
    ASSERT_TRUE(q);
    EXPECT_EQ(q->port, 0);
    EXPECT_EQ(q->pathAndQuery, "");
}

TEST(ParseUrl, Rejects) {
    EXPECT_FALSE(parseUrl("no-scheme"));
    EXPECT_FALSE(parseUrl("srt://host:70000"));
    EXPECT_FALSE(parseUrl("srt://host:12ab"));
    EXPECT_FALSE(parseUrl("srt://[::1"));
}

TEST(ValidateSource, Srt) {
    EXPECT_EQ(validateSource(srtSource("srt://10.0.0.5:9000")), "");
    EXPECT_NE(validateSource(srtSource("srt://10.0.0.5")), "");                // no port
    EXPECT_NE(validateSource(srtSource("srt://10.0.0.5:9000?mode=caller")), "");  // options in URL
    EXPECT_NE(validateSource(srtSource("srt://0.0.0.0:9000")), "");           // caller without host
    EXPECT_EQ(validateSource(srtSource("srt://0.0.0.0:9000", v1::SRT_MODE_LISTENER)), "");
    EXPECT_NE(validateSource(srtSource("rtmp://10.0.0.5:9000")), "");         // wrong scheme

    auto s = srtSource("srt://10.0.0.5:9000");
    s.mutable_srt()->set_passphrase("short");
    EXPECT_NE(validateSource(s), "");
    s.mutable_srt()->set_passphrase("0123456789");
    EXPECT_EQ(validateSource(s), "");
    s.mutable_srt()->set_pbkeylen(20);
    EXPECT_NE(validateSource(s), "");
    s.mutable_srt()->set_pbkeylen(32);
    EXPECT_EQ(validateSource(s), "");
    s.mutable_srt()->set_stream_id(std::string(513, 'x'));
    EXPECT_NE(validateSource(s), "");
}

TEST(ValidateSource, OtherTypes) {
    v1::LiveSource s;
    s.set_type(v1::SOURCE_TYPE_UDP);
    s.set_url("udp://:5000");
    EXPECT_EQ(validateSource(s), "");
    s.set_url("udp://239.1.1.1");
    EXPECT_NE(validateSource(s), "");
    s.set_type(v1::SOURCE_TYPE_WEBRTC);
    s.set_url("https://media.example.com/whep/cam1");
    EXPECT_EQ(validateSource(s), "");
    s.set_type(v1::SOURCE_TYPE_RTSP);
    EXPECT_NE(validateSource(s), "");
    s.set_type(v1::SOURCE_TYPE_UNSPECIFIED);
    EXPECT_NE(validateSource(s), "");
}

TEST(FitOutputSize, KeepsAspectAndNeverUpscales) {
    EXPECT_EQ(fitOutputSize(1920, 1080, 1280, 720), std::make_pair(1280, 720));
    EXPECT_EQ(fitOutputSize(640, 360, 1280, 720), std::make_pair(640, 360));
    EXPECT_EQ(fitOutputSize(1080, 1920, 1280, 720), std::make_pair(404, 720));
    EXPECT_EQ(fitOutputSize(1024, 576, 1280, 720), std::make_pair(1024, 576));
    auto [w, h] = fitOutputSize(1023, 575, 1280, 720);
    EXPECT_EQ(w % 2, 0);
    EXPECT_EQ(h % 2, 0);
    EXPECT_EQ(fitOutputSize(0, 0, 1280, 720), std::make_pair(1280, 720));
}

TEST(OrderEncoders, PreferredFirst) {
    const std::vector<std::string> avail{"h264_nvenc", "h264_qsv", "libx264"};
    EXPECT_EQ(orderEncoders(avail, "auto"), avail);
    EXPECT_EQ(orderEncoders(avail, "libx264"), (std::vector<std::string>{"libx264", "h264_nvenc", "h264_qsv"}));
    EXPECT_EQ(orderEncoders(avail, "h264_amf"), avail);  // not available: ignored
}

TEST(FfmpegInputOptions, RtspTransport) {
    v1::LiveSource s;
    s.set_type(v1::SOURCE_TYPE_RTSP);
    s.mutable_rtsp()->set_tcp(true);
    bool found = false;
    for (const auto& [k, v] : ffmpegInputOptions(s)) {
        if (k == "rtsp_transport") {
            found = true;
            EXPECT_EQ(v, "tcp");
        }
    }
    EXPECT_TRUE(found);
}

TEST(AnnexB, NalDetectionAndParameterSets) {
    const std::vector<uint8_t> au{0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f, 0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80,
                                  0, 0, 1,    0x65, 0x88, 0x84, 0x00};
    EXPECT_TRUE(annexBHasSps(au.data(), au.size()));
    EXPECT_TRUE(annexBHasIdr(au.data(), au.size()));
    const std::vector<uint8_t> ps = annexBParameterSets(au.data(), au.size());
    const std::vector<uint8_t> expected{0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f, 0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80};
    EXPECT_EQ(ps, expected);

    const std::vector<uint8_t> delta{0, 0, 0, 1, 0x41, 0x9a, 0x00};
    EXPECT_FALSE(annexBHasSps(delta.data(), delta.size()));
    EXPECT_FALSE(annexBHasIdr(delta.data(), delta.size()));
    EXPECT_TRUE(annexBParameterSets(delta.data(), delta.size()).empty());
}

TEST(AnnexB, AvccExtradata) {
    // avcC: version 1, profile 0x42, compat 0xe0, level 0x1f, 0xff, 1 SPS (len 4), 1 PPS (len 3)
    const std::vector<uint8_t> avcc{1, 0x42, 0xe0, 0x1f, 0xff, 0xe1, 0, 4, 0x67, 0x42, 0xe0, 0x1f, 1, 0, 3, 0x68, 0xce, 0x3c};
    const std::vector<uint8_t> expected{0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f, 0, 0, 0, 1, 0x68, 0xce, 0x3c};
    EXPECT_EQ(extradataToAnnexB(avcc.data(), avcc.size()), expected);
    EXPECT_EQ(extradataToAnnexB(expected.data(), expected.size()), expected);  // already Annex-B
}

TEST(TimestampMapper, ContinuousAcrossJumps) {
    TimestampMapper m(2'000'000);
    EXPECT_EQ(m.map(5'000'000'000, 33'333), 0);
    EXPECT_EQ(m.map(5'000'033'333, 33'333), 33'333);
    EXPECT_EQ(m.map(5'000'020'000, 33'333), 20'000);  // audio interleaving slightly behind: kept
    // Source restarted with timestamps from zero: continue right after the last output.
    EXPECT_EQ(m.map(0, 33'333), 66'666);
    EXPECT_EQ(m.map(33'333, 33'333), 99'999);
    // Forward jump (gap / splice) is also folded.
    EXPECT_EQ(m.map(100'000'000, 33'333), 133'332);
}

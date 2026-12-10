#pragma once
// Engine-independent helpers for Live Source parameters (pure functions; unit-tested).

#include <cstdint>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "openplayer/v1/render.pb.h"

namespace openplayer::render {

struct ParsedUrl {
    std::string scheme;  // lowercase
    std::string host;    // without [] for IPv6
    uint16_t port = 0;
    std::string pathAndQuery;
};

std::optional<ParsedUrl> parseUrl(const std::string& url);

// Checks a Live Source before trying to play it. Returns an error message, or empty if valid.
std::string validateSource(const v1::LiveSource& source);

const char* srtModeName(v1::SrtMode mode);  // "caller" | "listener" | "rendezvous"

// Output frame size: fits the source into max_width x max_height keeping the aspect ratio, never
// upscales, and rounds to even dimensions (required by 4:2:0 encoders).
std::pair<int, int> fitOutputSize(int srcWidth, int srcHeight, int maxWidth, int maxHeight);

// FFmpeg demuxer options for a URL-based source (RTMP, RTSP, UDP, HLS) as key/value pairs.
std::vector<std::pair<std::string, std::string>> ffmpegInputOptions(const v1::LiveSource& source);

// Encoder candidates for an engine, best first, filtered to `available` when `preferred` is
// "auto"; with a specific preference that encoder is tried first.
std::vector<std::string> orderEncoders(const std::vector<std::string>& available, const std::string& preferred);

// True if an Annex-B access unit contains an SPS (NAL type 7).
bool annexBHasSps(const uint8_t* data, size_t size);
// True if an Annex-B access unit contains an IDR slice (NAL type 5).
bool annexBHasIdr(const uint8_t* data, size_t size);
// The SPS/PPS NAL units (with 4-byte start codes) of an Annex-B access unit; empty if none.
std::vector<uint8_t> annexBParameterSets(const uint8_t* data, size_t size);
// Converts avcC extradata (ISO/IEC 14496-15) to Annex-B SPS/PPS; returns input if already Annex-B.
std::vector<uint8_t> extradataToAnnexB(const uint8_t* data, size_t size);

// Maps source timestamps (microseconds, any origin) onto one continuous output timeline that starts
// near zero, rebasing on discontinuities (source restart, PCR wrap, splice). Audio and video of one
// source share a mapper so they stay in sync.
class TimestampMapper {
public:
    explicit TimestampMapper(int64_t maxJumpUs = 2'000'000) : maxJumpUs_(maxJumpUs) {}
    // `frameDurationUs` is used to continue the timeline after a jump.
    int64_t map(int64_t inputUs, int64_t frameDurationUs);
    void reset() { initialized_ = false; }

private:
    int64_t maxJumpUs_;
    bool initialized_ = false;
    int64_t offset_ = 0;
    int64_t lastOut_ = 0;
};

}  // namespace openplayer::render

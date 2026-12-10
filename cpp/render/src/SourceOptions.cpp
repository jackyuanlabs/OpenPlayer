#include "SourceOptions.h"

#include <algorithm>
#include <cctype>
#include <charconv>

namespace openplayer::render {

namespace {

std::string lower(std::string s) {
    std::transform(s.begin(), s.end(), s.begin(), [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
    return s;
}

bool schemeAllowed(v1::SourceType type, const std::string& scheme) {
    switch (type) {
        case v1::SOURCE_TYPE_SRT: return scheme == "srt";
        case v1::SOURCE_TYPE_WEBRTC: return scheme == "http" || scheme == "https";
        case v1::SOURCE_TYPE_RTMP: return scheme == "rtmp" || scheme == "rtmps";
        case v1::SOURCE_TYPE_RTSP: return scheme == "rtsp" || scheme == "rtsps";
        case v1::SOURCE_TYPE_UDP: return scheme == "udp" || scheme == "rtp";
        case v1::SOURCE_TYPE_HLS: return scheme == "http" || scheme == "https";
        default: return false;
    }
}

}  // namespace

std::optional<ParsedUrl> parseUrl(const std::string& url) {
    const auto sep = url.find("://");
    if (sep == std::string::npos || sep == 0) return std::nullopt;
    ParsedUrl p;
    p.scheme = lower(url.substr(0, sep));
    std::string rest = url.substr(sep + 3);
    const auto slash = rest.find_first_of("/?");
    std::string authority = rest.substr(0, slash);
    if (slash != std::string::npos) p.pathAndQuery = rest.substr(slash);
    if (const auto at = authority.rfind('@'); at != std::string::npos) authority = authority.substr(at + 1);

    std::string portStr;
    if (!authority.empty() && authority.front() == '[') {
        const auto close = authority.find(']');
        if (close == std::string::npos) return std::nullopt;
        p.host = authority.substr(1, close - 1);
        if (close + 1 < authority.size()) {
            if (authority[close + 1] != ':') return std::nullopt;
            portStr = authority.substr(close + 2);
        }
    } else if (const auto colon = authority.rfind(':'); colon != std::string::npos) {
        p.host = authority.substr(0, colon);
        portStr = authority.substr(colon + 1);
    } else {
        p.host = authority;
    }
    if (!portStr.empty()) {
        unsigned v = 0;
        const auto [ptr, ec] = std::from_chars(portStr.data(), portStr.data() + portStr.size(), v);
        if (ec != std::errc() || ptr != portStr.data() + portStr.size() || v == 0 || v > 65535) return std::nullopt;
        p.port = static_cast<uint16_t>(v);
    }
    return p;
}

std::string validateSource(const v1::LiveSource& s) {
    if (s.type() == v1::SOURCE_TYPE_UNSPECIFIED) return "source type not set";
    const auto url = parseUrl(s.url());
    if (!url) return "invalid source URL: " + s.url();
    if (!schemeAllowed(s.type(), url->scheme)) return "URL scheme " + url->scheme + ":// does not match the source type";
    if (s.type() == v1::SOURCE_TYPE_SRT) {
        if (url->port == 0) return "SRT needs a port";
        if (s.url().find('?') != std::string::npos) return "SRT options must not be in the URL";
        const auto& o = s.srt();
        if (!o.passphrase().empty() && (o.passphrase().size() < 10 || o.passphrase().size() > 79)) {
            return "SRT passphrase must be 10 to 79 characters";
        }
        if (o.pbkeylen() != 0 && o.pbkeylen() != 16 && o.pbkeylen() != 24 && o.pbkeylen() != 32) {
            return "SRT key length must be 16, 24 or 32";
        }
        if (o.stream_id().size() > 512) return "SRT stream ID is limited to 512 characters";
        const bool listener = o.mode() == v1::SRT_MODE_LISTENER;
        if (!listener && (url->host.empty() || url->host == "0.0.0.0")) return "SRT caller/rendezvous needs a remote host";
    } else if (s.type() == v1::SOURCE_TYPE_UDP) {
        if (url->port == 0) return "UDP needs a port";
    } else if (url->host.empty()) {
        return "the source URL needs a host";
    }
    return {};
}

const char* srtModeName(v1::SrtMode mode) {
    switch (mode) {
        case v1::SRT_MODE_LISTENER: return "listener";
        case v1::SRT_MODE_RENDEZVOUS: return "rendezvous";
        default: return "caller";
    }
}

std::pair<int, int> fitOutputSize(int srcWidth, int srcHeight, int maxWidth, int maxHeight) {
    if (srcWidth <= 0 || srcHeight <= 0) return {maxWidth & ~1, maxHeight & ~1};
    if (maxWidth <= 0) maxWidth = srcWidth;
    if (maxHeight <= 0) maxHeight = srcHeight;
    double scale = std::min({1.0, static_cast<double>(maxWidth) / srcWidth, static_cast<double>(maxHeight) / srcHeight});
    int w = static_cast<int>(srcWidth * scale + 0.5);
    int h = static_cast<int>(srcHeight * scale + 0.5);
    w = std::max(2, w & ~1);
    h = std::max(2, h & ~1);
    return {w, h};
}

std::vector<std::pair<std::string, std::string>> ffmpegInputOptions(const v1::LiveSource& s) {
    std::vector<std::pair<std::string, std::string>> o;
    switch (s.type()) {
        case v1::SOURCE_TYPE_RTSP:
            o.emplace_back("rtsp_transport", s.rtsp().tcp() ? "tcp" : "udp");
            o.emplace_back("timeout", "5000000");  // socket I/O timeout (us)
            break;
        case v1::SOURCE_TYPE_RTMP:
            o.emplace_back("rw_timeout", "5000000");
            break;
        case v1::SOURCE_TYPE_UDP:
            o.emplace_back("fifo_size", "1000000");
            o.emplace_back("overrun_nonfatal", "1");
            o.emplace_back("timeout", "5000000");
            if (!s.udp().multicast_interface().empty()) o.emplace_back("localaddr", s.udp().multicast_interface());
            break;
        case v1::SOURCE_TYPE_HLS:
            o.emplace_back("reconnect", "1");
            o.emplace_back("rw_timeout", "10000000");
            break;
        default:
            break;
    }
    // Low-latency, quick-start demuxing for every live source.
    o.emplace_back("fflags", "nobuffer");
    o.emplace_back("flags", "low_delay");
    o.emplace_back("probesize", "500000");
    o.emplace_back("analyzeduration", "1000000");
    return o;
}

std::vector<std::string> orderEncoders(const std::vector<std::string>& available, const std::string& preferred) {
    std::vector<std::string> out;
    if (!preferred.empty() && preferred != "auto" &&
        std::find(available.begin(), available.end(), preferred) != available.end()) {
        out.push_back(preferred);
    }
    for (const auto& e : available) {
        if (std::find(out.begin(), out.end(), e) == out.end()) out.push_back(e);
    }
    return out;
}

namespace {

template <typename F>
void forEachNal(const uint8_t* d, size_t n, F&& f) {
    size_t i = 0;
    while (i + 3 <= n) {
        if (d[i] == 0 && d[i + 1] == 0 && (d[i + 2] == 1 || (i + 3 < n && d[i + 2] == 0 && d[i + 3] == 1))) {
            i += d[i + 2] == 1 ? 3 : 4;
            if (i < n) f(static_cast<int>(d[i] & 0x1f));
        } else {
            ++i;
        }
    }
}

}  // namespace

bool annexBHasSps(const uint8_t* data, size_t size) {
    bool found = false;
    forEachNal(data, size, [&](int t) { found = found || t == 7; });
    return found;
}

bool annexBHasIdr(const uint8_t* data, size_t size) {
    bool found = false;
    forEachNal(data, size, [&](int t) { found = found || t == 5; });
    return found;
}

std::vector<uint8_t> annexBParameterSets(const uint8_t* d, size_t n) {
    std::vector<uint8_t> out;
    size_t i = 0;
    size_t nalStart = std::string::npos;
    int nalType = -1;
    auto flush = [&](size_t end) {
        if (nalStart != std::string::npos && (nalType == 7 || nalType == 8)) {
            while (end > nalStart && d[end - 1] == 0) --end;  // trailing zero bytes belong to the next start code
            out.insert(out.end(), {0, 0, 0, 1});
            out.insert(out.end(), d + nalStart, d + end);
        }
    };
    while (i + 3 <= n) {
        if (d[i] == 0 && d[i + 1] == 0 && d[i + 2] == 1) {
            flush(i);
            i += 3;
            nalStart = i;
            nalType = i < n ? (d[i] & 0x1f) : -1;
        } else {
            ++i;
        }
    }
    flush(n);
    return out;
}

int64_t TimestampMapper::map(int64_t inputUs, int64_t frameDurationUs) {
    if (!initialized_) {
        initialized_ = true;
        offset_ = -inputUs;
        lastOut_ = 0;
        return 0;
    }
    int64_t out = inputUs + offset_;
    if (out < lastOut_ - maxJumpUs_ || out > lastOut_ + maxJumpUs_) {
        offset_ = lastOut_ + frameDurationUs - inputUs;
        out = lastOut_ + frameDurationUs;
    }
    // Audio and video interleave, so small steps back are normal; only the mapping is continuous.
    if (out > lastOut_) lastOut_ = out;
    return out;
}

std::vector<uint8_t> extradataToAnnexB(const uint8_t* d, size_t n) {
    if (n < 7 || d[0] != 1) return std::vector<uint8_t>(d, d + n);  // already Annex-B (or empty)
    std::vector<uint8_t> out;
    size_t i = 5;
    auto copySets = [&](size_t count) {
        for (size_t k = 0; k < count && i + 2 <= n; ++k) {
            const size_t len = (static_cast<size_t>(d[i]) << 8) | d[i + 1];
            i += 2;
            if (i + len > n) return;
            out.insert(out.end(), {0, 0, 0, 1});
            out.insert(out.end(), d + i, d + i + len);
            i += len;
        }
    };
    copySets(d[i++] & 0x1f);    // SPS
    if (i < n) copySets(d[i++]);  // PPS
    return out;
}

}  // namespace openplayer::render

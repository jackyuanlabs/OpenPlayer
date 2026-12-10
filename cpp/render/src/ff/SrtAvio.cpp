#include "ff/SrtAvio.h"

#include <chrono>
#include <cstring>
#include <mutex>
#include <stdexcept>

#include <spdlog/spdlog.h>
#include <srt/srt.h>
#include <winsock2.h>
#include <ws2tcpip.h>

extern "C" {
#include <libavformat/avio.h>
#include <libavutil/error.h>
#include <libavutil/mem.h>
}

#include "SourceOptions.h"

namespace openplayer::render {

namespace {

constexpr int kAvioBufferSize = 1316 * 32;
constexpr int kPollMs = 200;

std::string srtError() { return srt_getlasterror_str(); }

sockaddr_storage resolve(const std::string& host, uint16_t port, int& len) {
    addrinfo hints{};
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_DGRAM;
    if (host.empty() || host == "0.0.0.0") hints.ai_flags = AI_PASSIVE;
    addrinfo* res = nullptr;
    const std::string portStr = std::to_string(port);
    if (getaddrinfo(host.empty() ? nullptr : host.c_str(), portStr.c_str(), &hints, &res) != 0 || !res) {
        throw std::runtime_error("cannot resolve " + host);
    }
    sockaddr_storage ss{};
    std::memcpy(&ss, res->ai_addr, res->ai_addrlen);
    len = static_cast<int>(res->ai_addrlen);
    freeaddrinfo(res);
    return ss;
}

template <typename T>
void setOpt(int sock, SRT_SOCKOPT opt, T value, const char* name) {
    if (srt_setsockflag(sock, opt, &value, sizeof(value)) == SRT_ERROR) {
        throw std::runtime_error(std::string("SRT option ") + name + ": " + srtError());
    }
}

}  // namespace

void SrtAvio::startup() {
    static std::once_flag once;
    std::call_once(once, [] {
        srt_startup();
        srt_setloglevel(3);  // LOG_ERR
    });
}

SrtAvio::SrtAvio(const v1::LiveSource& source, std::function<bool()> interrupted)
    : source_(source), interrupted_(std::move(interrupted)) {}

SrtAvio::~SrtAvio() {
    if (avio_) {
        av_freep(&avio_->buffer);
        avio_context_free(&avio_);
    }
    closeSockets();
}

void SrtAvio::closeSockets() {
    if (sock_ != -1) srt_close(sock_);
    if (listenSock_ != -1) srt_close(listenSock_);
    sock_ = listenSock_ = -1;
}

void SrtAvio::configure(int sock, bool listener) {
    const auto& o = source_.srt();
    setOpt<int>(sock, SRTO_TRANSTYPE, SRTT_LIVE, "transtype");
    if (o.latency_ms() != 0) setOpt<int>(sock, SRTO_LATENCY, static_cast<int>(o.latency_ms()), "latency");
    if (!o.passphrase().empty()) {
        if (srt_setsockflag(sock, SRTO_PASSPHRASE, o.passphrase().data(), static_cast<int>(o.passphrase().size())) == SRT_ERROR) {
            throw std::runtime_error("SRT passphrase: " + srtError());
        }
    }
    if (o.pbkeylen() != 0) setOpt<int>(sock, SRTO_PBKEYLEN, static_cast<int>(o.pbkeylen()), "pbkeylen");
    if (!o.stream_id().empty() && !listener) {
        if (srt_setsockflag(sock, SRTO_STREAMID, o.stream_id().data(), static_cast<int>(o.stream_id().size())) == SRT_ERROR) {
            throw std::runtime_error("SRT stream ID: " + srtError());
        }
    }
    setOpt<int>(sock, SRTO_CONNTIMEO, 3000, "conntimeo");
    setOpt<int>(sock, SRTO_RCVBUF, 12 * 1024 * 1024, "rcvbuf");
}

void SrtAvio::open() {
    startup();
    const auto url = parseUrl(source_.url());
    if (!url) throw std::runtime_error("invalid SRT URL");
    const auto mode = source_.srt().mode();
    int len = 0;

    if (mode == v1::SRT_MODE_LISTENER) {
        listenSock_ = srt_create_socket();
        configure(listenSock_, true);
        setOpt<bool>(listenSock_, SRTO_RCVSYN, false, "rcvsyn");
        const sockaddr_storage addr = resolve(url->host, url->port, len);
        if (srt_bind(listenSock_, reinterpret_cast<const sockaddr*>(&addr), len) == SRT_ERROR) {
            throw std::runtime_error("cannot listen on UDP port " + std::to_string(url->port) + ": " + srtError());
        }
        srt_listen(listenSock_, 1);
        const int eid = srt_epoll_create();
        int events = SRT_EPOLL_IN | SRT_EPOLL_ERR;
        srt_epoll_add_usock(eid, listenSock_, &events);
        spdlog::info("waiting for an SRT caller on port {}", url->port);
        while (sock_ == -1) {
            if (interrupted_()) {
                srt_epoll_release(eid);
                throw std::runtime_error("interrupted");
            }
            SRTSOCKET ready[1];
            int n = 1;
            if (srt_epoll_wait(eid, ready, &n, nullptr, nullptr, kPollMs, nullptr, nullptr, nullptr, nullptr) <= 0) continue;
            sockaddr_storage peer{};
            int peerLen = sizeof(peer);
            const int s = srt_accept(listenSock_, reinterpret_cast<sockaddr*>(&peer), &peerLen);
            if (s == SRT_INVALID_SOCK) continue;
            const std::string& expected = source_.srt().stream_id();
            if (!expected.empty()) {
                char sid[513] = {};
                int sidLen = sizeof(sid) - 1;
                srt_getsockflag(s, SRTO_STREAMID, sid, &sidLen);
                if (std::string(sid, static_cast<size_t>(std::max(sidLen, 0))) != expected) {
                    spdlog::warn("rejected an SRT caller with stream ID '{}'", std::string(sid, std::max(sidLen, 0)));
                    srt_close(s);
                    continue;
                }
            }
            sock_ = s;
        }
        srt_epoll_release(eid);
        // One caller at a time; a new listener is opened on the next connect.
        srt_close(listenSock_);
        listenSock_ = -1;
        setOpt<bool>(sock_, SRTO_RCVSYN, true, "rcvsyn");
    } else {
        sock_ = srt_create_socket();
        configure(sock_, false);
        const sockaddr_storage remote = resolve(url->host, url->port, len);
        if (mode == v1::SRT_MODE_RENDEZVOUS) {
            setOpt<bool>(sock_, SRTO_RENDEZVOUS, true, "rendezvous");
            int localLen = 0;
            const sockaddr_storage local = resolve(remote.ss_family == AF_INET6 ? "::" : "0.0.0.0", url->port, localLen);
            if (srt_bind(sock_, reinterpret_cast<const sockaddr*>(&local), localLen) == SRT_ERROR) {
                throw std::runtime_error("cannot bind UDP port " + std::to_string(url->port) + ": " + srtError());
            }
        }
        // Connect is synchronous with SRTO_CONNTIMEO (3 s); the player retries.
        if (srt_connect(sock_, reinterpret_cast<const sockaddr*>(&remote), len) == SRT_ERROR) {
            const int reason = srt_getrejectreason(sock_);
            std::string msg = "SRT connection to " + url->host + ":" + std::to_string(url->port) + " failed: " + srtError();
            if (reason == SRT_REJ_BADSECRET) msg = "SRT connection rejected: wrong passphrase";
            else if (reason == SRT_REJ_UNSECURE) msg = "SRT connection rejected: the sender requires a passphrase";
            else if (reason != SRT_REJ_UNKNOWN && reason != SRT_REJ_TIMEOUT) msg += std::string(" (") + srt_rejectreason_str(reason) + ")";
            throw std::runtime_error(msg);
        }
    }
    setOpt<int>(sock_, SRTO_RCVTIMEO, kPollMs, "rcvtimeo");

    auto* buffer = static_cast<uint8_t*>(av_malloc(kAvioBufferSize));
    avio_ = avio_alloc_context(buffer, kAvioBufferSize, 0, this, &SrtAvio::readPacket, nullptr, nullptr);
    avio_->seekable = 0;
    avio_->max_packet_size = 1316;
}

int SrtAvio::readPacket(void* opaque, uint8_t* buf, int size) {
    auto* self = static_cast<SrtAvio*>(opaque);
    const auto start = std::chrono::steady_clock::now();
    for (;;) {
        if (self->interrupted_()) return AVERROR_EXIT;
        SRT_MSGCTRL ctrl = srt_msgctrl_default;
        const int n = srt_recvmsg2(self->sock_, reinterpret_cast<char*>(buf), size, &ctrl);
        if (n > 0) return n;
        if (n == 0) return AVERROR_EOF;
        const int err = srt_getlasterror(nullptr);
        if (err == SRT_EASYNCRCV || err == SRT_ETIMEOUT) {
            if (std::chrono::steady_clock::now() - start > std::chrono::milliseconds(self->readTimeoutMs_)) {
                return AVERROR(ETIMEDOUT);
            }
            continue;
        }
        spdlog::warn("SRT receive failed: {}", srtError());
        return AVERROR_EOF;  // connection lost
    }
}

SrtStats SrtAvio::stats() const {
    SrtStats s;
    if (sock_ == -1) return s;
    SRT_TRACEBSTATS perf{};
    if (srt_bstats(sock_, &perf, 0) == SRT_ERROR) return s;
    s.packetsLost = perf.pktRcvLossTotal;
    s.packetsRetransmitted = perf.pktRcvRetrans;
    s.rttMs = perf.msRTT;
    s.bytesReceived = perf.byteRecvTotal;
    return s;
}

}  // namespace openplayer::render

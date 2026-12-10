#pragma once
// SRT input for the FFmpeg engine, built directly on libsrt and exposed as an AVIOContext. Unlike
// libavformat's srt:// protocol this gives access to srt_bstats (loss, retransmits, RTT) and
// interruptible listener/rendezvous handshakes.

#include <atomic>
#include <cstdint>
#include <functional>
#include <string>

#include "openplayer/v1/render.pb.h"

struct AVIOContext;

namespace openplayer::render {

struct SrtStats {
    int64_t packetsLost = 0;
    int64_t packetsRetransmitted = 0;
    double rttMs = 0;
    uint64_t bytesReceived = 0;
};

class SrtAvio {
public:
    // `interrupted` is polled while waiting (connect, accept, receive).
    SrtAvio(const v1::LiveSource& source, std::function<bool()> interrupted);
    ~SrtAvio();

    static void startup();  // srt_startup(), once per process

    // Connects (caller / rendezvous) or waits for a caller (listener). Throws std::runtime_error.
    void open();
    AVIOContext* avio() const { return avio_; }
    SrtStats stats() const;

    // Maximum time without data before reads fail (the player then reconnects).
    void setReadTimeoutMs(int ms) { readTimeoutMs_ = ms; }

private:
    static int readPacket(void* opaque, uint8_t* buf, int size);
    void configure(int sock, bool listener);
    void closeSockets();

    v1::LiveSource source_;
    std::function<bool()> interrupted_;
    int listenSock_ = -1;
    int sock_ = -1;
    AVIOContext* avio_ = nullptr;
    int readTimeoutMs_ = 5000;
};

}  // namespace openplayer::render

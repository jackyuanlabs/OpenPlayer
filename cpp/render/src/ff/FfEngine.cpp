// FFmpeg playback engine.
//
//   input:  SRT (libsrt AVIO, srt_bstats) | libavformat (RTMP, RTSP, UDP/RTP, HLS) | WHEP (libdatachannel)
//   video:  decode (D3D11VA when available) -> [yadif] -> scale -> NV12 -> h264_nvenc / h264_qsv /
//           h264_amf / h264_mf / libx264 (low latency, no B-frames, IDR on demand)
//   audio:  decode -> swresample 48 kHz stereo -> libopus 20 ms
//
// One thread per source runs input, decoding and encoding serially; hardware does the heavy lifting.
#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstring>
#include <deque>
#include <mutex>
#include <set>
#include <thread>
#include <utility>
#include <vector>

#include <spdlog/spdlog.h>

extern "C" {
#include <libavcodec/avcodec.h>
#include <libavfilter/avfilter.h>
#include <libavfilter/buffersink.h>
#include <libavfilter/buffersrc.h>
#include <libavformat/avformat.h>
#include <libavutil/audio_fifo.h>
#include <libavutil/hwcontext.h>
#include <libavutil/opt.h>
#include <libavutil/pixdesc.h>
#include <libswresample/swresample.h>
}

#include "Engine.h"
#include "SourceOptions.h"
#include "ff/FfmpegLog.h"
#include "ff/SrtAvio.h"
#include "openplayer/Util.h"
#include "webrtc/WhepClient.h"

namespace openplayer::render {

namespace {

using Clock = std::chrono::steady_clock;

constexpr const char* kEncoderCandidates[] = {"h264_nvenc", "h264_qsv", "h264_amf", "h264_mf", "libx264"};
constexpr AVRational kVideoTb{1, 90000};

std::string averr(int err) {
    char buf[AV_ERROR_MAX_STRING_SIZE] = {};
    av_strerror(err, buf, sizeof(buf));
    return buf;
}

struct FrameDeleter { void operator()(AVFrame* f) const { av_frame_free(&f); } };
struct PacketDeleter { void operator()(AVPacket* p) const { av_packet_free(&p); } };
struct CodecDeleter { void operator()(AVCodecContext* c) const { avcodec_free_context(&c); } };
struct GraphDeleter { void operator()(AVFilterGraph* g) const { avfilter_graph_free(&g); } };
struct SwrDeleter { void operator()(SwrContext* s) const { swr_free(&s); } };
struct FifoDeleter { void operator()(AVAudioFifo* f) const { av_audio_fifo_free(f); } };
struct FormatDeleter { void operator()(AVFormatContext* f) const { avformat_close_input(&f); } };
struct BufferDeleter { void operator()(AVBufferRef* b) const { av_buffer_unref(&b); } };
using FramePtr = std::unique_ptr<AVFrame, FrameDeleter>;
using PacketPtr = std::unique_ptr<AVPacket, PacketDeleter>;
using CodecPtr = std::unique_ptr<AVCodecContext, CodecDeleter>;

void setOpt(void* obj, const char* key, const char* value) { av_opt_set(obj, key, value, AV_OPT_SEARCH_CHILDREN); }

// Opens an H.264 encoder tuned for interactive latency. Returns nullptr (and logs) on failure.
CodecPtr openVideoEncoder(const std::string& name, int width, int height, int fps, const v1::OutputSettings& out,
                          std::string* error) {
    const AVCodec* codec = avcodec_find_encoder_by_name(name.c_str());
    if (!codec) {
        if (error) *error = "not built in";
        return nullptr;
    }
    CodecPtr ctx(avcodec_alloc_context3(codec));
    const int kbps = static_cast<int>(out.bitrate_kbps() ? out.bitrate_kbps() : 4000);
    fps = std::clamp(fps, 1, 120);
    ctx->width = width;
    ctx->height = height;
    ctx->pix_fmt = AV_PIX_FMT_NV12;
    ctx->time_base = kVideoTb;
    ctx->framerate = AVRational{fps, 1};
    ctx->sample_aspect_ratio = AVRational{1, 1};
    ctx->bit_rate = static_cast<int64_t>(kbps) * 1000;
    ctx->rc_max_rate = ctx->bit_rate * 3 / 2;
    ctx->rc_buffer_size = static_cast<int>(ctx->bit_rate / 2);  // ~0.5 s VBV
    ctx->gop_size = std::max(1, static_cast<int>((out.gop_ms() ? out.gop_ms() : 2000) * fps / 1000));
    ctx->max_b_frames = 0;
    ctx->flags |= AV_CODEC_FLAG_LOW_DELAY;
    ctx->profile = AV_PROFILE_H264_CONSTRAINED_BASELINE;
    void* p = ctx->priv_data;
    if (name == "h264_nvenc") {
        setOpt(p, "preset", "p1");
        setOpt(p, "tune", "ull");
        setOpt(p, "rc", "cbr");
        setOpt(p, "zerolatency", "1");
        setOpt(p, "delay", "0");
        setOpt(p, "forced-idr", "1");
        setOpt(p, "profile", "baseline");
    } else if (name == "h264_qsv") {
        setOpt(p, "preset", "veryfast");
        setOpt(p, "async_depth", "1");
        setOpt(p, "look_ahead", "0");
        setOpt(p, "forced_idr", "1");
        setOpt(p, "low_delay_brc", "1");
        setOpt(p, "profile", "baseline");
    } else if (name == "h264_amf") {
        setOpt(p, "usage", "ultralowlatency");
        setOpt(p, "quality", "speed");
        setOpt(p, "rc", "cbr");
        setOpt(p, "forced_idr", "1");
        setOpt(p, "profile", "constrained_baseline");
    } else if (name == "h264_mf") {
        setOpt(p, "rate_control", "cbr");
        setOpt(p, "scenario", "live_streaming");
        setOpt(p, "hw_encoding", "1");
    } else if (name == "libx264") {
        setOpt(p, "preset", "veryfast");
        setOpt(p, "tune", "zerolatency");
        setOpt(p, "profile", "baseline");
        setOpt(p, "forced-idr", "1");
        setOpt(p, "x264-params", "repeat-headers=1:scenecut=0:sliced-threads=1");
    }
    const int r = avcodec_open2(ctx.get(), codec, nullptr);
    if (r < 0) {
        if (error) *error = averr(r);
        return nullptr;
    }
    return ctx;
}

// Delivers decoded packets of a WHEP source (pushed by libdatachannel threads) to the engine thread.
class WhepInput {
public:
    struct Packet {
        bool video;
        std::vector<uint8_t> data;
        uint32_t rtpTs;
    };

    WhepInput(const v1::LiveSource& source, std::function<void(const std::string&)> onClosed)
        : client_(source.url(), source.webrtc().bearer_token(),
                  WhepClient::Callbacks{
                      [this](std::vector<uint8_t>&& au, uint32_t ts) { push(true, std::move(au), ts); },
                      [this](std::vector<uint8_t>&& pkt, uint32_t ts) { push(false, std::move(pkt), ts); },
                      std::move(onClosed)}) {}

    void connect() { client_.connect(std::chrono::milliseconds(10000)); }
    void requestKeyframe() { client_.requestKeyframe(); }
    uint64_t bytes() const { return client_.bytesReceived(); }

    bool pop(Packet& out, std::chrono::milliseconds wait) {
        std::unique_lock lock(mutex_);
        if (!cv_.wait_for(lock, wait, [&] { return !queue_.empty(); })) return false;
        out = std::move(queue_.front());
        queue_.pop_front();
        return true;
    }

private:
    void push(bool video, std::vector<uint8_t>&& data, uint32_t ts) {
        std::lock_guard lock(mutex_);
        if (queue_.size() > 600) queue_.pop_front();  // the engine thread is stuck; don't grow forever
        queue_.push_back(Packet{video, std::move(data), ts});
        cv_.notify_one();
    }

    std::mutex mutex_;
    std::condition_variable cv_;
    std::deque<Packet> queue_;
    WhepClient client_;
};

// Unwraps 32-bit RTP timestamps into a 64-bit timeline.
struct RtpUnwrapper {
    bool init = false;
    uint32_t last = 0;
    int64_t high = 0;
    int64_t unwrap(uint32_t ts) {
        if (!init) {
            init = true;
            last = ts;
            return ts;
        }
        const auto delta = static_cast<int32_t>(ts - last);
        if (delta > 0 && ts < last) high += int64_t(1) << 32;
        else if (delta < 0 && ts > last) high -= int64_t(1) << 32;
        last = ts;
        return high + ts;
    }
};

}  // namespace

class FfEngine final : public Engine {
public:
    explicit FfEngine(EngineEnvironment env) : env_(std::move(env)) {}
    ~FfEngine() override {
        stop();
        if (hwDevice_) av_buffer_unref(&hwDevice_);
        if (cudaDevice_) av_buffer_unref(&cudaDevice_);
    }

    const char* name() const override { return "ffmpeg"; }
    v1::Engine kind() const override { return v1::ENGINE_FFMPEG; }

    void warmUp() override {
        const auto t0 = Clock::now();
        installFfmpegLog(
            [this](v1::LogLevel level, const std::string& msg) {
                if (level >= v1::LOG_LEVEL_WARNING) spdlog::warn("{}", msg);
                if (cb_.onLog && running_) cb_.onLog(level, msg);
            },
            AV_LOG_WARNING);
        avformat_network_init();
        SrtAvio::startup();
        // Decoding happens on the GPU that also encodes: CUDA (NVDEC) next to NVENC, D3D11VA otherwise.
        // Downloading D3D11 frames from a different (or busy) adapter costs up to ~100 ms per frame on
        // hybrid laptops, while a CUDA download is a plain device-to-host copy.
        if (av_hwdevice_ctx_create(&cudaDevice_, AV_HWDEVICE_TYPE_CUDA, nullptr, nullptr, 0) < 0) cudaDevice_ = nullptr;
        if (av_hwdevice_ctx_create(&hwDevice_, AV_HWDEVICE_TYPE_D3D11VA, nullptr, nullptr, 0) < 0) hwDevice_ = nullptr;
        if (!cudaDevice_ && !hwDevice_) spdlog::warn("no hardware decoder device; decoding in software");
        v1::OutputSettings probe;
        probe.set_bitrate_kbps(500);
        probe.set_gop_ms(1000);
        bool vendorEncoder = false;
        for (const char* name : kEncoderCandidates) {
            // Media Foundation only as the fallback for GPUs without a vendor SDK encoder: loading the
            // vendors' MFTs can break NVENC sessions opened later in the same process.
            if (std::string(name) == "h264_mf" && vendorEncoder) continue;
            std::string err;
            CodecPtr enc = openVideoEncoder(name, 320, 180, 30, probe, &err);
            bool ok = enc != nullptr;
            if (ok) {
                // Some drivers only fail when the first frame is submitted.
                FramePtr f(av_frame_alloc());
                f->format = AV_PIX_FMT_NV12;
                f->width = 320;
                f->height = 180;
                ok = av_frame_get_buffer(f.get(), 0) >= 0;
                if (ok) {
                    for (int y = 0; y < 180; ++y) std::memset(f->data[0] + y * f->linesize[0], 16, 320);
                    for (int y = 0; y < 90; ++y) std::memset(f->data[1] + y * f->linesize[1], 128, 320);
                    f->pts = 0;
                    ok = avcodec_send_frame(enc.get(), f.get()) >= 0 && avcodec_send_frame(enc.get(), nullptr) >= 0;
                    PacketPtr pkt(av_packet_alloc());
                    bool got = false;
                    while (ok && avcodec_receive_packet(enc.get(), pkt.get()) >= 0) {
                        got = true;
                        av_packet_unref(pkt.get());
                    }
                    ok = ok && got;
                }
            }
            if (ok) {
                encoders_.push_back(name);
                const std::string n = name;
                vendorEncoder = vendorEncoder || n == "h264_nvenc" || n == "h264_qsv" || n == "h264_amf";
            }
            else spdlog::info("encoder {} is not usable on this machine{}", name, err.empty() ? "" : ": " + err);
        }
        spdlog::info("FFmpeg {} ready in {} ms; encoders: {}", av_version_info(),
                     std::chrono::duration_cast<std::chrono::milliseconds>(Clock::now() - t0).count(), join(encoders_));
    }

    std::vector<std::string> encoders() const override { return encoders_; }

    void start(const v1::LiveSource& source, const v1::OutputSettings& output, EngineCallbacks callbacks) override {
        stop();
        source_ = source;
        output_ = output;
        cb_ = std::move(callbacks);
        resetStats();
        running_ = true;
        failed_ = false;
        lastTick_ = nowUnixMs();
        thread_ = std::thread([this] { run(); });
    }

    void stop() override {
        running_ = false;
        if (thread_.joinable()) thread_.join();
    }

    void forceKeyframe() override {
        const auto now = Clock::now().time_since_epoch().count();
        const auto last = lastForcedKeyframe_.load();
        if (now - last < std::chrono::duration_cast<Clock::duration>(std::chrono::milliseconds(300)).count()) return;
        lastForcedKeyframe_ = now;
        keyframeRequested_ = true;
    }

    void fillStats(v1::RenderStats& s) override {
        std::lock_guard lock(statsMutex_);
        const auto now = Clock::now();
        const double dt = std::chrono::duration<double>(now - lastStatsAt_).count();
        uint64_t bytes = inputBytes_.load();
        if (srt_) {
            const SrtStats st = srt_->stats();
            s.set_input_packets_lost(st.packetsLost);
            s.set_input_packets_retransmitted(st.packetsRetransmitted);
            s.set_input_rtt_ms(st.rttMs);
            if (st.bytesReceived) bytes = st.bytesReceived;
        }
        const uint64_t frames = framesDecoded_.load();
        if (dt > 0.2) {
            inputKbps_ = static_cast<double>(bytes - std::min(bytes, lastBytes_)) * 8 / 1000 / dt;
            fpsIn_ = static_cast<double>(frames - std::min(frames, lastFrames_)) / dt;
            lastBytes_ = bytes;
            lastFrames_ = frames;
            lastStatsAt_ = now;
        }
        s.set_input_bytes(bytes);
        s.set_input_bitrate_kbps(inputKbps_);
        s.set_frames_decoded(frames);
        s.set_frames_dropped(framesDropped_.load());
        s.set_fps_in(fpsIn_);
        s.set_width(static_cast<uint32_t>(width_));
        s.set_height(static_cast<uint32_t>(height_));
        s.set_video_codec(videoCodec_);
        s.set_audio_codec(audioCodec_);
        s.set_audio_sample_rate(static_cast<uint32_t>(audioRate_));
        s.set_audio_channels(static_cast<uint32_t>(audioChannels_));
        s.set_encoder(encoderName_);
        s.set_output_width(static_cast<uint32_t>(outWidth_));
        s.set_output_height(static_cast<uint32_t>(outHeight_));
    }

    int64_t lastTickUnixMs() const override { return lastTick_.load(); }

private:
    static std::string join(const std::vector<std::string>& v) {
        std::string s;
        for (const auto& e : v) s += (s.empty() ? "" : ", ") + e;
        return s.empty() ? "(none)" : s;
    }

    void fail(const std::string& message) {
        if (failed_.exchange(true)) return;
        if (running_ && cb_.onError) cb_.onError(message);
    }

    bool waitsForever() const { return source_.type() == v1::SOURCE_TYPE_SRT && source_.srt().mode() == v1::SRT_MODE_LISTENER; }

    // ---- engine thread ---------------------------------------------------------------------------

    void run() {
        try {
            if (source_.type() == v1::SOURCE_TYPE_WEBRTC) runWhep();
            else runFormat();
        } catch (const std::exception& e) {
            if (running_) fail(e.what());
        }
        closeCodecs();
        {
            std::lock_guard lock(statsMutex_);
            srt_.reset();
        }
    }

    static int interruptCb(void* opaque) {
        auto* self = static_cast<FfEngine*>(opaque);
        self->lastTick_ = nowUnixMs();
        if (!self->running_) return 1;
        const auto now = Clock::now();
        if (now > self->ioDeadline_.load()) return 1;
        return 0;
    }

    void armIoDeadline(std::chrono::milliseconds d) { ioDeadline_ = Clock::now() + d; }

    void runFormat() {
        AVFormatContext* raw = avformat_alloc_context();
        raw->interrupt_callback = {&FfEngine::interruptCb, this};
        raw->flags |= AVFMT_FLAG_NOBUFFER | AVFMT_FLAG_DISCARD_CORRUPT;
        const AVInputFormat* fmt = nullptr;
        std::string url = source_.url();
        armIoDeadline(std::chrono::seconds(15));
        if (source_.type() == v1::SOURCE_TYPE_SRT) {
            auto srt = std::make_unique<SrtAvio>(source_, [this] {
                lastTick_ = nowUnixMs();
                return !running_.load();
            });
            srt->open();  // listener: blocks until a caller connects (interruptible)
            armIoDeadline(std::chrono::seconds(15));
            raw->pb = srt->avio();
            fmt = av_find_input_format("mpegts");
            url.clear();
            std::lock_guard lock(statsMutex_);
            srt_ = std::move(srt);
        }
        AVDictionary* opts = nullptr;
        for (const auto& [k, v] : ffmpegInputOptions(source_)) av_dict_set(&opts, k.c_str(), v.c_str(), 0);
        int r = avformat_open_input(&raw, url.c_str(), fmt, &opts);
        av_dict_free(&opts);
        if (r < 0) throw std::runtime_error("cannot open the source: " + averr(r));  // raw is freed on failure
        std::unique_ptr<AVFormatContext, FormatDeleter> fmtCtx(raw);
        r = avformat_find_stream_info(raw, nullptr);
        if (r < 0) throw std::runtime_error("cannot read stream information: " + averr(r));

        const int vIdx = av_find_best_stream(raw, AVMEDIA_TYPE_VIDEO, -1, -1, nullptr, 0);
        const int aIdx = av_find_best_stream(raw, AVMEDIA_TYPE_AUDIO, -1, vIdx, nullptr, 0);
        if (vIdx < 0) throw std::runtime_error("the source has no video stream");
        for (unsigned i = 0; i < raw->nb_streams; ++i) {
            raw->streams[i]->discard = (static_cast<int>(i) == vIdx || static_cast<int>(i) == aIdx) ? AVDISCARD_DEFAULT : AVDISCARD_ALL;
        }
        AVStream* vs = raw->streams[vIdx];
        AVStream* as = aIdx >= 0 ? raw->streams[aIdx] : nullptr;
        openVideoDecoder(vs->codecpar, vs->time_base, av_guess_frame_rate(raw, vs, nullptr));
        if (as) openAudioDecoder(as->codecpar, as->time_base);

        PacketPtr pkt(av_packet_alloc());
        armIoDeadline(std::chrono::seconds(15));
        while (running_) {
            lastTick_ = nowUnixMs();
            r = av_read_frame(raw, pkt.get());
            if (r == AVERROR(EAGAIN)) continue;
            if (r < 0) {
                if (!running_) break;
                if (r == AVERROR_EOF) throw std::runtime_error("the source ended the stream");
                if (r == AVERROR_EXIT) throw std::runtime_error("the source stopped sending data");
                throw std::runtime_error("reading the source failed: " + averr(r));
            }
            inputBytes_ += static_cast<uint64_t>(pkt->size);
            if (pkt->stream_index == vIdx) {
                armIoDeadline(std::chrono::seconds(5));
                decodeVideo(pkt.get());
            } else if (pkt->stream_index == aIdx) {
                decodeAudio(pkt.get());
            }
            av_packet_unref(pkt.get());
            checkVideoTimeout();
        }
    }

    void runWhep() {
        WhepInput input(source_, [this](const std::string& reason) { fail(reason); });
        input.connect();
        {
            AVCodecParameters* vp = avcodec_parameters_alloc();
            vp->codec_type = AVMEDIA_TYPE_VIDEO;
            vp->codec_id = AV_CODEC_ID_H264;
            openVideoDecoder(vp, AVRational{1, 90000}, AVRational{30, 1});
            avcodec_parameters_free(&vp);
            AVCodecParameters* ap = avcodec_parameters_alloc();
            ap->codec_type = AVMEDIA_TYPE_AUDIO;
            ap->codec_id = AV_CODEC_ID_OPUS;
            ap->sample_rate = 48000;
            av_channel_layout_default(&ap->ch_layout, 2);
            openAudioDecoder(ap, AVRational{1, 48000});
            avcodec_parameters_free(&ap);
        }
        RtpUnwrapper vts, ats;
        PacketPtr pkt(av_packet_alloc());
        const auto started = Clock::now();
        auto lastKeyRequest = Clock::time_point{};
        while (running_ && !failed_) {
            lastTick_ = nowUnixMs();
            WhepInput::Packet p;
            if (input.pop(p, std::chrono::milliseconds(100))) {
                av_new_packet(pkt.get(), static_cast<int>(p.data.size()));
                std::memcpy(pkt->data, p.data.data(), p.data.size());
                inputBytes_ += p.data.size();
                if (p.video) {
                    pkt->pts = pkt->dts = vts.unwrap(p.rtpTs);
                    decodeVideo(pkt.get());
                } else {
                    pkt->pts = pkt->dts = ats.unwrap(p.rtpTs);
                    decodeAudio(pkt.get());
                }
                av_packet_unref(pkt.get());
            }
            // Until the first picture decodes, keep asking the sender for an IDR.
            if (framesDecoded_ == 0 && Clock::now() - lastKeyRequest > std::chrono::seconds(1)) {
                input.requestKeyframe();
                lastKeyRequest = Clock::now();
            }
            if (framesDecoded_ == 0 && Clock::now() - started > std::chrono::seconds(15)) {
                throw std::runtime_error("no video from the WebRTC source within 15 s");
            }
            checkVideoTimeout();
        }
    }

    void checkVideoTimeout() {
        const int64_t last = lastVideoAt_.load();
        if (last != 0 && Clock::now() - Clock::time_point(Clock::duration(last)) > std::chrono::seconds(5)) {
            throw std::runtime_error("the source stopped sending video for 5 s");
        }
    }

    // ---- decoding ----------------------------------------------------------------------------------

    static AVPixelFormat pickHwFormat(AVCodecContext* ctx, const AVPixelFormat* fmts) {
        const auto want = static_cast<FfEngine*>(ctx->opaque)->hwPixFmt_;
        for (const AVPixelFormat* p = fmts; *p != AV_PIX_FMT_NONE; ++p) {
            if (*p == want) return *p;
        }
        return avcodec_default_get_format(ctx, fmts);  // unsupported stream: software decoding
    }

    // The encoder the next pipeline will most likely use (decides the decoder device).
    std::string predictedEncoder() const {
        for (const auto& e : orderEncoders(encoders_, output_.encoder())) {
            if (!failedEncoders_.contains(e)) return e;
        }
        return {};
    }

    void openVideoDecoder(const AVCodecParameters* par, AVRational tb, AVRational frameRate) {
        const AVCodec* codec = avcodec_find_decoder(par->codec_id);
        if (!codec) throw std::runtime_error(std::string("no decoder for ") + avcodec_get_name(par->codec_id));
        vdec_.reset(avcodec_alloc_context3(codec));
        avcodec_parameters_to_context(vdec_.get(), par);
        vdec_->pkt_timebase = tb;
        vdec_->flags |= AV_CODEC_FLAG_LOW_DELAY;
        vdec_->flags2 |= AV_CODEC_FLAG2_FAST;
        vdec_->thread_type = FF_THREAD_SLICE;  // frame threading adds a frame of latency per thread
        const char* hwName = nullptr;
        std::vector<std::pair<AVBufferRef*, AVHWDeviceType>> devices;
        if (cudaDevice_ && predictedEncoder() == "h264_nvenc") devices.emplace_back(cudaDevice_, AV_HWDEVICE_TYPE_CUDA);
        if (hwDevice_) devices.emplace_back(hwDevice_, AV_HWDEVICE_TYPE_D3D11VA);
        for (const auto& [device, type] : devices) {
            for (int i = 0; !hwName; ++i) {
                const AVCodecHWConfig* cfg = avcodec_get_hw_config(codec, i);
                if (!cfg) break;
                if (cfg->device_type == type && (cfg->methods & AV_CODEC_HW_CONFIG_METHOD_HW_DEVICE_CTX)) {
                    vdec_->hw_device_ctx = av_buffer_ref(device);
                    vdec_->opaque = this;
                    vdec_->get_format = &FfEngine::pickHwFormat;
                    vdec_->extra_hw_frames = 4;
                    hwPixFmt_ = cfg->pix_fmt;
                    hwName = av_hwdevice_get_type_name(type);
                }
            }
            if (hwName) break;
        }
        const int r = avcodec_open2(vdec_.get(), codec, nullptr);
        if (r < 0) throw std::runtime_error("cannot open the video decoder: " + averr(r));
        videoTb_ = tb;
        frameRate_ = frameRate.num > 0 && frameRate.den > 0 ? frameRate : AVRational{30, 1};
        std::lock_guard lock(statsMutex_);
        videoCodec_ = codec->name;
        if (par->width) width_ = par->width, height_ = par->height;
        spdlog::info("video decoder {} ({})", codec->name, hwName ? hwName : "software");
    }

    void openAudioDecoder(const AVCodecParameters* par, AVRational tb) {
        const AVCodec* codec = avcodec_find_decoder(par->codec_id);
        if (!codec) {
            spdlog::warn("no decoder for audio codec {}; playing video only", avcodec_get_name(par->codec_id));
            return;
        }
        adec_.reset(avcodec_alloc_context3(codec));
        avcodec_parameters_to_context(adec_.get(), par);
        adec_->pkt_timebase = tb;
        if (avcodec_open2(adec_.get(), codec, nullptr) < 0) {
            spdlog::warn("cannot open the audio decoder; playing video only");
            adec_.reset();
            return;
        }
        audioTb_ = tb;
        std::lock_guard lock(statsMutex_);
        audioCodec_ = codec->name;
        audioRate_ = par->sample_rate;
        audioChannels_ = par->ch_layout.nb_channels;
    }

    void decodeVideo(const AVPacket* pkt) {
        auto t0 = Clock::now();
        int r = avcodec_send_packet(vdec_.get(), pkt);
        if (r < 0 && r != AVERROR(EAGAIN)) {
            ++framesDropped_;
            return;  // corrupt packet; the decoder recovers at the next IDR
        }
        for (;;) {
            r = avcodec_receive_frame(vdec_.get(), frame_.get());
            if (r == AVERROR(EAGAIN) || r == AVERROR_EOF) return;
            if (r < 0) {
                ++framesDropped_;
                return;
            }
            ++framesDecoded_;
            lastVideoAt_ = Clock::now().time_since_epoch().count();
            addPerf(0, t0);
            processVideoFrame(frame_.get());
            t0 = Clock::now();
            av_frame_unref(frame_.get());
        }
    }

    // Per-stage timing of the video path, logged at debug level every 10 s.
    struct StageTimer {
        double sum[4] = {};
        int frames = 0;
        Clock::time_point since = Clock::now();
    } perf_;
    void addPerf(int stage, Clock::time_point t0) {
        perf_.sum[stage] += std::chrono::duration<double, std::milli>(Clock::now() - t0).count();
    }
    void reportPerf() {
        if (++perf_.frames < 30 || Clock::now() - perf_.since < std::chrono::seconds(10)) return;
        const double n = perf_.frames;
        spdlog::debug("video path per frame: decode {:.1f} ms, download {:.1f} ms, scale {:.1f} ms, encode {:.1f} ms ({} frames)",
                      perf_.sum[0] / n, perf_.sum[1] / n, perf_.sum[2] / n, perf_.sum[3] / n, perf_.frames);
        perf_ = StageTimer{};
    }

    void processVideoFrame(AVFrame* in) {
        AVFrame* src = in;
        auto t0 = Clock::now();
        if (in->hw_frames_ctx) {  // decoded on the GPU: download to system memory
            av_frame_unref(swFrame_.get());
            if (av_hwframe_transfer_data(swFrame_.get(), in, 0) < 0) {
                ++framesDropped_;
                return;
            }
            av_frame_copy_props(swFrame_.get(), in);
            src = swFrame_.get();
        }
        addPerf(1, t0);
        const int64_t ts = src->best_effort_timestamp != AV_NOPTS_VALUE ? src->best_effort_timestamp : src->pts;
        const int64_t frameUs = av_rescale_q(1, av_inv_q(frameRate_), AVRational{1, 1000000});
        const int64_t inUs = ts != AV_NOPTS_VALUE ? av_rescale_q(ts, videoTb_, AVRational{1, 1000000}) : lastVideoInUs_ + frameUs;
        lastVideoInUs_ = inUs;
        int64_t outUs = mapper_.map(inUs, frameUs);
        if (outUs <= lastVideoOutUs_) outUs = lastVideoOutUs_ + 1000;  // encoders need increasing pts
        lastVideoOutUs_ = outUs;

        if (!graph_ || src->width != graphW_ || src->height != graphH_ || src->format != graphFmt_ ||
            src->chroma_location != graphChroma_) {
            buildFilterGraph(src);
        }
        src->pts = av_rescale_q(outUs, AVRational{1, 1000000}, kVideoTb);
        t0 = Clock::now();
        if (av_buffersrc_add_frame_flags(bufSrc_, src, AV_BUFFERSRC_FLAG_KEEP_REF) < 0) {
            ++framesDropped_;
            return;
        }
        while (av_buffersink_get_frame(bufSink_, filtered_.get()) >= 0) {
            addPerf(2, t0);
            t0 = Clock::now();
            encodeVideo(filtered_.get());
            addPerf(3, t0);
            av_frame_unref(filtered_.get());
            t0 = Clock::now();
        }
        reportPerf();
    }

    void buildFilterGraph(const AVFrame* f) {
        graph_.reset(avfilter_graph_alloc());
        graphW_ = f->width;
        graphH_ = f->height;
        graphFmt_ = f->format;
        graphChroma_ = f->chroma_location;
        AVRational sar = f->sample_aspect_ratio.num > 0 ? f->sample_aspect_ratio : AVRational{1, 1};
        const int displayW = static_cast<int>(av_rescale(f->width, sar.num, sar.den));
        const auto [w, h] = fitOutputSize(displayW, f->height, static_cast<int>(output_.max_width() ? output_.max_width() : 1280),
                                          static_cast<int>(output_.max_height() ? output_.max_height() : 720));
        const bool interlaced = (f->flags & AV_FRAME_FLAG_INTERLACED) != 0;
        const std::string srcArgs = "video_size=" + std::to_string(f->width) + "x" + std::to_string(f->height) +
                                    ":pix_fmt=" + std::to_string(f->format) + ":time_base=1/90000:pixel_aspect=" +
                                    std::to_string(sar.num) + "/" + std::to_string(sar.den);
        avfilter_graph_create_filter(&bufSrc_, avfilter_get_by_name("buffer"), "in", srcArgs.c_str(), nullptr, graph_.get());
        if (AVBufferSrcParameters* par = av_buffersrc_parameters_alloc()) {
            // Match every frame property, or the buffer source warns and reconfigures on the first frame.
            par->format = f->format;
            par->width = f->width;
            par->height = f->height;
            par->time_base = kVideoTb;
            par->sample_aspect_ratio = sar;
            par->color_space = f->colorspace;
            par->color_range = f->color_range;
            par->chroma_location = f->chroma_location;
            av_buffersrc_parameters_set(bufSrc_, par);
            av_free(par);
        }
        avfilter_graph_create_filter(&bufSink_, avfilter_get_by_name("buffersink"), "out", nullptr, nullptr, graph_.get());
        std::string desc = interlaced ? "yadif=mode=send_frame:parity=auto:deint=interlaced," : "";
        desc += "scale=" + std::to_string(w) + ":" + std::to_string(h) + ":flags=bilinear,setsar=1,format=nv12";
        AVFilterInOut* outputs = avfilter_inout_alloc();
        AVFilterInOut* inputs = avfilter_inout_alloc();
        outputs->name = av_strdup("in");
        outputs->filter_ctx = bufSrc_;
        inputs->name = av_strdup("out");
        inputs->filter_ctx = bufSink_;
        int r = avfilter_graph_parse_ptr(graph_.get(), desc.c_str(), &inputs, &outputs, nullptr);
        avfilter_inout_free(&inputs);
        avfilter_inout_free(&outputs);
        if (r >= 0) r = avfilter_graph_config(graph_.get(), nullptr);
        if (r < 0) throw std::runtime_error("cannot build the scaler: " + averr(r));

        if (venc_ && (w != outWidth_ || h != outHeight_)) venc_.reset();  // resolution change: new encoder + IDR
        {
            std::lock_guard lock(statsMutex_);
            width_ = f->width;
            height_ = f->height;
            outWidth_ = w;
            outHeight_ = h;
        }
        spdlog::info("video {}x{}{} -> {}x{}", f->width, f->height, interlaced ? " interlaced" : "", w, h);
    }

    // ---- encoding ----------------------------------------------------------------------------------

    void ensureVideoEncoder() {
        if (venc_) return;
        const int fps = std::max(1, static_cast<int>(av_q2d(frameRate_) + 0.5));
        std::string lastErr;
        for (const auto& name : orderEncoders(encoders_, output_.encoder())) {
            if (failedEncoders_.contains(name)) continue;
            std::string err;
            venc_ = openVideoEncoder(name, outWidth_, outHeight_, fps, output_, &err);
            if (venc_) {
                std::lock_guard lock(statsMutex_);
                encoderName_ = name;
                spdlog::info("encoding {}x{}@{} with {}", outWidth_, outHeight_, fps, name);
                break;
            }
            spdlog::warn("encoder {} failed to open: {}", name, err);
            failedEncoders_.insert(name);
            lastErr = err;
        }
        if (!venc_) throw std::runtime_error("no usable H.264 encoder" + (lastErr.empty() ? "" : ": " + lastErr));
        paramSets_.clear();
        keyframeRequested_ = true;
    }

    void encodeVideo(AVFrame* f) {
        ensureVideoEncoder();
        f->pict_type = AV_PICTURE_TYPE_NONE;
        if (keyframeRequested_.exchange(false)) {
            f->pict_type = AV_PICTURE_TYPE_I;
            f->flags |= AV_FRAME_FLAG_KEY;
        } else {
            f->flags &= ~AV_FRAME_FLAG_KEY;
        }
        int r = avcodec_send_frame(venc_.get(), f);
        if (r < 0 && r != AVERROR(EAGAIN)) {
            failedEncoders_.insert(encoderName_);
            throw std::runtime_error("encoder " + encoderName_ + " failed: " + averr(r) + " (falling back to the next encoder)");
        }
        while ((r = avcodec_receive_packet(venc_.get(), vpkt_.get())) >= 0) {
            emitVideo(vpkt_.get());
            av_packet_unref(vpkt_.get());
        }
    }

    void emitVideo(const AVPacket* pkt) {
        const bool key = (pkt->flags & AV_PKT_FLAG_KEY) != 0 || annexBHasIdr(pkt->data, static_cast<size_t>(pkt->size));
        const int64_t ptsUs = av_rescale_q(pkt->pts, venc_->time_base, AVRational{1, 1000000});
        if (annexBHasSps(pkt->data, static_cast<size_t>(pkt->size))) {
            paramSets_ = annexBParameterSets(pkt->data, static_cast<size_t>(pkt->size));
        } else if (paramSets_.empty() && venc_->extradata_size > 0) {
            paramSets_ = extradataToAnnexB(venc_->extradata, static_cast<size_t>(venc_->extradata_size));
        }
        if (!cb_.onVideo) return;
        if (key && !annexBHasSps(pkt->data, static_cast<size_t>(pkt->size)) && !paramSets_.empty()) {
            // Viewers that join at this IDR need SPS/PPS in front of it.
            std::vector<uint8_t> au(paramSets_);
            au.insert(au.end(), pkt->data, pkt->data + pkt->size);
            cb_.onVideo(au.data(), au.size(), ptsUs, true);
        } else {
            cb_.onVideo(pkt->data, static_cast<size_t>(pkt->size), ptsUs, key);
        }
    }

    void decodeAudio(const AVPacket* pkt) {
        if (!adec_) return;
        if (avcodec_send_packet(adec_.get(), pkt) < 0) return;
        while (avcodec_receive_frame(adec_.get(), aframe_.get()) >= 0) {
            processAudioFrame(aframe_.get());
            av_frame_unref(aframe_.get());
        }
    }

    void ensureAudioEncoder(const AVFrame* f) {
        if (aenc_ && swr_ && swrInRate_ == f->sample_rate && swrInFmt_ == f->format &&
            swrInChannels_ == f->ch_layout.nb_channels) {
            return;
        }
        if (!aenc_) {
            const AVCodec* codec = avcodec_find_encoder_by_name("libopus");
            if (!codec) throw std::runtime_error("libopus encoder missing");
            aenc_.reset(avcodec_alloc_context3(codec));
            aenc_->sample_rate = 48000;
            aenc_->sample_fmt = AV_SAMPLE_FMT_FLT;
            av_channel_layout_default(&aenc_->ch_layout, 2);
            aenc_->bit_rate = 96000;
            aenc_->time_base = AVRational{1, 48000};
            setOpt(aenc_->priv_data, "application", "lowdelay");
            setOpt(aenc_->priv_data, "frame_duration", "20");
            const int r = avcodec_open2(aenc_.get(), codec, nullptr);
            if (r < 0) throw std::runtime_error("cannot open the Opus encoder: " + averr(r));
            fifo_.reset(av_audio_fifo_alloc(AV_SAMPLE_FMT_FLT, 2, 4800));
        }
        SwrContext* swr = nullptr;
        AVChannelLayout out;
        av_channel_layout_default(&out, 2);
        AVChannelLayout in;
        if (f->ch_layout.order == AV_CHANNEL_ORDER_UNSPEC) av_channel_layout_default(&in, f->ch_layout.nb_channels);
        else av_channel_layout_copy(&in, &f->ch_layout);
        swr_alloc_set_opts2(&swr, &out, AV_SAMPLE_FMT_FLT, 48000, &in, static_cast<AVSampleFormat>(f->format), f->sample_rate, 0,
                            nullptr);
        av_channel_layout_uninit(&in);
        if (!swr || swr_init(swr) < 0) {
            swr_free(&swr);
            throw std::runtime_error("cannot convert the audio format");
        }
        swr_.reset(swr);
        swrInRate_ = f->sample_rate;
        swrInFmt_ = f->format;
        swrInChannels_ = f->ch_layout.nb_channels;
        std::lock_guard lock(statsMutex_);
        audioRate_ = f->sample_rate;
        audioChannels_ = f->ch_layout.nb_channels;
    }

    void processAudioFrame(const AVFrame* f) {
        ensureAudioEncoder(f);
        const int64_t ts = f->best_effort_timestamp != AV_NOPTS_VALUE ? f->best_effort_timestamp : f->pts;
        if (ts != AV_NOPTS_VALUE) {
            const int64_t inUs = av_rescale_q(ts, audioTb_, AVRational{1, 1000000});
            const int64_t durUs = f->sample_rate ? int64_t(f->nb_samples) * 1000000 / f->sample_rate : 20000;
            const int64_t mapped = mapper_.map(inUs, durUs);
            // (Re)anchor the Opus timeline at the first frame and whenever it drifts > 100 ms.
            const int64_t fifoUs = int64_t(av_audio_fifo_size(fifo_.get())) * 1000000 / 48000;
            const int64_t expected = audioBaseUs_ + audioSamplesOut_ * 1000000 / 48000 + fifoUs;
            if (!audioAnchored_ || std::llabs(mapped - expected) > 100000) {
                audioAnchored_ = true;
                audioBaseUs_ = mapped - fifoUs;
                audioSamplesOut_ = 0;
            }
        }
        const int maxOut = swr_get_out_samples(swr_.get(), f->nb_samples);
        if (maxOut <= 0) return;
        convBuf_.resize(static_cast<size_t>(maxOut) * 2);
        uint8_t* outPtr = reinterpret_cast<uint8_t*>(convBuf_.data());
        const int n = swr_convert(swr_.get(), &outPtr, maxOut, const_cast<const uint8_t**>(f->extended_data), f->nb_samples);
        if (n <= 0) return;
        void* planes[1] = {convBuf_.data()};
        av_audio_fifo_write(fifo_.get(), planes, n);
        while (av_audio_fifo_size(fifo_.get()) >= 960) {
            FramePtr chunk(av_frame_alloc());
            chunk->nb_samples = 960;
            chunk->format = AV_SAMPLE_FMT_FLT;
            chunk->sample_rate = 48000;
            av_channel_layout_default(&chunk->ch_layout, 2);
            av_frame_get_buffer(chunk.get(), 0);
            av_audio_fifo_read(fifo_.get(), reinterpret_cast<void**>(chunk->data), 960);
            chunk->pts = audioPts_;
            audioPts_ += 960;
            const int64_t ptsUs = audioBaseUs_ + audioSamplesOut_ * 1000000 / 48000;
            audioSamplesOut_ += 960;
            if (avcodec_send_frame(aenc_.get(), chunk.get()) < 0) continue;
            while (avcodec_receive_packet(aenc_.get(), apkt_.get()) >= 0) {
                if (cb_.onAudio) cb_.onAudio(apkt_->data, static_cast<size_t>(apkt_->size), ptsUs);
                av_packet_unref(apkt_.get());
            }
        }
    }

    void closeCodecs() {
        graph_.reset();
        bufSrc_ = bufSink_ = nullptr;
        graphW_ = graphH_ = 0;
        graphFmt_ = -1;
        vdec_.reset();
        adec_.reset();
        venc_.reset();
        aenc_.reset();
        swr_.reset();
        fifo_.reset();
        swrInRate_ = swrInFmt_ = swrInChannels_ = -1;
    }

    void resetStats() {
        std::lock_guard lock(statsMutex_);
        inputBytes_ = 0;
        framesDecoded_ = 0;
        framesDropped_ = 0;
        lastVideoAt_ = 0;
        lastBytes_ = lastFrames_ = 0;
        inputKbps_ = fpsIn_ = 0;
        lastStatsAt_ = Clock::now();
        width_ = height_ = outWidth_ = outHeight_ = 0;
        audioRate_ = audioChannels_ = 0;
        videoCodec_.clear();
        audioCodec_.clear();
        encoderName_.clear();
        mapper_.reset();
        lastVideoInUs_ = 0;
        lastVideoOutUs_ = -1;
        audioAnchored_ = false;
        audioBaseUs_ = audioSamplesOut_ = audioPts_ = 0;
        paramSets_.clear();
    }

    EngineEnvironment env_;
    AVBufferRef* hwDevice_ = nullptr;    // D3D11VA
    AVBufferRef* cudaDevice_ = nullptr;  // CUDA (NVDEC), when NVENC is usable
    AVPixelFormat hwPixFmt_ = AV_PIX_FMT_NONE;
    std::vector<std::string> encoders_;
    std::set<std::string> failedEncoders_;

    v1::LiveSource source_;
    v1::OutputSettings output_;
    EngineCallbacks cb_;
    std::thread thread_;
    std::atomic<bool> running_{false};
    std::atomic<bool> failed_{false};
    std::atomic<int64_t> lastTick_{0};
    std::atomic<Clock::time_point> ioDeadline_{Clock::time_point::max()};
    std::atomic<bool> keyframeRequested_{false};
    std::atomic<Clock::rep> lastForcedKeyframe_{0};

    // engine-thread state
    std::unique_ptr<SrtAvio> srt_;
    CodecPtr vdec_, adec_, venc_, aenc_;
    std::unique_ptr<AVFilterGraph, GraphDeleter> graph_;
    AVFilterContext* bufSrc_ = nullptr;
    AVFilterContext* bufSink_ = nullptr;
    int graphW_ = 0, graphH_ = 0, graphFmt_ = -1;
    AVChromaLocation graphChroma_ = AVCHROMA_LOC_UNSPECIFIED;
    std::unique_ptr<SwrContext, SwrDeleter> swr_;
    std::unique_ptr<AVAudioFifo, FifoDeleter> fifo_;
    int swrInRate_ = -1, swrInFmt_ = -1, swrInChannels_ = -1;
    std::vector<float> convBuf_;
    FramePtr frame_{av_frame_alloc()}, swFrame_{av_frame_alloc()}, filtered_{av_frame_alloc()}, aframe_{av_frame_alloc()};
    PacketPtr vpkt_{av_packet_alloc()}, apkt_{av_packet_alloc()};
    AVRational videoTb_{1, 90000}, audioTb_{1, 48000}, frameRate_{30, 1};
    TimestampMapper mapper_;
    int64_t lastVideoInUs_ = 0, lastVideoOutUs_ = -1;
    bool audioAnchored_ = false;
    int64_t audioBaseUs_ = 0, audioSamplesOut_ = 0, audioPts_ = 0;
    std::vector<uint8_t> paramSets_;

    // statistics (statsMutex_ guards the non-atomic fields)
    std::mutex statsMutex_;
    std::atomic<uint64_t> inputBytes_{0}, framesDecoded_{0}, framesDropped_{0};
    std::atomic<int64_t> lastVideoAt_{0};
    uint64_t lastBytes_ = 0, lastFrames_ = 0;
    double inputKbps_ = 0, fpsIn_ = 0;
    Clock::time_point lastStatsAt_{};
    int width_ = 0, height_ = 0, outWidth_ = 0, outHeight_ = 0, audioRate_ = 0, audioChannels_ = 0;
    std::string videoCodec_, audioCodec_, encoderName_;
};

std::unique_ptr<Engine> createFfEngine(const EngineEnvironment& env) { return std::make_unique<FfEngine>(env); }

}  // namespace openplayer::render

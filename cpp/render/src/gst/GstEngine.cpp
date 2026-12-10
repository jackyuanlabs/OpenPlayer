// GStreamer playback engine (default).
//
//   uridecodebin3 (srtsrc / rtmp2src / rtspsrc / udpsrc / souphttpsrc+hlsdemux2)  |  whepclientsrc
//     -> raw video: queue -> d3d11upload -> [d3d11deinterlace] -> d3d11convert (scale, NV12)
//                   -> HW H.264 encoder (NVENC / QSV / AMF / MediaFoundation) -> h264parse -> appsink
//        (software fallback: videoconvertscale -> [deinterlace] -> x264enc / openh264enc)
//     -> raw audio: queue -> audioconvert -> audioresample (48 kHz stereo) -> opusenc -> appsink
//
// Decoding happens inside decodebin3, which ranks hardware decoders (d3d11/nvcodec/qsv) first.
#include <algorithm>
#include <atomic>
#include <chrono>
#include <filesystem>
#include <mutex>
#include <set>
#include <thread>

#include <gst/app/gstappsink.h>
#include <gst/gst.h>
#include <gst/video/video.h>
#include <spdlog/spdlog.h>

#include "Engine.h"
#include "SourceOptions.h"
#include "openplayer/Platform.h"
#include "openplayer/Util.h"

namespace openplayer::render {

namespace {

using Clock = std::chrono::steady_clock;

struct EncoderInfo {
    const char* factory;
    const char* plugin;
    bool d3d11;   // takes D3D11 memory (GPU path); otherwise system memory
    bool vendor;  // a GPU vendor's SDK encoder (NVENC, Quick Sync, AMF)
};

// Best first.
constexpr EncoderInfo kEncoders[] = {
    {"nvd3d11h264enc", "nvcodec", true, true},       {"qsvh264enc", "qsv", true, true},
    {"amfh264enc", "amfcodec", true, true},          {"mfh264enc", "mediafoundation", true, false},
    {"x264enc", "x264", false, false},               {"openh264enc", "openh264", false, false},
};

const EncoderInfo* encoderInfo(const std::string& name) {
    for (const auto& e : kEncoders) {
        if (name == e.factory) return &e;
    }
    return nullptr;
}

bool hasProperty(GstElement* el, const char* name) {
    return g_object_class_find_property(G_OBJECT_GET_CLASS(el), name) != nullptr;
}

// Sets a property from its string form if the element has it (encoders differ between versions).
void setProp(GstElement* el, const char* name, const std::string& value) {
    if (hasProperty(el, name)) gst_util_set_object_arg(G_OBJECT(el), name, value.c_str());
}

GstElement* make(const char* factory, const char* name = nullptr) {
    GstElement* e = gst_element_factory_make(factory, name);
    if (!e) throw std::runtime_error(std::string("GStreamer element missing: ") + factory);
    return e;
}

void configureEncoder(GstElement* enc, const std::string& name, const v1::OutputSettings& out, int fps) {
    const int kbps = static_cast<int>(out.bitrate_kbps() ? out.bitrate_kbps() : 4000);
    const int gop = std::max(1, static_cast<int>((out.gop_ms() ? out.gop_ms() : 2000) * std::max(fps, 1) / 1000));
    const std::string k = std::to_string(kbps);
    const std::string g = std::to_string(gop);
    if (name == "nvd3d11h264enc") {
        setProp(enc, "bitrate", k);
        setProp(enc, "max-bitrate", std::to_string(kbps * 3 / 2));
        setProp(enc, "gop-size", g);
        setProp(enc, "bframes", "0");
        setProp(enc, "rc-mode", "cbr");
        setProp(enc, "preset", "p1");
        setProp(enc, "tune", "ultra-low-latency");
        setProp(enc, "zero-reorder-delay", "true");
        setProp(enc, "repeat-sequence-header", "true");
    } else if (name == "qsvh264enc") {
        setProp(enc, "bitrate", k);
        setProp(enc, "gop-size", g);
        setProp(enc, "b-frames", "0");
        setProp(enc, "ref-frames", "1");
        setProp(enc, "rate-control", "cbr");
        setProp(enc, "target-usage", "7");
        setProp(enc, "low-latency", "true");
    } else if (name == "amfh264enc") {
        setProp(enc, "bitrate", k);
        setProp(enc, "gop-size", g);
        setProp(enc, "b-frames", "0");
        setProp(enc, "usage", "ultra-low-latency");
        setProp(enc, "rate-control", "cbr");
    } else if (name == "mfh264enc") {
        setProp(enc, "bitrate", k);
        setProp(enc, "gop-size", g);
        setProp(enc, "bframes", "0");
        setProp(enc, "rc-mode", "cbr");
        setProp(enc, "low-latency", "true");
    } else if (name == "x264enc") {
        setProp(enc, "tune", "zerolatency");
        setProp(enc, "speed-preset", "veryfast");
        setProp(enc, "bitrate", k);
        setProp(enc, "key-int-max", g);
        setProp(enc, "bframes", "0");
        setProp(enc, "byte-stream", "true");
        setProp(enc, "sliced-threads", "true");
        setProp(enc, "option-string", "repeat-headers=1:scenecut=0");
    } else if (name == "openh264enc") {
        setProp(enc, "bitrate", std::to_string(kbps * 1000));
        setProp(enc, "gop-size", g);
        setProp(enc, "complexity", "low");
        setProp(enc, "rate-control", "bitrate");
        setProp(enc, "usage-type", "camera");
    }
}

void setEncoderGop(GstElement* enc, const std::string& name, const v1::OutputSettings& out, int fps) {
    const int gop = std::max(1, static_cast<int>((out.gop_ms() ? out.gop_ms() : 2000) * std::max(fps, 1) / 1000));
    setProp(enc, name == "x264enc" ? "key-int-max" : "gop-size", std::to_string(gop));
}

std::string codecFromCaps(const GstCaps* caps) {
    if (!caps || gst_caps_is_empty(caps)) return {};
    const std::string n = gst_structure_get_name(gst_caps_get_structure(caps, 0));
    static const std::pair<const char*, const char*> kMap[] = {
        {"video/x-h264", "h264"}, {"video/x-h265", "hevc"},    {"video/mpeg", "mpeg2"},     {"video/x-vp8", "vp8"},
        {"video/x-vp9", "vp9"},   {"video/x-av1", "av1"},      {"audio/mpeg", "aac/mp3"},   {"audio/x-opus", "opus"},
        {"audio/x-ac3", "ac3"},   {"audio/x-eac3", "e-ac3"},   {"audio/x-alaw", "pcma"},    {"audio/x-mulaw", "pcmu"},
    };
    if (n == "audio/mpeg") {
        gint version = 0;
        gst_structure_get_int(gst_caps_get_structure(caps, 0), "mpegversion", &version);
        return version == 1 ? "mp3" : "aac";
    }
    for (const auto& [prefix, codec] : kMap) {
        if (n == prefix) return codec;
    }
    return n;
}

}  // namespace

class GstEngine final : public Engine {
public:
    explicit GstEngine(EngineEnvironment env) : env_(std::move(env)) {}
    ~GstEngine() override { stop(); }

    const char* name() const override { return "gstreamer"; }
    v1::Engine kind() const override { return v1::ENGINE_GSTREAMER; }

    void warmUp() override {
        const auto rt = env_.exeDir / "gstreamer";
        if (std::filesystem::exists(rt / "bin")) {
            // Private runtime: never pick up another GStreamer installed on the machine.
            platform::prependToPath(rt / "bin");
            platform::setEnv("GST_PLUGIN_SYSTEM_PATH_1_0", platform::pathToUtf8(rt / "lib" / "gstreamer-1.0"));
            platform::setEnv("GST_PLUGIN_PATH_1_0", "");
            platform::setEnv("GST_PLUGIN_SCANNER_1_0",
                             platform::pathToUtf8(rt / "libexec" / "gstreamer-1.0" / "gst-plugin-scanner.exe"));
            platform::setEnv("GIO_MODULE_DIR", platform::pathToUtf8(rt / "lib" / "gio" / "modules"));
            platform::setEnv("SSL_CERT_FILE", platform::pathToUtf8(rt / "etc" / "ssl" / "certs" / "ca-certificates.crt"));
        } else {
            spdlog::warn("no private GStreamer runtime in {}; using the system installation", platform::pathToUtf8(rt));
        }
        std::error_code ec;
        std::filesystem::create_directories(env_.dataDir, ec);
        platform::setEnv("GST_REGISTRY_1_0", platform::pathToUtf8(env_.dataDir / "gst-registry-1.28.bin"));
        platform::setEnv("GST_REGISTRY_UPDATE", "no");  // the plugin set only changes with an upgrade

        const auto t0 = Clock::now();
        GError* err = nullptr;
        if (!gst_init_check(nullptr, nullptr, &err)) {
            std::string msg = err ? err->message : "unknown error";
            g_clear_error(&err);
            throw std::runtime_error("GStreamer initialisation failed: " + msg);
        }
        // Load the plugins a Play needs now, so that the first Play does not pay for it.
        // ("mediafoundation" is deliberately absent: its plugin init activates the vendors' MFTs, after
        // which NVENC sessions fail in this process with NV_ENC_ERR_INVALID_VERSION. "qsv" and "amfcodec"
        // are loaded by probeEncoders only when no better encoder works.)
        for (const char* p : {"coreelements", "app", "playback", "typefindfunctions", "srt", "rtmp2", "flv", "rtsp",
                              "rtp", "rtpmanager", "udp", "mpegtsdemux", "videoparsersbad", "audioparsers", "libav",
                              "d3d11", "nvcodec", "x264", "openh264", "opus",
                              "videoconvertscale", "deinterlace", "audioconvert", "audioresample"}) {
            if (GstPlugin* plugin = gst_registry_find_plugin(gst_registry_get(), p)) {
                if (GstPlugin* loaded = gst_plugin_load(plugin)) gst_object_unref(loaded);
                gst_object_unref(plugin);
            }
        }
        probeEncoders();
        spdlog::info("{} ready in {} ms; encoders: {}", gst_version_string(),
                     std::chrono::duration_cast<std::chrono::milliseconds>(Clock::now() - t0).count(),
                     fmtList(encoders_));
    }

    std::vector<std::string> encoders() const override { return encoders_; }

    void start(const v1::LiveSource& source, const v1::OutputSettings& output, EngineCallbacks callbacks) override {
        stop();
        std::unique_lock lock(mutex_);
        source_ = source;
        output_ = output;
        cb_ = std::move(callbacks);
        resetStats();
        startedAt_ = Clock::now();
        waitForever_ = source.type() == v1::SOURCE_TYPE_SRT && source.srt().mode() == v1::SRT_MODE_LISTENER;

        pipeline_ = gst_pipeline_new("player");
        GstElement* demux = nullptr;
        const auto url = parseUrl(source.url());
        if (source.type() == v1::SOURCE_TYPE_WEBRTC) {
            GstElement* src = make("whepclientsrc", "src");
            GObject* signaller = nullptr;
            g_object_get(src, "signaller", &signaller, nullptr);
            if (signaller) {
                if (g_object_class_find_property(G_OBJECT_GET_CLASS(signaller), "whep-endpoint")) {
                    g_object_set(signaller, "whep-endpoint", source.url().c_str(), nullptr);
                }
                if (!source.webrtc().bearer_token().empty() &&
                    g_object_class_find_property(G_OBJECT_GET_CLASS(signaller), "auth-token")) {
                    g_object_set(signaller, "auth-token", source.webrtc().bearer_token().c_str(), nullptr);
                }
                g_object_unref(signaller);
            }
            gst_bin_add(GST_BIN(pipeline_), src);
            demux = src;
        } else if (source.type() == v1::SOURCE_TYPE_UDP && url && url->scheme == "rtp") {
            // MPEG-TS over RTP (RFC 2250, payload type 33).
            GstElement* src = make("udpsrc", "src");
            const std::string udpUri = "udp://" + (url->host.empty() ? std::string("0.0.0.0") : url->host) + ":" +
                                       std::to_string(url->port);
            g_object_set(src, "uri", udpUri.c_str(), "buffer-size", 4 * 1024 * 1024, nullptr);
            if (!source.udp().multicast_interface().empty()) {
                setProp(src, "multicast-iface", source.udp().multicast_interface());
            }
            GstCaps* caps = gst_caps_from_string("application/x-rtp,media=video,clock-rate=90000,encoding-name=MP2T,payload=33");
            g_object_set(src, "caps", caps, nullptr);
            gst_caps_unref(caps);
            GstElement* jb = make("rtpjitterbuffer");
            g_object_set(jb, "latency", 200, nullptr);
            GstElement* depay = make("rtpmp2tdepay");
            demux = make("decodebin3", "dec");
            gst_bin_add_many(GST_BIN(pipeline_), src, jb, depay, demux, nullptr);
            gst_element_link_many(src, jb, depay, demux, nullptr);
            watchInput(src);
        } else {
            demux = make("uridecodebin3", "dec");
            g_object_set(demux, "uri", source.url().c_str(), nullptr);
            if (hasProperty(demux, "use-buffering")) g_object_set(demux, "use-buffering", FALSE, nullptr);
            g_signal_connect(demux, "source-setup", G_CALLBACK(&GstEngine::onSourceSetup), this);
            gst_bin_add(GST_BIN(pipeline_), demux);
        }
        g_signal_connect(demux, "pad-added", G_CALLBACK(&GstEngine::onPadAdded), this);

        bus_ = gst_element_get_bus(pipeline_);
        running_ = true;
        failed_ = false;
        lastTick_ = nowUnixMs();
        GstElement* pipeline = pipeline_;
        lock.unlock();  // pad-added (streaming threads) takes the mutex
        const GstStateChangeReturn r = gst_element_set_state(pipeline, GST_STATE_PLAYING);
        if (r == GST_STATE_CHANGE_FAILURE) spdlog::warn("pipeline refused to start; waiting for the error message");
        busThread_ = std::thread([this] { busLoop(); });
    }

    void stop() override {
        std::unique_lock lock(mutex_);
        if (!pipeline_) return;
        running_ = false;
        lock.unlock();
        if (busThread_.joinable()) busThread_.join();
        // Without the mutex: streaming threads may need it to finish (pad-added, stats).
        gst_element_set_state(pipeline_, GST_STATE_NULL);
        lock.lock();
        if (inputElement_) gst_object_unref(inputElement_);
        if (videoEncoder_) gst_object_unref(videoEncoder_);
        if (scaleCaps_) gst_object_unref(scaleCaps_);
        scaleCaps_ = nullptr;
        if (bus_) gst_object_unref(bus_);
        gst_object_unref(pipeline_);
        inputElement_ = nullptr;
        videoEncoder_ = nullptr;
        bus_ = nullptr;
        pipeline_ = nullptr;
        videoLinked_ = false;
        audioLinked_ = false;
    }

    void forceKeyframe() override {
        std::lock_guard lock(mutex_);
        if (!videoEncoder_) return;
        const auto now = Clock::now();
        if (now - lastForcedKeyframe_ < std::chrono::milliseconds(300)) return;  // coalesce bursts of PLIs
        lastForcedKeyframe_ = now;
        if (GstPad* pad = gst_element_get_static_pad(videoEncoder_, "src")) {
            gst_pad_send_event(pad, gst_video_event_new_upstream_force_key_unit(GST_CLOCK_TIME_NONE, TRUE, ++keyCount_));
            gst_object_unref(pad);
        }
    }

    void fillStats(v1::RenderStats& s) override {
        std::lock_guard lock(mutex_);
        const auto now = Clock::now();
        const double dt = std::chrono::duration<double>(now - lastStatsAt_).count();
        const uint64_t bytes = inputBytes_.load();
        const uint64_t frames = framesDecoded_.load();
        if (dt > 0.2) {
            inputKbps_ = static_cast<double>(bytes - lastBytes_) * 8 / 1000 / dt;
            fpsIn_ = static_cast<double>(frames - lastFrames_) / dt;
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
        s.set_audio_sample_rate(audioRate_);
        s.set_audio_channels(audioChannels_);
        s.set_encoder(encoderName_);
        s.set_output_width(static_cast<uint32_t>(outWidth_));
        s.set_output_height(static_cast<uint32_t>(outHeight_));
        if (inputElement_ && hasProperty(inputElement_, "stats")) readSrtStats(s);
    }

    int64_t lastTickUnixMs() const override { return lastTick_.load(); }

private:
    // ---- warm-up ---------------------------------------------------------------------------------

    static std::string fmtList(const std::vector<std::string>& v) {
        std::string s;
        for (const auto& e : v) s += (s.empty() ? "" : ", ") + e;
        return s.empty() ? "(none)" : s;
    }

    // An encoder counts as usable when it encodes a few frames on this machine (GPU present, driver
    // new enough, session 0 allowed ...).
    void probeEncoders() {
        encoders_.clear();
        bool vendorEncoder = false;
        for (const auto& e : kEncoders) {
            const bool mf = std::string(e.factory) == "mfh264enc";
            if (mf && vendorEncoder) {
                // Media Foundation is only the fallback for GPUs without a vendor SDK encoder; keep the
                // plugin from ever loading (see warmUp), including MF decoders picked by decodebin3.
                disablePlugin("mediafoundation");
                continue;
            }
            GstElementFactory* f = gst_element_factory_find(e.factory);  // registry lookup, loads nothing
            if (!f) continue;
            gst_object_unref(f);
            if (e.vendor && vendorEncoder) {
                // A better vendor encoder already works. The plugin scanner registers a vendor encoder only
                // after finding its hardware, so list this one without loading its plugin here, and keep the
                // plugin's decoders out of decodebin3: the Quick Sync plugin's start-up corrupts the heap
                // inside Intel's runtime in about one process start in four with some drivers. The plugin
                // loads only if this encoder is chosen in Settings or the better one fails.
                encoders_.push_back(e.factory);
                disablePlugin(e.plugin);
                continue;
            }
            if (!e.d3d11) {
                encoders_.push_back(e.factory);
                continue;
            }
            const std::string desc = std::string("videotestsrc num-buffers=3 ! video/x-raw,width=320,height=180,format=NV12 ! "
                                                 "d3d11upload ! ") + e.factory + " ! fakesink";
            GError* err = nullptr;
            GstElement* p = gst_parse_launch(desc.c_str(), &err);
            if (!p) {
                g_clear_error(&err);
                continue;
            }
            gst_element_set_state(p, GST_STATE_PLAYING);
            GstBus* bus = gst_element_get_bus(p);
            GstMessage* msg = gst_bus_timed_pop_filtered(bus, 5 * GST_SECOND,
                                                         static_cast<GstMessageType>(GST_MESSAGE_EOS | GST_MESSAGE_ERROR));
            const bool ok = msg && GST_MESSAGE_TYPE(msg) == GST_MESSAGE_EOS;
            if (msg) gst_message_unref(msg);
            gst_object_unref(bus);
            gst_element_set_state(p, GST_STATE_NULL);
            gst_object_unref(p);
            if (ok) {
                encoders_.push_back(e.factory);
                vendorEncoder = vendorEncoder || !mf;
            } else {
                spdlog::info("encoder {} is not usable on this machine", e.factory);
            }
        }
    }

    static void disablePlugin(const char* plugin) {
        GList* features = gst_registry_get_feature_list_by_plugin(gst_registry_get(), plugin);
        for (GList* l = features; l; l = l->next) gst_plugin_feature_set_rank(GST_PLUGIN_FEATURE(l->data), GST_RANK_NONE);
        gst_plugin_feature_list_free(features);
    }

    // ---- pipeline construction --------------------------------------------------------------------

    static void onSourceSetup(GstElement*, GstElement* src, gpointer self) {
        static_cast<GstEngine*>(self)->configureSource(src);
    }

    void configureSource(GstElement* src) {
        GstElementFactory* f = gst_element_get_factory(src);
        const std::string factory = f ? GST_OBJECT_NAME(f) : "";
        if (factory == "srtsrc") {
            const auto& o = source_.srt();
            gst_util_set_object_arg(G_OBJECT(src), "mode", srtModeName(o.mode()));
            if (!o.passphrase().empty()) g_object_set(src, "passphrase", o.passphrase().c_str(), nullptr);
            if (o.pbkeylen() != 0) g_object_set(src, "pbkeylen", static_cast<gint>(o.pbkeylen()), nullptr);
            if (!o.stream_id().empty()) g_object_set(src, "streamid", o.stream_id().c_str(), nullptr);
            if (o.latency_ms() != 0) g_object_set(src, "latency", static_cast<gint>(o.latency_ms()), nullptr);
            setProp(src, "wait-for-connection", o.mode() == v1::SRT_MODE_LISTENER ? "true" : "false");
        } else if (factory == "rtspsrc") {
            setProp(src, "protocols", source_.rtsp().tcp() ? "tcp" : "udp+tcp");
            setProp(src, "latency", "200");
            setProp(src, "drop-on-latency", "true");
            setProp(src, "tcp-timeout", "5000000");
        } else if (factory == "udpsrc") {
            setProp(src, "buffer-size", std::to_string(4 * 1024 * 1024));
            if (!source_.udp().multicast_interface().empty()) setProp(src, "multicast-iface", source_.udp().multicast_interface());
        }
        std::lock_guard lock(mutex_);
        watchInput(src);
    }

    // Counts input bytes on the source element (and keeps srtsrc for its statistics). Caller holds mutex_.
    void watchInput(GstElement* src) {
        if (inputElement_) gst_object_unref(inputElement_);
        inputElement_ = GST_ELEMENT(gst_object_ref(src));
        if (GstPad* pad = gst_element_get_static_pad(src, "src")) {
            gst_pad_add_probe(pad, static_cast<GstPadProbeType>(GST_PAD_PROBE_TYPE_BUFFER | GST_PAD_PROBE_TYPE_BUFFER_LIST),
                              &GstEngine::countInput, this, nullptr);
            gst_object_unref(pad);
        }
    }

    static GstPadProbeReturn countInput(GstPad*, GstPadProbeInfo* info, gpointer self) {
        auto* e = static_cast<GstEngine*>(self);
        if (info->type & GST_PAD_PROBE_TYPE_BUFFER) {
            e->inputBytes_ += gst_buffer_get_size(GST_PAD_PROBE_INFO_BUFFER(info));
        } else if (info->type & GST_PAD_PROBE_TYPE_BUFFER_LIST) {
            e->inputBytes_ += gst_buffer_list_calculate_size(GST_PAD_PROBE_INFO_BUFFER_LIST(info));
        }
        return GST_PAD_PROBE_OK;
    }

    static GstPadProbeReturn countFrame(GstPad*, GstPadProbeInfo*, gpointer self) {
        ++static_cast<GstEngine*>(self)->framesDecoded_;
        return GST_PAD_PROBE_OK;
    }

    static void onPadAdded(GstElement*, GstPad* pad, gpointer self) {
        auto* e = static_cast<GstEngine*>(self);
        try {
            e->linkPad(pad);
        } catch (const std::exception& ex) {
            e->fail(std::string("cannot build the pipeline: ") + ex.what());
        }
    }

    void linkPad(GstPad* pad) {
        GstCaps* caps = gst_pad_get_current_caps(pad);
        if (!caps) caps = gst_pad_query_caps(pad, nullptr);
        const GstStructure* st = gst_caps_get_structure(caps, 0);
        const std::string kind = gst_structure_get_name(st);
        std::lock_guard lock(mutex_);
        if (!running_ || !pipeline_) {
            gst_caps_unref(caps);
            return;
        }
        if (kind.rfind("video/x-raw", 0) == 0 && !videoLinked_) {
            // Caps on a fresh decodebin3 pad are usually not fixed yet; size, frame rate and
            // interlacing are applied when the CAPS event arrives (onVideoCaps).
            buildVideoBranch(pad);
            videoLinked_ = true;
        } else if (kind.rfind("audio/x-raw", 0) == 0 && !audioLinked_) {
            buildAudioBranch(pad, st);
            audioLinked_ = true;
        }
        gst_caps_unref(caps);
    }

    std::string pickEncoder() const {
        for (const auto& e : orderEncoders(encoders_, output_.encoder())) {
            if (!failedEncoders_.contains(e)) return e;
        }
        return encoders_.empty() ? "x264enc" : encoders_.back();
    }

    void buildVideoBranch(GstPad* pad) {
        const std::string encName = pickEncoder();
        const EncoderInfo* info = encoderInfo(encName);
        const bool gpu = info && info->d3d11;
        encoderName_ = encName;
        videoGpu_ = gpu;

        GstBin* bin = GST_BIN(pipeline_);
        std::vector<GstElement*> chain;
        GstElement* queue = make("queue");
        g_object_set(queue, "max-size-buffers", 4u, "max-size-time", static_cast<guint64>(0), "max-size-bytes", 0u, nullptr);
        gst_util_set_object_arg(G_OBJECT(queue), "leaky", "downstream");
        chain.push_back(queue);
        std::string capsStr;
        // Deinterlacers pass progressive video through untouched, so they are always present.
        if (gpu) {
            chain.push_back(make("d3d11upload"));
            if (GstElementFactory* f = gst_element_factory_find("d3d11deinterlace")) {
                gst_object_unref(f);
                chain.push_back(make("d3d11deinterlace"));
            }
            chain.push_back(make("d3d11convert"));
        } else {
            chain.push_back(make("deinterlace"));
            chain.push_back(make("videoconvertscale"));
        }
        // Output size is filled in by onVideoCaps before the first buffer reaches the scaler.
        GstElement* scaleCaps = make("capsfilter");
        GstCaps* caps = gst_caps_from_string(scaleCapsString(0, 0).c_str());
        g_object_set(scaleCaps, "caps", caps, nullptr);
        gst_caps_unref(caps);
        chain.push_back(scaleCaps);

        GstElement* enc = make(encName.c_str(), "venc");
        configureEncoder(enc, encName, output_, 30);
        chain.push_back(enc);
        GstElement* profileCaps = make("capsfilter");
        caps = gst_caps_from_string("video/x-h264,profile=constrained-baseline");
        g_object_set(profileCaps, "caps", caps, nullptr);
        gst_caps_unref(caps);
        chain.push_back(profileCaps);
        GstElement* parse = make("h264parse");
        g_object_set(parse, "config-interval", -1, nullptr);
        chain.push_back(parse);
        GstElement* sink = make("appsink", "vsink");
        caps = gst_caps_from_string("video/x-h264,stream-format=byte-stream,alignment=au");
        g_object_set(sink, "caps", caps, "sync", FALSE, "max-buffers", 30u, "drop", FALSE, "emit-signals", FALSE, nullptr);
        gst_caps_unref(caps);
        GstAppSinkCallbacks cbs{};
        cbs.new_sample = &GstEngine::onVideoSample;
        gst_app_sink_set_callbacks(GST_APP_SINK(sink), &cbs, this, nullptr);
        chain.push_back(sink);

        for (auto* el : chain) gst_bin_add(bin, el);
        for (size_t i = 0; i + 1 < chain.size(); ++i) {
            if (!gst_element_link(chain[i], chain[i + 1])) {
                throw std::runtime_error(std::string("cannot link ") + GST_ELEMENT_NAME(chain[i]) + " to " +
                                         GST_ELEMENT_NAME(chain[i + 1]));
            }
        }
        for (auto* el : chain) gst_element_sync_state_with_parent(el);
        GstPad* sinkPad = gst_element_get_static_pad(queue, "sink");
        gst_pad_add_probe(sinkPad, GST_PAD_PROBE_TYPE_BUFFER, &GstEngine::countFrame, this, nullptr);
        gst_pad_add_probe(sinkPad, GST_PAD_PROBE_TYPE_EVENT_DOWNSTREAM, &GstEngine::onVideoEvent, this, nullptr);
        videoEncoder_ = GST_ELEMENT(gst_object_ref(enc));
        scaleCaps_ = GST_ELEMENT(gst_object_ref(scaleCaps));
        if (gst_pad_link(pad, sinkPad) != GST_PAD_LINK_OK) {
            gst_object_unref(sinkPad);
            throw std::runtime_error("cannot link the decoded video");
        }
        gst_object_unref(sinkPad);
    }

    std::string scaleCapsString(int w, int h) const {
        std::string c = videoGpu_ ? "video/x-raw(memory:D3D11Memory),format=NV12" : "video/x-raw,format=I420";
        if (w > 0 && h > 0) c += ",width=" + std::to_string(w) + ",height=" + std::to_string(h);
        return c + ",pixel-aspect-ratio=1/1";
    }

    static GstPadProbeReturn onVideoEvent(GstPad*, GstPadProbeInfo* info, gpointer self) {
        GstEvent* ev = GST_PAD_PROBE_INFO_EVENT(info);
        if (GST_EVENT_TYPE(ev) == GST_EVENT_CAPS) {
            GstCaps* caps = nullptr;
            gst_event_parse_caps(ev, &caps);
            static_cast<GstEngine*>(self)->onVideoCaps(caps);
        }
        return GST_PAD_PROBE_OK;
    }

    // Runs on the streaming thread before the caps travel downstream: sizes the scaler output
    // (aspect ratio from the display size, never upscaling) and sets the GOP for the frame rate.
    void onVideoCaps(const GstCaps* caps) {
        GstVideoInfo vi;
        if (!caps || !gst_video_info_from_caps(&vi, caps)) return;
        std::lock_guard lock(mutex_);
        if (!scaleCaps_ || !videoEncoder_) return;
        const int parN = vi.par_n > 0 ? vi.par_n : 1, parD = vi.par_d > 0 ? vi.par_d : 1;
        const int displayW = static_cast<int>(static_cast<int64_t>(vi.width) * parN / parD);
        const auto [w, h] = fitOutputSize(displayW, vi.height, static_cast<int>(output_.max_width() ? output_.max_width() : 1280),
                                          static_cast<int>(output_.max_height() ? output_.max_height() : 720));
        const int fps = vi.fps_n > 0 && vi.fps_d > 0 ? std::max(1, (vi.fps_n + vi.fps_d / 2) / vi.fps_d) : 30;
        if (w == outWidth_ && h == outHeight_ && fps == fps_) return;
        width_ = vi.width;
        height_ = vi.height;
        outWidth_ = w;
        outHeight_ = h;
        fps_ = fps;
        GstCaps* out = gst_caps_from_string(scaleCapsString(w, h).c_str());
        g_object_set(scaleCaps_, "caps", out, nullptr);
        gst_caps_unref(out);
        setEncoderGop(videoEncoder_, encoderName_, output_, fps);
        const bool interlaced = GST_VIDEO_INFO_IS_INTERLACED(&vi);
        spdlog::info("video {}x{}@{}{} -> {}x{} via {} ({})", vi.width, vi.height, fps, interlaced ? "i" : "p", w, h,
                     encoderName_, videoGpu_ ? "GPU" : "CPU");
    }

    void buildAudioBranch(GstPad* pad, const GstStructure*) {
        GstBin* bin = GST_BIN(pipeline_);
        GstElement* queue = make("queue");
        g_object_set(queue, "max-size-time", static_cast<guint64>(500 * GST_MSECOND), "max-size-buffers", 0u,
                     "max-size-bytes", 0u, nullptr);
        gst_util_set_object_arg(G_OBJECT(queue), "leaky", "downstream");
        GstElement* conv = make("audioconvert");
        GstElement* res = make("audioresample");
        GstElement* capsf = make("capsfilter");
        GstCaps* caps = gst_caps_from_string("audio/x-raw,rate=48000,channels=2");
        g_object_set(capsf, "caps", caps, nullptr);
        gst_caps_unref(caps);
        GstElement* enc = make("opusenc");
        setProp(enc, "bitrate", "96000");
        setProp(enc, "frame-size", "20");
        setProp(enc, "audio-type", "restricted-lowdelay");
        GstElement* sink = make("appsink", "asink");
        g_object_set(sink, "sync", FALSE, "max-buffers", 50u, "emit-signals", FALSE, nullptr);
        GstAppSinkCallbacks cbs{};
        cbs.new_sample = &GstEngine::onAudioSample;
        gst_app_sink_set_callbacks(GST_APP_SINK(sink), &cbs, this, nullptr);
        gst_bin_add_many(bin, queue, conv, res, capsf, enc, sink, nullptr);
        if (!gst_element_link_many(queue, conv, res, capsf, enc, sink, nullptr)) throw std::runtime_error("cannot link audio");
        for (GstElement* el : {queue, conv, res, capsf, enc, sink}) gst_element_sync_state_with_parent(el);
        GstPad* sinkPad = gst_element_get_static_pad(queue, "sink");
        gst_pad_add_probe(sinkPad, GST_PAD_PROBE_TYPE_EVENT_DOWNSTREAM, &GstEngine::onAudioEvent, this, nullptr);
        gst_pad_link(pad, sinkPad);
        gst_object_unref(sinkPad);
    }

    static GstPadProbeReturn onAudioEvent(GstPad*, GstPadProbeInfo* info, gpointer self) {
        GstEvent* ev = GST_PAD_PROBE_INFO_EVENT(info);
        if (GST_EVENT_TYPE(ev) == GST_EVENT_CAPS) {
            GstCaps* caps = nullptr;
            gst_event_parse_caps(ev, &caps);
            const GstStructure* st = caps ? gst_caps_get_structure(caps, 0) : nullptr;
            gint rate = 0, channels = 0;
            if (st && gst_structure_get_int(st, "rate", &rate) && gst_structure_get_int(st, "channels", &channels)) {
                auto* e = static_cast<GstEngine*>(self);
                std::lock_guard lock(e->mutex_);
                e->audioRate_ = static_cast<uint32_t>(rate);
                e->audioChannels_ = static_cast<uint32_t>(channels);
            }
        }
        return GST_PAD_PROBE_OK;
    }

    // ---- data path ----------------------------------------------------------------------------------

    static int64_t runningTimeUs(GstSample* sample, GstBuffer* buf) {
        const GstSegment* seg = gst_sample_get_segment(sample);
        GstClockTime pts = GST_BUFFER_PTS(buf);
        if (seg && GST_CLOCK_TIME_IS_VALID(pts)) pts = gst_segment_to_running_time(seg, GST_FORMAT_TIME, pts);
        return GST_CLOCK_TIME_IS_VALID(pts) ? static_cast<int64_t>(pts / 1000) : nowUnixMs() * 1000;
    }

    static GstFlowReturn onVideoSample(GstAppSink* sink, gpointer self) {
        auto* e = static_cast<GstEngine*>(self);
        GstSample* sample = gst_app_sink_pull_sample(sink);
        if (!sample) return GST_FLOW_EOS;
        GstBuffer* buf = gst_sample_get_buffer(sample);
        GstMapInfo map;
        if (buf && gst_buffer_map(buf, &map, GST_MAP_READ)) {
            const bool key = !GST_BUFFER_FLAG_IS_SET(buf, GST_BUFFER_FLAG_DELTA_UNIT);
            e->lastVideoAt_.store(Clock::now().time_since_epoch().count());
            if (e->cb_.onVideo) e->cb_.onVideo(map.data, map.size, runningTimeUs(sample, buf), key);
            gst_buffer_unmap(buf, &map);
        }
        gst_sample_unref(sample);
        return GST_FLOW_OK;
    }

    static GstFlowReturn onAudioSample(GstAppSink* sink, gpointer self) {
        auto* e = static_cast<GstEngine*>(self);
        GstSample* sample = gst_app_sink_pull_sample(sink);
        if (!sample) return GST_FLOW_EOS;
        GstBuffer* buf = gst_sample_get_buffer(sample);
        GstMapInfo map;
        if (buf && gst_buffer_map(buf, &map, GST_MAP_READ)) {
            if (e->cb_.onAudio) e->cb_.onAudio(map.data, map.size, runningTimeUs(sample, buf));
            gst_buffer_unmap(buf, &map);
        }
        gst_sample_unref(sample);
        return GST_FLOW_OK;
    }

    // ---- bus / supervision ----------------------------------------------------------------------------

    void fail(const std::string& message) {
        if (failed_.exchange(true)) return;
        if (cb_.onError) cb_.onError(message);
    }

    void busLoop() {
        while (running_) {
            lastTick_ = nowUnixMs();
            GstMessage* msg = gst_bus_timed_pop(bus_, 100 * GST_MSECOND);
            checkDataTimeout();
            if (!msg) continue;
            switch (GST_MESSAGE_TYPE(msg)) {
                case GST_MESSAGE_ERROR: {
                    GError* err = nullptr;
                    gchar* dbg = nullptr;
                    gst_message_parse_error(msg, &err, &dbg);
                    const std::string from = GST_OBJECT_NAME(GST_MESSAGE_SRC(msg));
                    std::string text = err ? err->message : "unknown error";
                    spdlog::error("pipeline error from {}: {} ({})", from, text, dbg ? dbg : "");
                    if (from == "venc") {
                        std::lock_guard lock(mutex_);
                        failedEncoders_.insert(encoderName_);
                        text = "encoder " + encoderName_ + " failed: " + text + " (falling back to the next encoder)";
                    }
                    g_clear_error(&err);
                    g_free(dbg);
                    fail(text);
                    break;
                }
                case GST_MESSAGE_EOS:
                    fail("the source ended the stream");
                    break;
                case GST_MESSAGE_WARNING: {
                    GError* err = nullptr;
                    gst_message_parse_warning(msg, &err, nullptr);
                    if (err && cb_.onLog) cb_.onLog(v1::LOG_LEVEL_WARNING, err->message);
                    g_clear_error(&err);
                    break;
                }
                case GST_MESSAGE_QOS:
                    ++framesDropped_;
                    break;
                case GST_MESSAGE_STREAM_COLLECTION: {
                    GstStreamCollection* col = nullptr;
                    gst_message_parse_stream_collection(msg, &col);
                    if (col) {
                        std::lock_guard lock(mutex_);
                        for (guint i = 0; i < gst_stream_collection_get_size(col); ++i) {
                            GstStream* s = gst_stream_collection_get_stream(col, i);
                            GstCaps* caps = gst_stream_get_caps(s);
                            const GstStreamType t = gst_stream_get_stream_type(s);
                            if (t & GST_STREAM_TYPE_VIDEO && videoCodec_.empty()) videoCodec_ = codecFromCaps(caps);
                            if (t & GST_STREAM_TYPE_AUDIO && audioCodec_.empty()) audioCodec_ = codecFromCaps(caps);
                            if (caps) gst_caps_unref(caps);
                        }
                        gst_object_unref(col);
                    }
                    break;
                }
                default:
                    break;
            }
            gst_message_unref(msg);
        }
    }

    // A connected source that delivers nothing is treated as lost (the player reconnects).
    void checkDataTimeout() {
        if (failed_) return;
        const int64_t last = lastVideoAt_.load();
        const auto now = Clock::now();
        if (last == 0) {
            if (!waitForever_ && now - startedAt_ > std::chrono::seconds(15)) fail("no video from the source within 15 s");
        } else if (now - Clock::time_point(Clock::duration(last)) > std::chrono::seconds(5)) {
            fail("the source stopped sending video for 5 s");
        }
    }

    void readSrtStats(v1::RenderStats& s) {
        GstStructure* st = nullptr;
        g_object_get(inputElement_, "stats", &st, nullptr);
        if (!st) return;
        const GstStructure* src = st;
        // Listener: per-caller statistics in "callers"; use the first caller.
        // (srtsrc stores them as a GValueArray.)
        G_GNUC_BEGIN_IGNORE_DEPRECATIONS
        if (const GValue* callers = gst_structure_get_value(st, "callers")) {
            if (G_VALUE_HOLDS(callers, G_TYPE_VALUE_ARRAY)) {
                auto* arr = static_cast<GValueArray*>(g_value_get_boxed(callers));
                if (arr && arr->n_values > 0) src = gst_value_get_structure(g_value_array_get_nth(arr, 0));
            }
        }
        G_GNUC_END_IGNORE_DEPRECATIONS
        if (src) {
            gint lost = 0, retrans = 0;
            gdouble rtt = 0;
            if (gst_structure_get_int(src, "packets-received-lost", &lost)) s.set_input_packets_lost(lost);
            if (gst_structure_get_int(src, "packets-received-retransmitted", &retrans)) s.set_input_packets_retransmitted(retrans);
            if (gst_structure_get_double(src, "rtt-ms", &rtt)) s.set_input_rtt_ms(rtt);
        }
        gst_structure_free(st);
    }

    void resetStats() {
        inputBytes_ = 0;
        framesDecoded_ = 0;
        framesDropped_ = 0;
        lastBytes_ = 0;
        lastFrames_ = 0;
        inputKbps_ = 0;
        fpsIn_ = 0;
        lastStatsAt_ = Clock::now();
        lastVideoAt_ = 0;
        width_ = height_ = outWidth_ = outHeight_ = fps_ = 0;
        audioRate_ = audioChannels_ = 0;
        videoCodec_.clear();
        audioCodec_.clear();
        encoderName_.clear();
    }

    EngineEnvironment env_;
    std::vector<std::string> encoders_;
    std::set<std::string> failedEncoders_;

    std::mutex mutex_;
    GstElement* pipeline_ = nullptr;
    GstBus* bus_ = nullptr;
    GstElement* inputElement_ = nullptr;
    GstElement* videoEncoder_ = nullptr;
    GstElement* scaleCaps_ = nullptr;
    bool videoGpu_ = false;
    int fps_ = 0;
    std::thread busThread_;
    std::atomic<bool> running_{false};
    std::atomic<bool> failed_{false};
    std::atomic<int64_t> lastTick_{0};
    bool videoLinked_ = false;
    bool audioLinked_ = false;
    bool waitForever_ = false;
    Clock::time_point startedAt_{};
    Clock::time_point lastForcedKeyframe_{};
    guint keyCount_ = 0;

    v1::LiveSource source_;
    v1::OutputSettings output_;
    EngineCallbacks cb_;

    // statistics
    std::atomic<uint64_t> inputBytes_{0};
    std::atomic<uint64_t> framesDecoded_{0};
    std::atomic<uint64_t> framesDropped_{0};
    std::atomic<int64_t> lastVideoAt_{0};
    uint64_t lastBytes_ = 0;
    uint64_t lastFrames_ = 0;
    double inputKbps_ = 0;
    double fpsIn_ = 0;
    Clock::time_point lastStatsAt_{};
    int width_ = 0, height_ = 0, outWidth_ = 0, outHeight_ = 0;
    uint32_t audioRate_ = 0, audioChannels_ = 0;
    std::string videoCodec_, audioCodec_, encoderName_;
};

std::unique_ptr<Engine> createGstEngine(const EngineEnvironment& env) { return std::make_unique<GstEngine>(env); }

}  // namespace openplayer::render

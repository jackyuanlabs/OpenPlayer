// OpenPlayerRender.exe — one process per Live Source, started by OpenPlayerManager.
//
//   OpenPlayerRender --manager 127.0.0.1:<port> --worker-id <id> --engine gstreamer|ffmpeg
//                    --parent-pid <pid> [--log-level info] [--data-dir <dir>]
//   OpenPlayerRender --warmup [--engine gstreamer|ffmpeg] [--data-dir <dir>]
//
// The one-time token comes from the OPENPLAYER_TOKEN environment variable (never the command line).
// Exit codes: 0 shutdown requested, 78 permanent failure (bad arguments, engine unusable; EX_CONFIG),
//             2 cannot reach the manager / rejected, 3 manager connection lost.
#include <cstdlib>
#include <iostream>
#include <map>
#include <string>

#include <spdlog/spdlog.h>

#include "ControlClient.h"
#include "Engine.h"
#include "Player.h"
#include "openplayer/Platform.h"
#include "openplayer/Util.h"

using namespace openplayer;
using namespace openplayer::render;

namespace {

constexpr int kExitOk = 0;
constexpr int kExitConfig = 78;  // the manager stops restarting on this code
constexpr int kExitConnect = 2;

void usage() {
    std::cerr << "usage: OpenPlayerRender --manager <host:port> --worker-id <id> --engine gstreamer|ffmpeg\n"
                 "                        [--parent-pid <pid>] [--log-level debug|info|warn|error] [--data-dir <dir>]\n"
                 "       OpenPlayerRender --warmup [--engine gstreamer|ffmpeg] [--data-dir <dir>]\n"
                 "       OpenPlayerRender --version\n";
}

std::filesystem::path defaultDataDir() {
    const std::string programData = platform::getEnv("ProgramData");
    if (!programData.empty()) return std::filesystem::path(platform::utf8ToWide(programData)) / "OpenPlayer";
    return platform::executableDir() / "data";
}

}  // namespace

int main(int argc, char** argv) {
    std::map<std::string, std::string> args;
    bool warmupOnly = false;
    for (int i = 1; i < argc; ++i) {
        const std::string a = argv[i];
        if (a == "--warmup") {
            warmupOnly = true;
        } else if (a == "--version") {
            std::cout << OPENPLAYER_VERSION << "\n";
            return kExitOk;
        } else if (a == "--help" || a == "-h") {
            usage();
            return kExitOk;
        } else if (a.rfind("--", 0) == 0 && i + 1 < argc) {
            args[a.substr(2)] = argv[++i];
        } else {
            usage();
            return kExitConfig;
        }
    }
    auto arg = [&](const std::string& k, const std::string& def = {}) {
        auto it = args.find(k);
        return it == args.end() ? def : it->second;
    };

    const std::string levelName = arg("log-level", "info");
    auto level = spdlog::level::from_str(levelName == "warning" ? "warn" : levelName);
    if (level == spdlog::level::off) level = spdlog::level::info;
    const std::string workerId = arg("worker-id", "warmup");
    initLogging("render", level);

    const std::string engineName = arg("engine", "gstreamer");
    if (engineName != "gstreamer" && engineName != "ffmpeg") {
        spdlog::error("unknown engine '{}'", engineName);
        return kExitConfig;
    }
    EngineEnvironment env;
    env.exeDir = platform::executableDir();
    env.dataDir = args.contains("data-dir") ? std::filesystem::path(platform::utf8ToWide(arg("data-dir"))) : defaultDataDir();

    // Read and remove the token before anything can spawn a child process (gst-plugin-scanner).
    const std::string token = platform::getEnv("OPENPLAYER_TOKEN");
    platform::setEnv("OPENPLAYER_TOKEN", "");

    if (!warmupOnly) {
        if (!args.contains("manager") || !args.contains("worker-id") || token.empty()) {
            spdlog::error("--manager, --worker-id and OPENPLAYER_TOKEN are required");
            usage();
            return kExitConfig;
        }
        if (args.contains("parent-pid")) {
            const auto pid = static_cast<uint32_t>(std::strtoul(arg("parent-pid").c_str(), nullptr, 10));
            // The manager cannot put us in a job object; exit with it instead of lingering as an orphan.
            if (!platform::watchProcess(pid, [] {
                    spdlog::warn("the manager process exited; exiting");
                    spdlog::default_logger()->flush();
                    std::_Exit(3);
                })) {
                spdlog::error("manager process {} not found", pid);
                return kExitConnect;
            }
        }
    }

    spdlog::info("OpenPlayerRender {} worker {} engine {} pid {}", OPENPLAYER_VERSION, workerId, engineName,
                 platform::currentPid());
    platform::tuneForMedia();

    std::unique_ptr<Engine> engine = engineName == "ffmpeg" ? createFfEngine(env) : createGstEngine(env);
    try {
        engine->warmUp();
    } catch (const std::exception& e) {
        spdlog::error("engine start-up failed: {}", e.what());
        return kExitConfig;
    }
    const auto encoders = engine->encoders();
    if (warmupOnly) {
        for (const auto& e : encoders) std::cout << e << "\n";
        return kExitOk;
    }

    ControlClient control(arg("manager"), workerId, token);
    const auto first = control.connect(std::chrono::seconds(10), engine->kind(), encoders);
    if (!first) return kExitConnect;

    int code = kExitOk;
    {
        Player player(std::move(engine), control);
        if (args.contains("debug-stop-heartbeats-after")) {
            player.setStopHeartbeatsAfter(std::strtoull(arg("debug-stop-heartbeats-after").c_str(), nullptr, 10));
        }
        code = player.run(first->configure());
    }
    control.close();
    spdlog::info("exiting with code {}", code);
    spdlog::shutdown();
    return code;
}

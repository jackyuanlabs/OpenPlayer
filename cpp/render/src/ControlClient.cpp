#include "ControlClient.h"

#include <condition_variable>

#include <spdlog/spdlog.h>

#include "openplayer/Platform.h"

namespace openplayer::render {

ControlClient::ControlClient(std::string address, std::string workerId, std::string token)
    : address_(std::move(address)), workerId_(std::move(workerId)), token_(std::move(token)) {}

ControlClient::~ControlClient() {
    if (context_) context_->TryCancel();
    if (reader_.joinable()) reader_.join();
}

std::optional<v1::ManagerCommand> ControlClient::connect(std::chrono::milliseconds timeout, v1::Engine engine,
                                                         const std::vector<std::string>& encoders) {
    // The manager listens on loopback only; the per-worker token authenticates us.
    grpc::ChannelArguments args;
    args.SetInt(GRPC_ARG_KEEPALIVE_TIME_MS, 10'000);
    args.SetInt(GRPC_ARG_KEEPALIVE_TIMEOUT_MS, 5'000);
    channel_ = grpc::CreateCustomChannel(address_, grpc::InsecureChannelCredentials(), args);
    const auto deadline = std::chrono::system_clock::now() + timeout;
    if (!channel_->WaitForConnected(deadline)) {
        spdlog::error("cannot connect to the manager at {}", address_);
        return std::nullopt;
    }
    stub_ = v1::RenderControl::NewStub(channel_);
    context_ = std::make_unique<grpc::ClientContext>();
    stream_ = stub_->Connect(context_.get());

    v1::RenderEvent hello;
    auto* h = hello.mutable_hello();
    h->set_worker_id(workerId_);
    h->set_token(token_);
    h->set_pid(platform::currentPid());
    h->set_version(OPENPLAYER_VERSION);
    h->set_engine(engine);
    for (const auto& e : encoders) h->add_encoders(e);
    if (!stream_->Write(hello)) {
        spdlog::error("the manager closed the connection during the handshake");
        return std::nullopt;
    }

    // Read() has no timeout of its own: cancel the call if Configure does not arrive in time.
    std::mutex m;
    std::condition_variable cv;
    bool done = false;
    std::thread watchdog([&] {
        std::unique_lock lock(m);
        if (!cv.wait_until(lock, deadline, [&] { return done; })) context_->TryCancel();
    });
    v1::ManagerCommand cmd;
    const bool ok = stream_->Read(&cmd);
    {
        std::lock_guard lock(m);
        done = true;
    }
    cv.notify_one();
    watchdog.join();

    if (!ok) {
        const grpc::Status st = stream_->Finish();
        spdlog::error("the manager rejected this worker: {} ({})", st.error_message(), static_cast<int>(st.error_code()));
        return std::nullopt;
    }
    if (!cmd.has_configure()) {
        spdlog::error("expected Configure as the manager's first command");
        return std::nullopt;
    }
    return cmd;
}

void ControlClient::startReader(std::function<void(const v1::ManagerCommand&)> onCommand,
                                std::function<void()> onDisconnect) {
    reader_ = std::thread([this, onCommand = std::move(onCommand), onDisconnect = std::move(onDisconnect)] {
        v1::ManagerCommand cmd;
        while (stream_->Read(&cmd)) onCommand(cmd);
        readerFinished_.store(true);
        if (!closing_.load()) onDisconnect();
    });
}

bool ControlClient::send(const v1::RenderEvent& event) {
    std::lock_guard lock(writeMutex_);
    if (!stream_ || writesDone_) return false;
    return stream_->Write(event);
}

void ControlClient::close() {
    if (!stream_) return;
    closing_.store(true);
    {
        std::lock_guard lock(writeMutex_);
        if (!writesDone_) {
            stream_->WritesDone();
            writesDone_ = true;
        }
    }
    if (!reader_.joinable()) {
        context_->TryCancel();
    } else {
        // The manager ends the call once it has seen our half-close. Don't hang forever on it.
        for (int i = 0; i < 40 && !readerFinished_.load(); ++i) {
            std::this_thread::sleep_for(std::chrono::milliseconds(50));
        }
        if (!readerFinished_.load()) context_->TryCancel();
        if (reader_.get_id() != std::this_thread::get_id()) reader_.join();
        else reader_.detach();
    }
    stream_->Finish();
    std::lock_guard lock(writeMutex_);
    stream_.reset();
}

}  // namespace openplayer::render

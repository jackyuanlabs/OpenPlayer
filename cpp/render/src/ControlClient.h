#pragma once

#include <atomic>
#include <chrono>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <vector>

#include <grpcpp/grpcpp.h>

#include "openplayer/v1/render.grpc.pb.h"

namespace openplayer::render {

// The worker side of RenderControl.Connect: one bidirectional stream to the local manager.
class ControlClient {
public:
    ControlClient(std::string address, std::string workerId, std::string token);
    ~ControlClient();

    // Connects, sends Hello and waits for the first command (Configure).
    // Returns std::nullopt (after logging why) on failure or timeout.
    std::optional<v1::ManagerCommand> connect(std::chrono::milliseconds timeout, v1::Engine engine,
                                              const std::vector<std::string>& encoders);

    // Reads further commands on a background thread. `onDisconnect` runs once when the stream ends
    // without close() having been called.
    void startReader(std::function<void(const v1::ManagerCommand&)> onCommand, std::function<void()> onDisconnect);

    // Thread-safe. Returns false if the stream is gone.
    bool send(const v1::RenderEvent& event);

    // Half-closes the stream and waits (briefly) for the manager to finish it.
    void close();

private:
    std::string address_;
    std::string workerId_;
    std::string token_;

    std::shared_ptr<grpc::Channel> channel_;
    std::unique_ptr<v1::RenderControl::Stub> stub_;
    std::unique_ptr<grpc::ClientContext> context_;
    std::unique_ptr<grpc::ClientReaderWriter<v1::RenderEvent, v1::ManagerCommand>> stream_;

    std::mutex writeMutex_;
    bool writesDone_ = false;
    std::atomic<bool> closing_{false};
    std::atomic<bool> readerFinished_{false};
    std::thread reader_;
};

}  // namespace openplayer::render

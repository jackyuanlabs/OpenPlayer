#pragma once
// Thin OS layer for the render worker (Windows).

#include <cstdint>
#include <filesystem>
#include <functional>
#include <string>

namespace openplayer::platform {

uint32_t currentPid();
std::filesystem::path executableDir();

std::wstring utf8ToWide(const std::string& s);
std::string wideToUtf8(const std::wstring& s);
std::string pathToUtf8(const std::filesystem::path& p);

// Environment of this process (and of children it starts, e.g. gst-plugin-scanner).
void setEnv(const std::string& name, const std::string& value);
std::string getEnv(const std::string& name);
void prependToPath(const std::filesystem::path& dir);

// Calls `onExit` (on a background thread) when process `pid` exits. Returns false if the process
// cannot be opened (already gone or no such pid) — `onExit` is then not called.
bool watchProcess(uint32_t pid, std::function<void()> onExit);

// Raises the timer resolution and process priority suitable for real-time media.
void tuneForMedia();

}  // namespace openplayer::platform

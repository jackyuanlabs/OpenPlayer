#include "openplayer/Platform.h"

#include <thread>
#include <vector>

#include <windows.h>
#include <timeapi.h>

#pragma comment(lib, "winmm.lib")

namespace openplayer::platform {

uint32_t currentPid() { return GetCurrentProcessId(); }

std::filesystem::path executableDir() {
    std::vector<wchar_t> buf(MAX_PATH);
    for (;;) {
        const DWORD n = GetModuleFileNameW(nullptr, buf.data(), static_cast<DWORD>(buf.size()));
        if (n == 0) return std::filesystem::current_path();
        if (n < buf.size()) return std::filesystem::path(std::wstring(buf.data(), n)).parent_path();
        buf.resize(buf.size() * 2);
    }
}

std::wstring utf8ToWide(const std::string& s) {
    if (s.empty()) return {};
    const int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0);
    std::wstring w(static_cast<size_t>(n), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), w.data(), n);
    return w;
}

std::string wideToUtf8(const std::wstring& w) {
    if (w.empty()) return {};
    const int n = WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()), nullptr, 0, nullptr, nullptr);
    std::string s(static_cast<size_t>(n), '\0');
    WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()), s.data(), n, nullptr, nullptr);
    return s;
}

std::string pathToUtf8(const std::filesystem::path& p) { return wideToUtf8(p.wstring()); }

void setEnv(const std::string& name, const std::string& value) {
    // Both the Win32 environment (child processes, LoadLibrary) and the CRT copy (getenv, used by
    // GLib/GStreamer) must see the change.
    SetEnvironmentVariableW(utf8ToWide(name).c_str(), utf8ToWide(value).c_str());
    _wputenv_s(utf8ToWide(name).c_str(), utf8ToWide(value).c_str());
}

std::string getEnv(const std::string& name) {
    const std::wstring wname = utf8ToWide(name);
    const DWORD n = GetEnvironmentVariableW(wname.c_str(), nullptr, 0);
    if (n == 0) return {};
    std::wstring v(n, L'\0');
    GetEnvironmentVariableW(wname.c_str(), v.data(), n);
    v.resize(n - 1);
    return wideToUtf8(v);
}

void prependToPath(const std::filesystem::path& dir) {
    const std::string cur = getEnv("PATH");
    setEnv("PATH", pathToUtf8(dir) + (cur.empty() ? "" : ";" + cur));
}

bool watchProcess(uint32_t pid, std::function<void()> onExit) {
    HANDLE h = OpenProcess(SYNCHRONIZE, FALSE, pid);
    if (!h) return false;
    std::thread([h, onExit = std::move(onExit)] {
        WaitForSingleObject(h, INFINITE);
        CloseHandle(h);
        onExit();
    }).detach();
    return true;
}

void tuneForMedia() {
    timeBeginPeriod(1);
    SetPriorityClass(GetCurrentProcess(), ABOVE_NORMAL_PRIORITY_CLASS);
}

}  // namespace openplayer::platform

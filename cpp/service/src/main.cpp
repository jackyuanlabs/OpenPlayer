// OpenPlayerService.exe: runs OpenPlayerManager.exe as the Windows service "OpenPlayer".
//
//   OpenPlayerService install [--start]   register (or update) the service; auto start, restart on failure
//   OpenPlayerService uninstall           stop and remove the service
//   OpenPlayerService start | stop        start or stop the installed service and wait
//   OpenPlayerService console             run in the foreground (Ctrl+C stops), for troubleshooting
//   (no arguments)                        entry point used by the Service Control Manager
//
// Data folder: %ProgramData%\OpenPlayer (manager.json, logs), or the OPENPLAYER_DATA variable.
//
// The manager runs inside a Job Object that kills every process in it when the service ends, so
// render workers can never be left behind. A graceful stop closes the manager's stdin (it was
// started with --stop-on-stdin-close), waits for it to shut its workers down, and then ends the
// job. If the manager exits on its own, it is started again with backoff, or at once when it exits
// with kExitRestart (a restart asked for in the web interface, --restartable). Its output goes to
// %ProgramData%\OpenPlayer\logs\manager.log, rotated at 10 MiB (5 files kept).
#include <windows.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdio>
#include <filesystem>
#include <string>
#include <thread>

namespace {

namespace fs = std::filesystem;
using namespace std::chrono_literals;

constexpr wchar_t kServiceName[] = L"OpenPlayer";
constexpr wchar_t kDisplayName[] = L"OpenPlayer";
constexpr wchar_t kDescription[] =
    L"OpenPlayer live-stream player: web interface (HTTPS) and the render processes that play live sources.";
constexpr DWORD kStopTimeoutMs = 20'000;   // graceful manager shutdown before the job is killed
constexpr DWORD kExitRestart = 75;         // OpenPlayerManager: "start me again" (Settings: Restart service)
constexpr std::uintmax_t kLogMaxBytes = 10ull << 20;
constexpr int kLogFiles = 5;

SERVICE_STATUS_HANDLE g_statusHandle = nullptr;
SERVICE_STATUS g_status{};
HANDLE g_stopEvent = nullptr;

fs::path exeDir() {
    std::wstring buf(MAX_PATH, L'\0');
    for (;;) {
        const DWORD n = GetModuleFileNameW(nullptr, buf.data(), static_cast<DWORD>(buf.size()));
        if (n < buf.size()) {
            buf.resize(n);
            break;
        }
        buf.resize(buf.size() * 2);
    }
    return fs::path(buf).parent_path();
}

// %ProgramData%\OpenPlayer, or OPENPLAYER_DATA (portable installs and tests).
fs::path dataDir() {
    wchar_t buf[MAX_PATH];
    DWORD n = GetEnvironmentVariableW(L"OPENPLAYER_DATA", buf, MAX_PATH);
    if (n > 0 && n < MAX_PATH) return fs::path(buf);
    n = GetEnvironmentVariableW(L"ProgramData", buf, MAX_PATH);
    return fs::path(n > 0 && n < MAX_PATH ? buf : L"C:\\ProgramData") / L"OpenPlayer";
}

std::wstring lastErrorText(DWORD err = GetLastError()) {
    wchar_t* msg = nullptr;
    FormatMessageW(FORMAT_MESSAGE_ALLOCATE_BUFFER | FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS, nullptr, err, 0,
                   reinterpret_cast<wchar_t*>(&msg), 0, nullptr);
    std::wstring s = msg ? msg : L"unknown error";
    if (msg) LocalFree(msg);
    while (!s.empty() && (s.back() == L'\n' || s.back() == L'\r' || s.back() == L' ')) s.pop_back();
    return s + L" (" + std::to_wstring(err) + L")";
}

// ---- rotating log -----------------------------------------------------------------------------

class RotatingLog {
public:
    explicit RotatingLog(fs::path file) : file_(std::move(file)) {
        std::error_code ec;
        fs::create_directories(file_.parent_path(), ec);
        open();
    }
    ~RotatingLog() {
        if (h_ != INVALID_HANDLE_VALUE) CloseHandle(h_);
    }

    void write(const char* data, DWORD size) {
        if (h_ == INVALID_HANDLE_VALUE) return;
        DWORD written = 0;
        WriteFile(h_, data, size, &written, nullptr);
        size_ += written;
        if (size_ >= kLogMaxBytes) rotate();
    }

    void line(const std::string& text) {
        SYSTEMTIME t;
        GetLocalTime(&t);
        char prefix[64];
        const int n = std::snprintf(prefix, sizeof prefix, "%04d-%02d-%02d %02d:%02d:%02d.%03d [service] ", t.wYear, t.wMonth, t.wDay,
                                    t.wHour, t.wMinute, t.wSecond, t.wMilliseconds);
        const std::string s = std::string(prefix, n) + text + "\r\n";
        write(s.data(), static_cast<DWORD>(s.size()));
    }

private:
    void open() {
        h_ = CreateFileW(file_.c_str(), FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_ALWAYS,
                         FILE_ATTRIBUTE_NORMAL, nullptr);
        LARGE_INTEGER sz{};
        size_ = h_ != INVALID_HANDLE_VALUE && GetFileSizeEx(h_, &sz) ? static_cast<std::uintmax_t>(sz.QuadPart) : 0;
    }

    void rotate() {
        CloseHandle(h_);
        h_ = INVALID_HANDLE_VALUE;
        std::error_code ec;
        const auto numbered = [&](int i) { return fs::path(file_).replace_extension(L"." + std::to_wstring(i) + file_.extension().wstring()); };
        fs::remove(numbered(kLogFiles - 1), ec);
        for (int i = kLogFiles - 2; i >= 1; --i) fs::rename(numbered(i), numbered(i + 1), ec);
        fs::rename(file_, numbered(1), ec);
        open();
    }

    fs::path file_;
    HANDLE h_ = INVALID_HANDLE_VALUE;
    std::uintmax_t size_ = 0;
};

std::string narrow(const std::wstring& w) {
    if (w.empty()) return {};
    const int n = WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()), nullptr, 0, nullptr, nullptr);
    std::string s(n, '\0');
    WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()), s.data(), n, nullptr, nullptr);
    return s;
}

// ---- the supervised manager process ----------------------------------------------------------

struct Child {
    HANDLE process = nullptr;
    HANDLE stdinWrite = nullptr;
    std::thread reader;
};

// Starts OpenPlayerManager.exe in `job` with stdin = a pipe we hold and stdout/stderr = a pipe
// copied into the log by a reader thread.
bool startManager(HANDLE job, RotatingLog& log, Child& child) {
    const fs::path manager = exeDir() / L"OpenPlayerManager.exe";
    const fs::path config = dataDir() / L"manager.json";
    SECURITY_ATTRIBUTES sa{sizeof sa, nullptr, TRUE};
    HANDLE inRead = nullptr, inWrite = nullptr, outRead = nullptr, outWrite = nullptr;
    if (!CreatePipe(&inRead, &inWrite, &sa, 0) || !CreatePipe(&outRead, &outWrite, &sa, 0)) {
        log.line("cannot create pipes: " + narrow(lastErrorText()));
        return false;
    }
    SetHandleInformation(inWrite, HANDLE_FLAG_INHERIT, 0);
    SetHandleInformation(outRead, HANDLE_FLAG_INHERIT, 0);

    STARTUPINFOEXW si{};
    si.StartupInfo.cb = sizeof si;
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = inRead;
    si.StartupInfo.hStdOutput = outWrite;
    si.StartupInfo.hStdError = outWrite;
    // Inherit only the three pipe ends.
    SIZE_T attrSize = 0;
    InitializeProcThreadAttributeList(nullptr, 1, 0, &attrSize);
    std::string attrBuf(attrSize, '\0');
    si.lpAttributeList = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(attrBuf.data());
    InitializeProcThreadAttributeList(si.lpAttributeList, 1, 0, &attrSize);
    HANDLE inherit[] = {inRead, outWrite};
    UpdateProcThreadAttribute(si.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inherit, sizeof inherit, nullptr, nullptr);

    std::wstring cmd = L"\"" + manager.wstring() + L"\" --config \"" + config.wstring() + L"\" --stop-on-stdin-close --restartable";
    PROCESS_INFORMATION pi{};
    const BOOL ok = CreateProcessW(manager.c_str(), cmd.data(), nullptr, nullptr, TRUE,
                                   CREATE_SUSPENDED | CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT, nullptr,
                                   exeDir().c_str(), &si.StartupInfo, &pi);
    const DWORD err = GetLastError();
    DeleteProcThreadAttributeList(si.lpAttributeList);
    CloseHandle(inRead);
    CloseHandle(outWrite);
    if (!ok) {
        log.line("cannot start " + narrow(manager.wstring()) + ": " + narrow(lastErrorText(err)));
        CloseHandle(inWrite);
        CloseHandle(outRead);
        return false;
    }
    if (!AssignProcessToJobObject(job, pi.hProcess)) log.line("cannot assign the manager to the job: " + narrow(lastErrorText()));
    ResumeThread(pi.hThread);
    CloseHandle(pi.hThread);
    log.line("started OpenPlayerManager (pid " + std::to_string(pi.dwProcessId) + ")");

    child.process = pi.hProcess;
    child.stdinWrite = inWrite;
    child.reader = std::thread([outRead, &log] {
        char buf[8192];
        DWORD n = 0;
        while (ReadFile(outRead, buf, sizeof buf, &n, nullptr) && n > 0) log.write(buf, n);
        CloseHandle(outRead);
    });
    return true;
}

void finishChild(Child& child) {
    if (child.reader.joinable()) child.reader.join();
    if (child.stdinWrite) CloseHandle(child.stdinWrite);
    if (child.process) CloseHandle(child.process);
    child = {};
}

// Runs until g_stopEvent is set. reportRunning is called once the manager has been started.
int runSupervisor(void (*reportRunning)(), void (*reportStopPending)(DWORD waitHintMs)) {
    RotatingLog log(dataDir() / L"logs" / L"manager.log");
    log.line(std::string("OpenPlayerService ") + OPENPLAYER_VERSION + " starting");

    HANDLE job = CreateJobObjectW(nullptr, nullptr);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof limits);

    auto backoff = 1s;
    bool reported = false;
    int exitCode = 0;
    for (;;) {
        Child child;
        const auto started = std::chrono::steady_clock::now();
        const bool ok = startManager(job, log, child);
        if (!reported) {
            reportRunning();  // even if the start failed: we keep retrying, and SCM must not time out
            reported = true;
        }
        HANDLE waits[] = {g_stopEvent, child.process};
        const DWORD r = ok ? WaitForMultipleObjects(2, waits, FALSE, INFINITE) : WaitForSingleObject(g_stopEvent, 0);

        if (r == WAIT_OBJECT_0) {  // service stop
            reportStopPending(kStopTimeoutMs + 5000);
            if (ok) {
                log.line("stopping OpenPlayerManager");
                CloseHandle(child.stdinWrite);  // --stop-on-stdin-close: graceful shutdown
                child.stdinWrite = nullptr;
                if (WaitForSingleObject(child.process, kStopTimeoutMs) == WAIT_TIMEOUT) {
                    log.line("OpenPlayerManager did not exit in time; ending it");
                }
            }
            TerminateJobObject(job, 0);  // anything left (manager or render processes)
            finishChild(child);
            break;
        }

        bool restartNow = false;
        if (ok) {
            DWORD code = 0;
            GetExitCodeProcess(child.process, &code);
            restartNow = code == kExitRestart;
            log.line(restartNow ? std::string("OpenPlayerManager restarting (requested from the web interface)")
                                : "OpenPlayerManager exited with code " + std::to_string(code));
            exitCode = static_cast<int>(code);
            finishChild(child);
            // Its render processes may still be shutting down: end them before a new manager starts.
            TerminateJobObject(job, 0);
            CloseHandle(job);
            job = CreateJobObjectW(nullptr, nullptr);
            SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof limits);
        }
        if (restartNow) {
            backoff = 1s;
            continue;
        }
        if (std::chrono::steady_clock::now() - started > 60s) backoff = 1s;
        log.line("restarting in " + std::to_string(backoff.count()) + " s");
        if (WaitForSingleObject(g_stopEvent, static_cast<DWORD>(std::chrono::milliseconds(backoff).count())) == WAIT_OBJECT_0) break;
        backoff = std::min(backoff * 2, std::chrono::seconds(30));
    }
    CloseHandle(job);
    log.line("OpenPlayerService stopped");
    (void)exitCode;
    return 0;
}

// ---- service plumbing -------------------------------------------------------------------------

void setStatus(DWORD state, DWORD waitHint = 0, DWORD exitCode = NO_ERROR) {
    static DWORD checkpoint = 1;
    g_status.dwServiceType = SERVICE_WIN32_OWN_PROCESS;
    g_status.dwCurrentState = state;
    g_status.dwWin32ExitCode = exitCode;
    g_status.dwWaitHint = waitHint;
    g_status.dwControlsAccepted = state == SERVICE_RUNNING ? SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN : 0;
    g_status.dwCheckPoint = (state == SERVICE_RUNNING || state == SERVICE_STOPPED) ? 0 : checkpoint++;
    if (g_statusHandle) SetServiceStatus(g_statusHandle, &g_status);
}

DWORD WINAPI controlHandler(DWORD control, DWORD, void*, void*) {
    switch (control) {
        case SERVICE_CONTROL_STOP:
        case SERVICE_CONTROL_SHUTDOWN:
            setStatus(SERVICE_STOP_PENDING, kStopTimeoutMs + 5000);
            SetEvent(g_stopEvent);
            return NO_ERROR;
        case SERVICE_CONTROL_INTERROGATE:
            return NO_ERROR;
        default:
            return ERROR_CALL_NOT_IMPLEMENTED;
    }
}

void WINAPI serviceMain(DWORD, wchar_t**) {
    g_statusHandle = RegisterServiceCtrlHandlerExW(kServiceName, controlHandler, nullptr);
    if (!g_statusHandle) return;
    setStatus(SERVICE_START_PENDING, 10'000);
    runSupervisor([] { setStatus(SERVICE_RUNNING); }, [](DWORD hint) { setStatus(SERVICE_STOP_PENDING, hint); });
    setStatus(SERVICE_STOPPED);
}

// ---- install / uninstall / start / stop -------------------------------------------------------

struct ScHandle {
    SC_HANDLE h = nullptr;
    ScHandle(SC_HANDLE v) : h(v) {}
    ~ScHandle() {
        if (h) CloseServiceHandle(h);
    }
    operator SC_HANDLE() const { return h; }
};

int fail(const std::wstring& what) {
    std::fwprintf(stderr, L"%ls: %ls\n", what.c_str(), lastErrorText().c_str());
    return 1;
}

bool waitForState(SC_HANDLE svc, DWORD wanted, DWORD timeoutMs) {
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);
    SERVICE_STATUS_PROCESS ssp{};
    DWORD needed = 0;
    while (QueryServiceStatusEx(svc, SC_STATUS_PROCESS_INFO, reinterpret_cast<BYTE*>(&ssp), sizeof ssp, &needed)) {
        if (ssp.dwCurrentState == wanted) return true;
        if (std::chrono::steady_clock::now() > deadline) return false;
        std::this_thread::sleep_for(250ms);
    }
    return false;
}

int stopService(SC_HANDLE svc) {
    SERVICE_STATUS st{};
    if (!ControlService(svc, SERVICE_CONTROL_STOP, &st) && GetLastError() != ERROR_SERVICE_NOT_ACTIVE) return fail(L"cannot stop the service");
    if (!waitForState(svc, SERVICE_STOPPED, kStopTimeoutMs + 10'000)) {
        std::fwprintf(stderr, L"the service did not stop in time\n");
        return 1;
    }
    return 0;
}

int startService(SC_HANDLE svc) {
    if (!StartServiceW(svc, 0, nullptr) && GetLastError() != ERROR_SERVICE_ALREADY_RUNNING) return fail(L"cannot start the service");
    if (!waitForState(svc, SERVICE_RUNNING, 30'000)) {
        std::fwprintf(stderr, L"the service did not start in time\n");
        return 1;
    }
    return 0;
}

int install(bool start) {
    ScHandle scm(OpenSCManagerW(nullptr, nullptr, SC_MANAGER_CREATE_SERVICE | SC_MANAGER_CONNECT));
    if (!scm) return fail(L"cannot open the service control manager (run as administrator)");
    const std::wstring bin = L"\"" + (exeDir() / L"OpenPlayerService.exe").wstring() + L"\"";
    ScHandle svc(CreateServiceW(scm, kServiceName, kDisplayName, SERVICE_ALL_ACCESS, SERVICE_WIN32_OWN_PROCESS, SERVICE_AUTO_START,
                                SERVICE_ERROR_NORMAL, bin.c_str(), nullptr, nullptr, nullptr, nullptr /* LocalSystem */, nullptr));
    if (!svc) {
        if (GetLastError() != ERROR_SERVICE_EXISTS) return fail(L"cannot create the service");
        svc.h = OpenServiceW(scm, kServiceName, SERVICE_ALL_ACCESS);
        if (!svc) return fail(L"cannot open the service");
        if (!ChangeServiceConfigW(svc, SERVICE_NO_CHANGE, SERVICE_AUTO_START, SERVICE_NO_CHANGE, bin.c_str(), nullptr, nullptr, nullptr,
                                  nullptr, nullptr, kDisplayName)) {
            return fail(L"cannot update the service");
        }
    }
    SERVICE_DESCRIPTIONW desc{const_cast<wchar_t*>(kDescription)};
    ChangeServiceConfig2W(svc, SERVICE_CONFIG_DESCRIPTION, &desc);
    // Start after the network stack and GPU drivers are up.
    SERVICE_DELAYED_AUTO_START_INFO delayed{TRUE};
    ChangeServiceConfig2W(svc, SERVICE_CONFIG_DELAYED_AUTO_START_INFO, &delayed);
    // If the service process itself dies: restart after 5 s, 5 s, then 30 s; reset after a day.
    SC_ACTION actions[] = {{SC_ACTION_RESTART, 5000}, {SC_ACTION_RESTART, 5000}, {SC_ACTION_RESTART, 30'000}};
    SERVICE_FAILURE_ACTIONSW failure{86'400, nullptr, nullptr, 3, actions};
    if (!ChangeServiceConfig2W(svc, SERVICE_CONFIG_FAILURE_ACTIONS, &failure)) return fail(L"cannot set the restart policy");
    SERVICE_FAILURE_ACTIONS_FLAG flag{TRUE};
    ChangeServiceConfig2W(svc, SERVICE_CONFIG_FAILURE_ACTIONS_FLAG, &flag);
    std::wprintf(L"service \"%ls\" installed\n", kServiceName);
    return start ? startService(svc) : 0;
}

int withService(DWORD access, int (*fn)(SC_HANDLE), bool missingOk) {
    ScHandle scm(OpenSCManagerW(nullptr, nullptr, SC_MANAGER_CONNECT));
    if (!scm) return fail(L"cannot open the service control manager (run as administrator)");
    ScHandle svc(OpenServiceW(scm, kServiceName, access));
    if (!svc) {
        if (missingOk && GetLastError() == ERROR_SERVICE_DOES_NOT_EXIST) return 0;
        return fail(L"cannot open the service");
    }
    return fn(svc);
}

int uninstall(SC_HANDLE svc) {
    SERVICE_STATUS st{};
    if (ControlService(svc, SERVICE_CONTROL_STOP, &st)) waitForState(svc, SERVICE_STOPPED, kStopTimeoutMs + 10'000);
    if (!DeleteService(svc) && GetLastError() != ERROR_SERVICE_MARKED_FOR_DELETE) return fail(L"cannot delete the service");
    std::wprintf(L"service \"%ls\" removed\n", kServiceName);
    return 0;
}

BOOL WINAPI consoleCtrl(DWORD) {
    SetEvent(g_stopEvent);
    return TRUE;
}

}  // namespace

int wmain(int argc, wchar_t** argv) {
    g_stopEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    const std::wstring cmd = argc > 1 ? argv[1] : L"";
    if (cmd.empty()) {
        SERVICE_TABLE_ENTRYW table[] = {{const_cast<wchar_t*>(kServiceName), serviceMain}, {nullptr, nullptr}};
        if (StartServiceCtrlDispatcherW(table)) return 0;
        if (GetLastError() != ERROR_FAILED_SERVICE_CONTROLLER_CONNECT) return fail(L"service dispatcher failed");
        std::fwprintf(stderr, L"usage: OpenPlayerService install [--start] | uninstall | start | stop | console\n");
        return 2;
    }
    if (cmd == L"install") return install(argc > 2 && std::wstring(argv[2]) == L"--start");
    if (cmd == L"uninstall") return withService(SERVICE_STOP | SERVICE_QUERY_STATUS | DELETE, uninstall, true);
    if (cmd == L"start") return withService(SERVICE_START | SERVICE_QUERY_STATUS, startService, false);
    if (cmd == L"stop") return withService(SERVICE_STOP | SERVICE_QUERY_STATUS, stopService, true);
    if (cmd == L"console") {
        SetConsoleCtrlHandler(consoleCtrl, TRUE);
        std::wprintf(L"running OpenPlayerManager in the foreground; log: %ls; Ctrl+C stops\n",
                     (dataDir() / L"logs" / L"manager.log").c_str());
        return runSupervisor([] {}, [](DWORD) {});
    }
    std::fwprintf(stderr, L"unknown command \"%ls\"\n", cmd.c_str());
    return 2;
}

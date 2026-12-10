#include "webrtc/HttpClient.h"

#include <algorithm>
#include <memory>
#include <sstream>
#include <stdexcept>
#include <vector>

#include <windows.h>
#include <winhttp.h>

#include "openplayer/Platform.h"

#pragma comment(lib, "winhttp.lib")

namespace openplayer::render {

namespace {

struct HandleCloser {
    void operator()(HINTERNET h) const {
        if (h) WinHttpCloseHandle(h);
    }
};
using Handle = std::unique_ptr<void, HandleCloser>;

[[noreturn]] void fail(const std::string& what) {
    throw std::runtime_error(what + " (WinHTTP error " + std::to_string(GetLastError()) + ")");
}

}  // namespace

HttpResponse httpRequest(const std::string& method, const std::string& url, const std::map<std::string, std::string>& headers,
                         const std::string& body, std::chrono::milliseconds timeout) {
    const std::wstring wurl = platform::utf8ToWide(url);
    URL_COMPONENTS uc{};
    uc.dwStructSize = sizeof(uc);
    uc.dwHostNameLength = static_cast<DWORD>(-1);
    uc.dwUrlPathLength = static_cast<DWORD>(-1);
    uc.dwExtraInfoLength = static_cast<DWORD>(-1);
    if (!WinHttpCrackUrl(wurl.c_str(), 0, 0, &uc)) fail("invalid URL " + url);
    const std::wstring host(uc.lpszHostName, uc.dwHostNameLength);
    std::wstring path(uc.lpszUrlPath, uc.dwUrlPathLength);
    path.append(uc.lpszExtraInfo, uc.dwExtraInfoLength);
    if (path.empty()) path = L"/";
    const bool https = uc.nScheme == INTERNET_SCHEME_HTTPS;

    const std::wstring agent = platform::utf8ToWide("OpenPlayer/" OPENPLAYER_VERSION);
    Handle session(WinHttpOpen(agent.c_str(), WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
                               WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0));
    if (!session) fail("WinHttpOpen failed");
    const int ms = static_cast<int>(timeout.count());
    WinHttpSetTimeouts(session.get(), ms, ms, ms, ms);
    Handle connect(WinHttpConnect(session.get(), host.c_str(), uc.nPort, 0));
    if (!connect) fail("cannot connect to " + url);
    Handle request(WinHttpOpenRequest(connect.get(), platform::utf8ToWide(method).c_str(), path.c_str(), nullptr,
                                      WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, https ? WINHTTP_FLAG_SECURE : 0));
    if (!request) fail("WinHttpOpenRequest failed");

    std::wstring hdrs;
    for (const auto& [k, v] : headers) hdrs += platform::utf8ToWide(k + ": " + v + "\r\n");
    if (!WinHttpSendRequest(request.get(), hdrs.empty() ? WINHTTP_NO_ADDITIONAL_HEADERS : hdrs.c_str(),
                            hdrs.empty() ? 0 : static_cast<DWORD>(-1L), const_cast<char*>(body.data()),
                            static_cast<DWORD>(body.size()), static_cast<DWORD>(body.size()), 0)) {
        fail(method + " " + url + " failed");
    }
    if (!WinHttpReceiveResponse(request.get(), nullptr)) fail("no response from " + url);

    HttpResponse resp;
    DWORD status = 0, size = sizeof(status);
    WinHttpQueryHeaders(request.get(), WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_HEADER_NAME_BY_INDEX,
                        &status, &size, WINHTTP_NO_HEADER_INDEX);
    resp.status = static_cast<int>(status);

    size = 0;
    WinHttpQueryHeaders(request.get(), WINHTTP_QUERY_RAW_HEADERS_CRLF, WINHTTP_HEADER_NAME_BY_INDEX, nullptr, &size,
                        WINHTTP_NO_HEADER_INDEX);
    if (GetLastError() == ERROR_INSUFFICIENT_BUFFER && size > 0) {
        std::wstring raw(size / sizeof(wchar_t), L'\0');
        if (WinHttpQueryHeaders(request.get(), WINHTTP_QUERY_RAW_HEADERS_CRLF, WINHTTP_HEADER_NAME_BY_INDEX, raw.data(),
                                &size, WINHTTP_NO_HEADER_INDEX)) {
            std::istringstream in(platform::wideToUtf8(raw.substr(0, size / sizeof(wchar_t))));
            std::string line;
            while (std::getline(in, line)) {
                if (!line.empty() && line.back() == '\r') line.pop_back();
                const auto colon = line.find(':');
                if (colon == std::string::npos) continue;
                std::string name = line.substr(0, colon);
                std::transform(name.begin(), name.end(), name.begin(), ::tolower);
                std::string value = line.substr(colon + 1);
                value.erase(0, value.find_first_not_of(' '));
                resp.headers[name] = value;
            }
        }
    }

    for (;;) {
        DWORD avail = 0;
        if (!WinHttpQueryDataAvailable(request.get(), &avail) || avail == 0) break;
        std::vector<char> buf(avail);
        DWORD read = 0;
        if (!WinHttpReadData(request.get(), buf.data(), avail, &read) || read == 0) break;
        resp.body.append(buf.data(), read);
    }
    return resp;
}

std::string resolveUrl(const std::string& base, const std::string& location) {
    if (location.find("://") != std::string::npos) return location;
    const auto schemeEnd = base.find("://");
    if (schemeEnd == std::string::npos) return location;
    const auto pathStart = base.find('/', schemeEnd + 3);
    const std::string origin = pathStart == std::string::npos ? base : base.substr(0, pathStart);
    if (!location.empty() && location.front() == '/') return origin + location;
    std::string dir = pathStart == std::string::npos ? "/" : base.substr(pathStart);
    dir = dir.substr(0, dir.find('?'));
    dir = dir.substr(0, dir.rfind('/') + 1);
    return origin + dir + location;
}

}  // namespace openplayer::render

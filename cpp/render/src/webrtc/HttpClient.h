#pragma once
// Minimal synchronous HTTP(S) client (WinHTTP) for WHEP signalling.

#include <chrono>
#include <map>
#include <string>

namespace openplayer::render {

struct HttpResponse {
    int status = 0;
    std::string body;
    std::map<std::string, std::string> headers;  // lowercase names
};

// Throws std::runtime_error on transport errors (DNS, TLS, timeout).
HttpResponse httpRequest(const std::string& method, const std::string& url, const std::map<std::string, std::string>& headers,
                         const std::string& body, std::chrono::milliseconds timeout = std::chrono::milliseconds(10000));

// Resolves a possibly relative Location header against the request URL.
std::string resolveUrl(const std::string& base, const std::string& location);

}  // namespace openplayer::render

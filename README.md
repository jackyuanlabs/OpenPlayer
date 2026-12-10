# OpenPlayer

OpenPlayer plays live streams on a Windows server or PC and shows them in a web browser.

- **Live sources:** SRT (caller, listener or rendezvous, with passphrase, key length and stream ID), WebRTC (WHEP), RTMP, RTSP, UDP/RTP (MPEG-TS, multicast) and HLS. Enter each one as an IP address and port or as a full URL.
- **Playback:** up to 8 sources at the same time, in an adaptive grid. Each tile shows its state, mute, fullscreen and statistics (input bitrate, SRT loss/RTT, decoder, encoder, browser jitter buffer).
- **Fast start:** every source has its own `OpenPlayerRender.exe` process. It waits in standby with its media engine already loaded, so Play starts in about 1.5–3 s; most of that is waiting for the source's next keyframe.
- **Two engines:** GStreamer (default) or FFmpeg, as one global setting.
- **Many viewers:** any number of browsers on the LAN can watch and control playback at the same time. Play/Stop is shared state, broadcast to every client. Roles are administrator, operator and viewer.
- **Self-healing:** each render process sends a heartbeat every second. A process that misses heartbeats for 10 s is killed and replaced. A source that was playing resumes on its own.

## How it works

```
 Browser (React)  ──HTTPS / WSS──►  OpenPlayerManager.exe  ◄──gRPC (loopback)──►  OpenPlayerRender.exe × N
       ▲                              Node.js · SQLite · auth          ingest → decode → scale → H.264/Opus
       └──────────── WebRTC (SRTP over UDP, one port per source) ─────────────────────────┘
```

**Re-encoding for the browser.** A browser cannot show raw decoded frames from another process. Each render process therefore:
1. receives the source and decodes it on the GPU;
2. deinterlaces it and scales it down to the output size (720p by default);
3. re-encodes it once as low-latency H.264 (NVENC → Quick Sync → AMF → Media Foundation → x264) plus Opus audio;
4. sends that stream to every viewer over WebRTC (WHEP signalling through the manager).

**New viewers.** A new viewer gets a keyframe immediately.

**Bandwidth.** About 4 Mbit/s per playing tile, per browser.

**State.** The manager keeps everything in SQLite:
- live sources (SRT passphrases and WHEP tokens encrypted with AES-256-GCM)
- settings, users and sessions

It supervises the render processes and serves the web UI.

## Repository layout

| Path | Contents |
|------|----------|
| `manager/` | OpenPlayerManager: Fastify HTTPS/WSS API, SQLite (`node:sqlite` + Kysely), gRPC server, render-process supervisor |
| `web/` | React 19 + Vite web UI |
| `shared/` | zod schemas and types shared by the manager and the web UI |
| `proto/` | gRPC contract between the manager and the render processes |
| `cpp/render/` | OpenPlayerRender.exe: GStreamer and FFmpeg engines, WebRTC output (libdatachannel), WHEP client, libsrt AVIO |
| `cpp/service/` | OpenPlayerService.exe: Windows service host. It runs the manager in a Job Object and restarts it on failure |
| `cpp/common/`, `cpp/tests/` | shared C++ utilities; GoogleTest tests and the `whep-probe` diagnostic tool |
| `third_party/gstreamer/` | GStreamer source (`src/`) plus the runtime, headers and libraries copied from the official MSVC build |
| `third_party/ffmpeg/` | FFmpeg source and its MSVC build |
| `installer/` | Inno Setup script and third-party notices |
| `scripts/` | dependency and packaging scripts |

## Building

### Prerequisites
- Windows 10 1809 or later (x64).
- Visual Studio 2026 (or Build Tools) with the C++ workload.
- CMake 3.25 or later.
- vcpkg at `D:\Code\vcpkg` (`VCPKG_ROOT`).
- Node.js 25 or later. The manager runs on Node 24.7+, but building the single executable needs `node --build-sea`.
- For FFmpeg: MSYS2 at `C:\msys64` with `make nasm diffutils mingw-w64-x86_64-pkgconf`.
- For the installer: Inno Setup 6 (`winget install JRSoftware.InnoSetup`).

### Third-party media libraries (once)
```powershell
# GStreamer: per-user install of the official MSVC package, then copy what OpenPlayer needs.
gstreamer-1.0-msvc-x86_64-1.28.9.exe /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /CURRENTUSER /DIR="D:\Code\gstreamer-bin\1.28.9" /TYPE=full
.\scripts\fetch-gstreamer.ps1
# FFmpeg: build the vendored source with MSVC (NVENC/NVDEC, QSV, AMF, D3D11VA, libsrt, x264, Opus).
.\scripts\build-ffmpeg.ps1
```
`sync-gstreamer.ps1` and `sync-ffmpeg.ps1` refresh the vendored source from the upstream checkouts in `D:\Code`.

### Everything else
```powershell
npm install
cd cpp
cmake --preset windows-msvc                   # configures and installs vcpkg dependencies
cmake --build build/windows-msvc --config Release
cd ..
npm run build                                 # web UI and OpenPlayerManager.exe
```

### Tests
```powershell
cd cpp; ctest --preset windows-release; cd ..   # C++: source options, WebRTC fan-out (loopback)
npm test                                        # manager: supervisor (heartbeats, TTL kill, backoff), API, auth
npm run typecheck
```

## Running from source
```powershell
copy manager\config\manager.example.json manager\config\manager.json
npm run create-admin -- --username admin       # prints a generated password
npm start                                       # https://localhost:8443
npm run dev:web                                 # optional: Vite dev server with hot reload, proxies /api
```

## Installer
```powershell
.\scripts\package.ps1          # builds everything, stages build\package\OpenPlayer, compiles build\installer\*.exe
```

**What the installer does:**
- Installs to `C:\Program Files\OpenPlayer` and keeps data in `C:\ProgramData\OpenPlayer`. That folder holds `manager.json`, `openplayer.db`, certificates and logs, and only SYSTEM and administrators can read it.
- Asks for the HTTPS port and the `admin` password.
- Installs the Visual C++ runtime if it is missing.
- Pre-builds the GStreamer plugin registry.
- Registers the auto-starting `OpenPlayer` service.
- The service adds Windows Firewall rules when it starts: TCP for the web interface, and UDP for the render processes (WebRTC video plus SRT/UDP sources). The rules cover domain, private and public networks by default; change this under **Settings → Security**.

**Upgrades** keep the configuration and users.

**Uninstall** asks whether to delete the data.

**Silent install:**
```
OpenPlayer-0.1.0-x64-setup.exe /VERYSILENT /SUPPRESSMSGBOXES /PORT=8443 /ADMINPASSWORDFILE=<file>
```
- The password file holds the password on its first line. Setup reads it and leaves it in place, so delete it afterwards.
- `/ADMINPASSWORD=<password>` also works. Avoid it with `/LOG`, because Setup writes its command line, password included, to the log.
- A silent upgrade needs neither the port nor the password.

## Using it from other computers
1. Open `https://<server-ip>:<port>` in Chrome, Edge or Firefox. The port is the one chosen in the installer (default 8443). **Settings → Security** must allow other computers, which is the default.
2. The built-in certificate is self-signed, so browsers warn once. To avoid the warning, install your organisation's certificate under **Settings → HTTPS certificate**.
3. Video uses UDP ports 50000 and up, one per source; this is configurable in **Settings → Network**. On PCs with several network adapters or VPNs, restrict **Advertised addresses** to the LAN address.

**Settings that apply after a restart:** the **API port** (Settings → Network) and the firewall options (Settings → Security). Other settings apply at once. Administrators can restart the service with **Restart service** on the Settings page; the page follows the service to its new port. If the new port cannot be used, the service falls back to the port in `manager.json` and the Settings page says so.

## Troubleshooting
- **Logs:**
  - `C:\ProgramData\OpenPlayer\logs\manager.log` for the manager and the service.
  - `logs\<source-id>.log` for each render process; also shown under **Live sources → Logs**.
- **Run in the foreground** (stop the service first): `OpenPlayerService.exe console`
- **Detected encoders:** `OpenPlayerRender.exe --warmup --engine gstreamer` (or `--engine ffmpeg`).
- **Test a WHEP endpoint** from the command line: `whep-probe <url> --seconds 5 [--bearer <token>]` (built with the tests).

## License
GPL-3.0-or-later (see `LICENSE`). The bundled GStreamer, FFmpeg and other components are under their own licenses; see `installer/THIRD_PARTY_NOTICES.txt`.

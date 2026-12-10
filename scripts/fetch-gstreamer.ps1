<#
.SYNOPSIS
  Copies the parts of an official GStreamer MSVC x86_64 install that OpenPlayer needs into
  third_party/gstreamer (headers, import libraries, an allow-listed plugin set and the complete
  DLL dependency closure of those plugins).

.DESCRIPTION
  The official Windows package (gstreamer-1.0-msvc-x86_64-<ver>.exe) is ~2 GB installed; the
  player needs a fraction of it. Get the package once (per-user install, no admin rights):

    gstreamer-1.0-msvc-x86_64-1.28.9.exe /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /CURRENTUSER
        /DIR="D:\Code\gstreamer-bin\1.28.9" /TYPE=full

  then run this script. Output layout (all gitignored; UPSTREAM.txt is tracked):

    third_party/gstreamer/include/                 gstreamer-1.0, glib-2.0, glibconfig.h
    third_party/gstreamer/lib/                     import libraries (gstreamer-1.0.lib, ...)
    third_party/gstreamer/runtime/bin/             DLLs + gst-inspect/gst-launch (diagnostics)
    third_party/gstreamer/runtime/lib/gstreamer-1.0/  plugins
    third_party/gstreamer/runtime/lib/gio/modules/ TLS for HTTPS sources (HLS, WHEP)
    third_party/gstreamer/runtime/libexec/gstreamer-1.0/gst-plugin-scanner.exe
    third_party/gstreamer/runtime/etc/ssl/certs/ca-certificates.crt

  The render worker loads this runtime from the "gstreamer" folder next to OpenPlayerRender.exe.
#>
param(
    [string]$GstRoot = 'D:\Code\gstreamer-bin\1.28.9',
    [string]$Version = '1.28.9'
)
$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot
$dest = Join-Path $repo 'third_party\gstreamer'
if (-not (Test-Path "$GstRoot\bin\gstreamer-1.0-0.dll")) { throw "GStreamer not found at $GstRoot" }

# Plugins (lib/gstreamer-1.0/gst<name>.dll) the player uses.
$plugins = @(
    # core / plumbing
    'coreelements', 'app', 'typefindfunctions', 'playback', 'pbtypes', 'autodetect', 'codectimestamper',
    'videoconvertscale', 'videorate', 'deinterlace', 'audioconvert', 'audioresample', 'volume',
    'videotestsrc', 'audiotestsrc',
    # protocols / demuxers / parsers
    'srt', 'rtmp2', 'flv', 'rtsp', 'rtp', 'rtpmanager', 'rtpmanagerbad', 'sdpelem', 'udp', 'tcp',
    'mpegtsdemux', 'isomp4', 'adaptivedemux2', 'hls', 'soup', 'videoparsersbad', 'audioparsers', 'opusparse',
    # WebRTC (WHEP input)
    'webrtc', 'webrtchttp', 'rswebrtc', 'rsrtp', 'dtls', 'srtp', 'nice',
    # decoders / encoders (hardware first, software fallbacks)
    'd3d11', 'd3d12', 'nvcodec', 'qsv', 'amfcodec', 'mediafoundation', 'libav', 'x264', 'openh264', 'opus'
)
$tools = @('gst-inspect-1.0.exe', 'gst-launch-1.0.exe')
$importLibs = @('gstreamer-1.0', 'gstbase-1.0', 'gstapp-1.0', 'gstvideo-1.0', 'gstaudio-1.0', 'gstpbutils-1.0',
                'gstsdp-1.0', 'gstwebrtc-1.0', 'gstrtp-1.0', 'glib-2.0', 'gobject-2.0', 'gio-2.0', 'gmodule-2.0', 'intl')

# --- dumpbin from the newest Visual Studio -----------------------------------------------------
$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
$vs = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
$dumpbin = Get-ChildItem "$vs\VC\Tools\MSVC\*\bin\Hostx64\x64\dumpbin.exe" | Sort-Object FullName | Select-Object -Last 1
if (-not $dumpbin) { throw 'dumpbin.exe not found (Visual Studio C++ tools required)' }

function Get-Dependents([string]$file) {
    & $dumpbin.FullName /nologo /dependents $file |
        Where-Object { $_ -match '^\s+(\S+\.dll)\s*$' } |
        ForEach-Object { $Matches[1] }
}

# --- start clean -------------------------------------------------------------------------------
foreach ($d in 'include', 'lib', 'runtime') {
    $p = Join-Path $dest $d
    if (Test-Path $p) { Remove-Item -Recurse -Force $p }
}
$rtBin = New-Item -ItemType Directory -Force "$dest\runtime\bin"
$rtPlugins = New-Item -ItemType Directory -Force "$dest\runtime\lib\gstreamer-1.0"
$rtGio = New-Item -ItemType Directory -Force "$dest\runtime\lib\gio\modules"
$rtLibexec = New-Item -ItemType Directory -Force "$dest\runtime\libexec\gstreamer-1.0"
$rtCerts = New-Item -ItemType Directory -Force "$dest\runtime\etc\ssl\certs"
New-Item -ItemType Directory -Force "$dest\include", "$dest\lib\glib-2.0\include" | Out-Null

# --- headers and import libraries (for building OpenPlayerRender) -----------------------------
Copy-Item -Recurse "$GstRoot\include\gstreamer-1.0" "$dest\include\"
Copy-Item -Recurse "$GstRoot\include\glib-2.0" "$dest\include\"
Copy-Item "$GstRoot\lib\glib-2.0\include\glibconfig.h" "$dest\lib\glib-2.0\include\"
foreach ($l in $importLibs) { Copy-Item "$GstRoot\lib\$l.lib" "$dest\lib\" }

# --- runtime: plugins + tools + their DLL closure -----------------------------------------------
$missing = @()
$roots = New-Object System.Collections.Generic.List[string]
foreach ($p in $plugins) {
    $f = "$GstRoot\lib\gstreamer-1.0\gst$p.dll"
    if (Test-Path $f) { Copy-Item $f $rtPlugins; $roots.Add($f) } else { $missing += $p }
}
foreach ($t in $tools) { Copy-Item "$GstRoot\bin\$t" $rtBin; $roots.Add("$GstRoot\bin\$t") }
Copy-Item "$GstRoot\libexec\gstreamer-1.0\gst-plugin-scanner.exe" $rtLibexec
$roots.Add("$GstRoot\libexec\gstreamer-1.0\gst-plugin-scanner.exe")
Copy-Item "$GstRoot\lib\gio\modules\gioopenssl.dll" $rtGio
$roots.Add("$GstRoot\lib\gio\modules\gioopenssl.dll")
Copy-Item "$GstRoot\etc\ssl\certs\ca-certificates.crt" $rtCerts
# Libraries OpenPlayerRender links directly.
foreach ($l in $importLibs) {
    $dll = Get-ChildItem "$GstRoot\bin\$l*.dll" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($dll) { $roots.Add($dll.FullName) }
}

$available = @{}
Get-ChildItem "$GstRoot\bin\*.dll" | ForEach-Object { $available[$_.Name.ToLowerInvariant()] = $_.FullName }
$seen = @{}
$queue = New-Object System.Collections.Generic.Queue[string]
foreach ($r in $roots) { $queue.Enqueue($r) }
while ($queue.Count -gt 0) {
    $file = $queue.Dequeue()
    foreach ($dep in Get-Dependents $file) {
        $key = $dep.ToLowerInvariant()
        if ($seen.ContainsKey($key)) { continue }
        $seen[$key] = $true
        if ($available.ContainsKey($key)) {   # system DLLs (kernel32, d3d11, ...) are not in bin/
            Copy-Item $available[$key] $rtBin
            $queue.Enqueue($available[$key])
        }
    }
}

$size = (Get-ChildItem "$dest\runtime" -Recurse -File | Measure-Object Length -Sum).Sum / 1MB
$commit = ''
if (Test-Path 'D:\Code\gstreamer\.git') { $commit = (git -C 'D:\Code\gstreamer' rev-parse HEAD).Trim() }
@"
upstream:  https://gitlab.freedesktop.org/gstreamer/gstreamer (tag $Version)
commit:    $commit
binaries:  official gstreamer-1.0-msvc-x86_64-$Version.exe (https://gstreamer.freedesktop.org/data/pkg/windows/$Version/msvc/)
plugins:   $($plugins -join ', ')
synced:    $(Get-Date -Format 'yyyy-MM-dd')

src/ holds the source of the GStreamer modules whose plugins OpenPlayer ships (LGPL; see
scripts/sync-gstreamer.ps1). include/, lib/ and runtime/ are produced by
scripts/fetch-gstreamer.ps1 and are not committed.
"@ | Set-Content -Encoding utf8 (Join-Path $dest 'UPSTREAM.txt')

Write-Host ("GStreamer {0}: {1} plugins, {2} DLLs, {3:N0} MB runtime in {4}" -f $Version, ($plugins.Count - $missing.Count), (Get-ChildItem "$rtBin\*.dll").Count, $size, $dest)
if ($missing) { Write-Warning "plugins not found in this package: $($missing -join ', ')" }

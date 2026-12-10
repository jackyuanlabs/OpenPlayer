<#
.SYNOPSIS
  Copies the source of the GStreamer modules OpenPlayer ships into third_party/gstreamer/src and
  records the upstream commit.

.DESCRIPTION
  OpenPlayer redistributes GStreamer (LGPL) binaries; keeping the matching source in the repo
  lets the project be rebuilt, debugged and audited without the original checkout:

    gstreamer, gst-plugins-base, gst-plugins-good, gst-plugins-bad, gst-plugins-ugly, gst-libav

  (from the monorepo https://gitlab.freedesktop.org/gstreamer/gstreamer). The Rust plugins
  (rswebrtc/rsrtp: whepsrc) live in https://gitlab.freedesktop.org/gstreamer/gst-plugins-rs at
  the tag matching the binaries.

  The tree is exported with `git archive` (core.autocrlf disabled) so line endings stay
  byte-identical to upstream. Test media and documentation are left out.
#>
param(
    [string]$Source = 'D:\Code\gstreamer',
    [string]$Ref = 'HEAD'
)
$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot
$dest = Join-Path $repo 'third_party\gstreamer\src'
$modules = @('gstreamer', 'gst-plugins-base', 'gst-plugins-good', 'gst-plugins-bad', 'gst-plugins-ugly', 'gst-libav')

git -C $Source rev-parse --verify "$Ref^{commit}" *> $null
if ($LASTEXITCODE -ne 0) { throw "$Source is not a git checkout containing $Ref" }

$paths = @()
foreach ($m in $modules) { $paths += "subprojects/$m" }
$paths += 'LICENSE', 'README.md', 'meson.build', 'meson.options'
$excludes = @()
foreach ($m in $modules) {
    $excludes += ":(exclude)subprojects/$m/tests/files", ":(exclude)subprojects/$m/docs"
}

$tar = Join-Path ([IO.Path]::GetTempPath()) "gstreamer-src-$PID.tar"
try {
    git -C $Source -c core.autocrlf=false archive --format=tar -o $tar $Ref -- @paths @excludes
    if ($LASTEXITCODE -ne 0) { throw 'git archive failed' }
    if (Test-Path $dest) { Remove-Item -Recurse -Force $dest }
    New-Item -ItemType Directory -Force $dest | Out-Null
    tar -xf $tar -C $dest
    if ($LASTEXITCODE -ne 0) { throw 'tar extraction failed' }
} finally {
    Remove-Item -Force -ErrorAction SilentlyContinue $tar
}

$commit = (git -C $Source rev-parse $Ref).Trim()
$tag = (git -C $Source describe --tags --exact-match $Ref 2>$null)
$size = (Get-ChildItem $dest -Recurse -File | Measure-Object Length -Sum).Sum / 1MB
Write-Host ("GStreamer source {0} @ {1} exported to {2} ({3:N0} MB)" -f $tag, $commit, $dest, $size)


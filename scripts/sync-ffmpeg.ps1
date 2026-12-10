<#
.SYNOPSIS
  Copies the ffmpeg source tree into third_party/ffmpeg/src and records the upstream commit.

.DESCRIPTION
  OpenPlayer vendors ffmpeg as plain source (no submodule) so the project builds without
  access to the original checkout. Run this again to pick up a newer ffmpeg; then rebuild with
  scripts/build-ffmpeg.ps1.

  The tree is exported with `git archive` (core.autocrlf disabled) rather than copied from the
  working tree: a Windows checkout with autocrlf=true has CRLF line endings, which break
  ffmpeg's configure script and Makefiles under bash.
#>
param(
    [string]$Source = 'D:\Code\ffmpeg',
    [string]$Ref = 'HEAD'
)
$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot
$dest = Join-Path $repo 'third_party\ffmpeg\src'

git -C $Source rev-parse --verify "$Ref^{commit}" *> $null
if ($LASTEXITCODE -ne 0) { throw "$Source is not a git checkout containing $Ref" }
$dirty = git -C $Source status --porcelain
if ($dirty) { Write-Warning "$Source has uncommitted changes; they are NOT included (exporting $Ref)." }

$tar = Join-Path ([IO.Path]::GetTempPath()) "ffmpeg-src-$PID.tar"
try {
    git -C $Source -c core.autocrlf=false archive --format=tar -o $tar $Ref
    if ($LASTEXITCODE -ne 0) { throw 'git archive failed' }

    if (Test-Path $dest) { Remove-Item -Recurse -Force $dest }
    New-Item -ItemType Directory -Force $dest | Out-Null
    # The tests/ tree stays: ffmpeg's Makefile includes tests/Makefile and the fate *.mak files.
    tar -xf $tar -C $dest --exclude=.forgejo
    if ($LASTEXITCODE -ne 0) { throw 'tar extraction failed' }
} finally {
    Remove-Item -Force -ErrorAction SilentlyContinue $tar
}

$commit = (git -C $Source rev-parse $Ref).Trim()
$summary = (git -C $Source log -1 --format='%h %s (%cs)' $Ref).Trim()
$version = (Get-Content (Join-Path $dest 'RELEASE')).Trim()
@"
upstream: $Source
release:  $version
commit:   $commit
summary:  $summary
synced:   $(Get-Date -Format 'yyyy-MM-dd')
"@ | Set-Content -Encoding utf8 (Join-Path $repo 'third_party\ffmpeg\UPSTREAM.txt')

Write-Host "ffmpeg $version @ $commit exported to $dest"

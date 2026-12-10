<#
.SYNOPSIS
  Builds the vendored ffmpeg (third_party/ffmpeg/src) with MSVC into third_party/ffmpeg/install.

.DESCRIPTION
  Prerequisites (one time, see README):
    * Visual Studio 2022+ (or Build Tools) with the C++ workload
    * MSYS2 at C:\msys64 with: make nasm diffutils mingw-w64-x86_64-pkgconf
    * vcpkg dependencies installed for cpp/vcpkg.json (libsrt, openssl, x264, opus, ffnvcodec, libvpl, amd-amf):
        vcpkg install --triplet x64-windows-static-md --x-install-root=cpp/vcpkg_installed
      (run from the cpp/ folder; CMake configure also does this automatically)

  ffmpeg's configure is a POSIX shell script, so MSYS2 provides bash/make, while the compiler
  is MSVC (--toolchain=msvc). Output: shared DLLs + import libs + headers.
#>
param(
    [string]$Msys2 = 'C:\msys64',
    [string]$Triplet = 'x64-windows-static-md',
    [int]$Jobs = [Environment]::ProcessorCount,
    [switch]$Clean
)
$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot
$vcpkgPrefix = Join-Path $repo "cpp\vcpkg_installed\$Triplet"
if (-not (Test-Path "$vcpkgPrefix\lib\pkgconfig\srt.pc")) {
    throw "vcpkg dependencies not found in $vcpkgPrefix. Install them first (see script help)."
}
if (-not (Test-Path "$Msys2\usr\bin\bash.exe")) { throw "MSYS2 not found at $Msys2" }

# --- Import the VS x64 developer environment into this process --------------------------------
$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
$vs = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $vs) { throw 'Visual Studio with C++ tools not found' }
$vcvars = Join-Path $vs 'VC\Auxiliary\Build\vcvars64.bat'
# Newer vcvars scripts call vswhere.exe through PATH.
$env:PATH = "$(Split-Path -Parent $vswhere);$env:PATH"
cmd /c "`"$vcvars`" >nul && set" | ForEach-Object {
    if ($_ -match '^([^=]+)=(.*)$') { Set-Item -Path "env:$($Matches[1])" -Value $Matches[2] }
}
if (-not $env:VCToolsInstallDir) { throw 'vcvars64.bat did not set up the environment' }

# --- Hand over to bash -------------------------------------------------------------------------
$env:MSYS2_PATH_TYPE = 'inherit'   # keep cl.exe/link.exe and INCLUDE/LIB visible inside bash
$env:CHERE_INVOKING = '1'          # stay in the current directory
$env:OP_REPO = $repo
$env:OP_VCPKG_PREFIX = $vcpkgPrefix
$env:OP_JOBS = "$Jobs"
$env:OP_CLEAN = if ($Clean) { '1' } else { '0' }

# Windows PowerShell turns native stderr lines into error records when output is redirected;
# with 'Stop' the first compiler/linker warning would abort the whole build.
$ErrorActionPreference = 'Continue'
& "$Msys2\usr\bin\bash.exe" -lc '"$(cygpath -u "$OP_REPO")/scripts/build-ffmpeg.sh"'
if ($LASTEXITCODE -ne 0) { throw "ffmpeg build failed (exit $LASTEXITCODE)" }

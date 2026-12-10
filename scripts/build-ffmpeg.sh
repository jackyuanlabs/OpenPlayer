#!/usr/bin/env bash
# Called by build-ffmpeg.ps1 inside MSYS2 bash with the MSVC environment already imported.
# Expects: OP_REPO, OP_VCPKG_PREFIX, OP_JOBS, OP_CLEAN (Windows paths are fine).
set -euo pipefail
# Everything to stdout: PowerShell treats native stderr lines as errors.
exec 2>&1

repo=$(cygpath -u "$OP_REPO")
src="$repo/third_party/ffmpeg/src"
build="$repo/third_party/ffmpeg/build"
install_m=$(cygpath -m "$repo/third_party/ffmpeg/install")
vcpkg_m=$(cygpath -m "$OP_VCPKG_PREFIX")

# MSYS2 ships coreutils' /usr/bin/link.exe; make sure MSVC's link.exe wins.
msvc_bin=$(cygpath -u "$VCToolsInstallDir")bin/Hostx64/x64
export PATH="$msvc_bin:$PATH"
[[ "$(command -v link)" == "$msvc_bin/link" ]] || { echo "MSVC link.exe not first in PATH" >&2; exit 1; }

# Native (mingw) pkgconf: understands Windows paths and emits D:/... paths that cl.exe accepts.
# PKG_CONFIG_LIBDIR (not _PATH) so only the vcpkg packages are visible.
export PKG_CONFIG_LIBDIR="$vcpkg_m/lib/pkgconfig"
unset PKG_CONFIG_PATH

if [[ "$OP_CLEAN" == "1" ]]; then rm -rf "$build"; fi
mkdir -p "$build"
cd "$build"

# Out-of-tree build keeps third_party/ffmpeg/src pristine.
# -MD (C and C++, e.g. avfilter's WinRT capture source): the vcpkg triplet (x64-windows-static-md) links the DLL CRT; cl's default /MT would leave
# libcrypto/srt's __imp_* CRT references unresolved and configure would report "srt not found".
if [[ ! -f ffbuild/config.mak || "$src/configure" -nt ffbuild/config.mak || "$0" -nt ffbuild/config.mak ]]; then
  "$src/configure" \
    --toolchain=msvc \
    --arch=x86_64 \
    --target-os=win64 \
    --prefix="$install_m" \
    --pkg-config=/mingw64/bin/pkgconf.exe \
    --pkg-config-flags=--static \
    --extra-cflags="-MD -I$vcpkg_m/include" \
    --extra-cxxflags="-MD -I$vcpkg_m/include" \
    --extra-ldflags="-LIBPATH:$vcpkg_m/lib" \
    --enable-shared \
    --disable-static \
    --enable-gpl \
    --enable-version3 \
    --enable-libsrt \
    --enable-libx264 \
    --enable-libopus \
    --enable-mediafoundation \
    --enable-d3d11va \
    --enable-dxva2 \
    --enable-ffnvcodec \
    --enable-nvenc \
    --enable-nvdec \
    --enable-cuvid \
    --enable-libvpl \
    --enable-amf \
    --disable-doc \
    --disable-ffplay \
    --enable-ffmpeg \
    --enable-ffprobe \
    --disable-debug
fi

make -j"$OP_JOBS"
make install

# Runtime: everything vcpkg provides is linked statically (x64-windows-static-md), so the
# ffmpeg DLLs only depend on the MSVC runtime.
echo
echo "ffmpeg installed to $install_m"
grep -E '^(CONFIG_(H264_NVENC|H264_QSV|H264_AMF|H264_MF|LIBX264|LIBOPUS|LIBSRT|D3D11VA))_ENCODER=|^CONFIG_(LIBSRT_PROTOCOL|D3D11VA)=' ffbuild/config.mak || true
ls "$install_m/bin"

<#
.SYNOPSIS
  Builds every part of OpenPlayer, stages the installed layout and compiles the Windows installer.

.DESCRIPTION
  1. web UI           npm run build -w web                  -> web\dist
  2. manager          node manager\scripts\build.mjs        -> OpenPlayerManager.exe (Node single executable)
  3. C++              cmake --build (Release)               -> OpenPlayerRender.exe, OpenPlayerService.exe,
                                                               FFmpeg DLLs, gstreamer\ runtime
  4. stage            build\package\OpenPlayer               (the folder layout of "Program Files\OpenPlayer")
  5. installer        ISCC installer\OpenPlayer.iss          -> build\installer\OpenPlayer-<version>-x64-setup.exe

  Inno Setup 6 (ISCC.exe) is needed for step 5 only: winget install JRSoftware.InnoSetup

.PARAMETER SkipBuild
  Stage and compile from the existing build outputs.

.PARAMETER NoInstaller
  Stop after staging.
#>
[CmdletBinding()]
param(
  [switch]$SkipBuild,
  [switch]$NoInstaller
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0

$root = Split-Path -Parent $PSScriptRoot
$cppBin = Join-Path $root 'cpp\build\windows-msvc\bin\Release'
$stage = Join-Path $root 'build\package\OpenPlayer'
$version = (Get-Content (Join-Path $root 'manager\package.json') -Raw | ConvertFrom-Json).version

function Invoke-Step([string]$name, [scriptblock]$block) {
  Write-Host "==> $name" -ForegroundColor Cyan
  & $block
  if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { throw "$name failed (exit code $LASTEXITCODE)" }
}

if (-not $SkipBuild) {
  Push-Location $root
  try {
    Invoke-Step 'web UI' { npm run build -w web }
    Invoke-Step 'OpenPlayerManager.exe' { node manager\scripts\build.mjs }
    Invoke-Step 'OpenPlayerRender.exe and OpenPlayerService.exe' {
      cmake --build cpp\build\windows-msvc --config Release --target OpenPlayerRender OpenPlayerService
    }
  } finally {
    Pop-Location
  }
}

# ---- stage ----------------------------------------------------------------------------------------
Invoke-Step "stage $stage" {
  if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
  New-Item -ItemType Directory -Force $stage | Out-Null

  $required = @(
    (Join-Path $root 'manager\dist\OpenPlayerManager.exe'),
    (Join-Path $cppBin 'OpenPlayerRender.exe'),
    (Join-Path $cppBin 'OpenPlayerService.exe'),
    (Join-Path $root 'web\dist\index.html'),
    (Join-Path $cppBin 'gstreamer\bin')
  )
  foreach ($f in $required) { if (-not (Test-Path $f)) { throw "missing build output: $f (run without -SkipBuild)" } }

  Copy-Item (Join-Path $root 'manager\dist\OpenPlayerManager.exe') $stage
  Copy-Item (Join-Path $cppBin 'OpenPlayerRender.exe') $stage
  Copy-Item (Join-Path $cppBin 'OpenPlayerService.exe') $stage
  # FFmpeg DLLs (the render process loads them on first use of the FFmpeg engine).
  Get-ChildItem $cppBin -Filter '*.dll' | Copy-Item -Destination $stage
  Copy-Item -Recurse (Join-Path $cppBin 'gstreamer') (Join-Path $stage 'gstreamer')
  Copy-Item -Recurse (Join-Path $root 'web\dist') (Join-Path $stage 'web')
  Get-ChildItem (Join-Path $stage 'web') -Recurse -Filter '*.map' | Remove-Item
  New-Item -ItemType Directory -Force (Join-Path $stage 'proto') | Out-Null
  Copy-Item -Recurse (Join-Path $root 'proto\openplayer') (Join-Path $stage 'proto\openplayer')

  # Licenses: OpenPlayer (GPL-3.0), bundled components, JavaScript packages in the manager bundle.
  Copy-Item (Join-Path $root 'LICENSE') (Join-Path $stage 'LICENSE.txt')
  $notices = Join-Path $stage 'THIRD_PARTY_NOTICES.txt'
  Copy-Item (Join-Path $root 'installer\THIRD_PARTY_NOTICES.txt') $notices
  foreach ($u in @('third_party\gstreamer\UPSTREAM.txt', 'third_party\ffmpeg\UPSTREAM.txt')) {
    Add-Content -Path $notices -Encoding UTF8 -Value "`r`n---- $u ----`r`n$(Get-Content (Join-Path $root $u) -Raw)"
  }
  $legal = Join-Path $root 'manager\dist\manager.cjs.LEGAL.txt'
  if (Test-Path $legal) {
    Add-Content -Path $notices -Encoding UTF8 -Value "`r`n---- JavaScript packages in OpenPlayerManager.exe ----`r`n$(Get-Content $legal -Raw)"
  }

  # Visual C++ runtime matching the compiler that built the C++ programs (14.x of the latest VS).
  $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
  $redist = & $vswhere -latest -prerelease -products * -find 'VC\Redist\MSVC\*\vc_redist.x64.exe' |
    Where-Object { $_ -match '\\(\d+\.\d+\.\d+)\\' } |
    Sort-Object { [version]([regex]::Match($_, '\\(\d+\.\d+\.\d+)\\').Groups[1].Value) } -Descending |
    Select-Object -First 1
  if (-not $redist) { throw 'vc_redist.x64.exe not found (Visual Studio C++ build tools)' }
  Copy-Item $redist (Join-Path $stage 'vc_redist.x64.exe')
  $script:redistVersion = [regex]::Match($redist, '\\(\d+\.\d+\.\d+)\\').Groups[1].Value
  Write-Host "    Visual C++ runtime $script:redistVersion"

  $size = (Get-ChildItem $stage -Recurse -File | Measure-Object Length -Sum).Sum / 1MB
  Write-Host ('    {0:N0} MiB staged' -f $size)
}

if ($NoInstaller) { return }

# ---- installer -----------------------------------------------------------------------------------
$iscc = @(
  (Get-Command ISCC.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source),
  (Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 6\ISCC.exe'),
  (Join-Path $env:ProgramFiles 'Inno Setup 6\ISCC.exe'),
  (Join-Path $env:LOCALAPPDATA 'Programs\Inno Setup 6\ISCC.exe')
) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if (-not $iscc) {
  Write-Warning 'Inno Setup 6 not found; staged only. Install it with: winget install JRSoftware.InnoSetup'
  return
}
$minor = ([version]$script:redistVersion).Minor
Invoke-Step 'installer' {
  & $iscc /Qp "/DAppVersion=$version" "/DStageDir=$stage" "/DVCRedistMinMinor=$minor" (Join-Path $root 'installer\OpenPlayer.iss')
}
Get-ChildItem (Join-Path $root 'build\installer') -Filter "OpenPlayer-$version-*.exe" | ForEach-Object {
  Write-Host ('    {0} ({1:N0} MiB)' -f $_.FullName, ($_.Length / 1MB)) -ForegroundColor Green
}

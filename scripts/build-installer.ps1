param(
    [switch]$SkipBuild,
    [string]$IsccPath = ""
)

$ErrorActionPreference = "Stop"

$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
Push-Location $RepoRoot

try {
    # 1. Read version from src-tauri/tauri.conf.json
    $tauriConf = Get-Content (Join-Path $RepoRoot "src-tauri\tauri.conf.json") -Raw -Encoding UTF8 | ConvertFrom-Json
    $version = $tauriConf.version
    if ([string]::IsNullOrWhiteSpace($version)) {
        throw "Could not parse version from src-tauri/tauri.conf.json"
    }
    Write-Host "[FurinaNCM Installer] Version: $version" -ForegroundColor Cyan

    # 2. Build Release binary unless -SkipBuild is passed
    $releaseExe = Join-Path $RepoRoot "src-tauri\target\release\furina-ncm.exe"
    $mpvDll = Join-Path $RepoRoot "src-tauri\libs\libmpv-2.dll"
    if (-not (Test-Path $mpvDll)) {
        throw "64-bit libmpv-2.dll not found at $mpvDll"
    }
    if (-not $SkipBuild) {
        Write-Host "[FurinaNCM Installer] Building release binary (pnpm tauri build --no-bundle)..." -ForegroundColor Cyan
        pnpm tauri build --no-bundle
        if ($LASTEXITCODE -ne 0) {
            throw "pnpm tauri build --no-bundle failed with exit code $LASTEXITCODE"
        }
    }
    if (-not (Test-Path $releaseExe)) {
        throw "Release binary not found at $releaseExe. Re-run without -SkipBuild."
    }

    # 3. Locate Inno Setup Compiler (ISCC.exe)
    if ([string]::IsNullOrWhiteSpace($IsccPath)) {
        $cmd = Get-Command iscc -ErrorAction SilentlyContinue
        if ($cmd) {
            $IsccPath = $cmd.Source
        } else {
            $candidates = @(
                "C:\Program Files (x86)\Inno Setup 6\ISCC.exe",
                "C:\Program Files\Inno Setup 6\ISCC.exe",
                (Join-Path $env:LOCALAPPDATA "Programs\Inno Setup 6\ISCC.exe")
            )
            $IsccPath = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
        }
    }
    if ([string]::IsNullOrWhiteSpace($IsccPath) -or -not (Test-Path $IsccPath)) {
        throw "Inno Setup 6 (ISCC.exe) not found. Install Inno Setup 6 or pass -IsccPath."
    }
    Write-Host "[FurinaNCM Installer] Using ISCC: $IsccPath" -ForegroundColor Cyan

    # 4. Compile installer into installer\out\ (isolated from Vite's dist\)
    $outDir = Join-Path $RepoRoot "installer\out"
    New-Item -ItemType Directory -Force -Path $outDir | Out-Null

    $issFile = Join-Path $RepoRoot "installer\furina-ncm.iss"
    & $IsccPath "/DMyAppVersion=$version" $issFile
    if ($LASTEXITCODE -ne 0) {
        throw "ISCC.exe failed with exit code $LASTEXITCODE"
    }

    # 5. Generate SHA-256 checksum
    $installerName = "FurinaNCM-Setup-$version-x64.exe"
    $installerPath = Join-Path $outDir $installerName
    if (-not (Test-Path $installerPath)) {
        throw "Expected installer output not found: $installerPath"
    }
    $hash = (Get-FileHash -Algorithm SHA256 $installerPath).Hash.ToLowerInvariant()
    $shaPath = "$installerPath.sha256"
    "$hash  $installerName" | Out-File -FilePath $shaPath -Encoding ascii -NoNewline

    $sizeMb = [math]::Round((Get-Item $installerPath).Length / 1MB, 2)
    Write-Host "[FurinaNCM Installer] Built: $installerPath ($sizeMb MB)" -ForegroundColor Green
    Write-Host "[FurinaNCM Installer] SHA256: $hash" -ForegroundColor Green
}
finally {
    Pop-Location
}

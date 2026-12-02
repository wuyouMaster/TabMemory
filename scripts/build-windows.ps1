#Requires -Version 7.4
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
if (-not $IsWindows) { throw 'Build this installer on Windows with the MSVC Rust toolchain.' }

$project = Split-Path $PSScriptRoot -Parent
Push-Location $project
try {
    $iscc = (Get-Command ISCC.exe -ErrorAction SilentlyContinue).Source
    if (-not $iscc) {
        $iscc = @(
            "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe"
            "$env:ProgramFiles\Inno Setup 6\ISCC.exe"
            "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe"
        ) | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    }
    if (-not $iscc) { throw 'Install Inno Setup 6 and make ISCC.exe available.' }

    $target = 'x86_64-pc-windows-msvc'
    $build = Join-Path $project 'build'
    New-Item -ItemType Directory -Force $build | Out-Null
    $targetDir = $env:CARGO_TARGET_DIR ?? (Join-Path $build 'cargo')
    $cargoArgs = @('--locked', '--target', $target, '--target-dir', $targetDir)
    cargo test @cargoArgs --manifest-path native/portable/Cargo.toml
    cargo build --release @cargoArgs --manifest-path native/portable/Cargo.toml
    cargo build --release @cargoArgs --manifest-path src-tauri/Cargo.toml

    $release = (Resolve-Path (Join-Path $targetDir "$target/release")).Path
    $version = (Get-Content src-tauri/tauri.conf.json -Raw | ConvertFrom-Json).version
    & "$release/tabmemory-collector.exe" --self-test
    & $iscc "/DTargetDir=$release" "/DAppVersion=$version" "/O$build" "$PSScriptRoot/windows-installer.iss"
} finally {
    Pop-Location
}

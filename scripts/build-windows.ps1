$ErrorActionPreference = "Stop"

Write-Host "=== CrossDesk Windows Build ===" -ForegroundColor Cyan

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Error "Node.js가 설치되어 있지 않습니다. https://nodejs.org 에서 LTS 버전을 설치해 주세요."
}

if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
    Write-Error "Rust(cargo)가 설치되어 있지 않습니다. https://rustup.rs 에서 설치해 주세요."
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$appDir = Join-Path (Split-Path -Parent $scriptDir) "app"

Set-Location $appDir
Write-Host "1. 프론트엔드 패키지 설치 중..." -ForegroundColor Yellow
npm install

Write-Host "2. Windows 설치 파일(.exe / .msi) 빌드 중..." -ForegroundColor Yellow
npm run tauri build

Write-Host "빌드 완료! 생성된 파일 위치:" -ForegroundColor Green
Write-Host "  $appDir\src-tauri\target\release\bundle\nsis\"
Write-Host "  $appDir\src-tauri\target\release\bundle\msi\"

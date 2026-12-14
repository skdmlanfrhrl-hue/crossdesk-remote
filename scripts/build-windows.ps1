#Requires -Version 5.1
$ErrorActionPreference = 'Stop'

$node = (Get-Command node.exe -ErrorAction Stop).Source
$npm = (Get-Command npm.cmd -ErrorAction Stop).Source
Get-Command cargo.exe -ErrorAction Stop | Out-Null
if ([int](& $node -p 'process.versions.node.split(".")[0]') -lt 22) {
    throw 'Node.js 22+ required.'
}

$appDir = Join-Path (Split-Path -Parent $PSScriptRoot) 'app'
Push-Location $appDir
try {
    & $npm ci
    if ($LASTEXITCODE -ne 0) { throw "npm ci failed ($LASTEXITCODE)" }

    if ($env:TAURI_SIGNING_PRIVATE_KEY) {
        & $npm run tauri build -- -- --locked
    } else {
        Write-Host 'Building Windows installers without signed updater artifacts.'
        & $npm run tauri build -- --config 'src-tauri/tauri.local-build.conf.json' -- --locked
    }
    if ($LASTEXITCODE -ne 0) { throw "Tauri build failed ($LASTEXITCODE)" }
    Write-Host "Build complete. Find installers in $appDir\src-tauri\target\release\bundle"
} finally {
    Pop-Location
}

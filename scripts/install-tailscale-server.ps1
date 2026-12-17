#Requires -RunAsAdministrator
#Requires -Version 5.1
<#
.SYNOPSIS
    CrossDesk 홈 시그널링 서버(Tailscale 메인 + Wi-Fi LAN) 설치 스크립트
    - 공유기 포트포워딩 및 Caddy/SSL 인증서 없이 Tailscale로 안전하게 연결
    - TCP 8787 방화벽을 Private LAN 및 Tailscale 대역(100.64.0.0/10)에만 허용
    - Windows 작업 스케줄러(CrossDesk-Signaling)로 부팅 시 자동 시작
#>
[CmdletBinding()]
param(
    [string]$LanAddress = '192.168.45.99',
    [switch]$RotateToken
)

$ErrorActionPreference = 'Stop'
$root = Join-Path $env:ProgramFiles 'CrossDeskSignaling'
$source = Join-Path $PSScriptRoot '..\signaling-server'
$node = (Get-Command node.exe -ErrorAction Stop).Source
$taskName = 'CrossDesk-Signaling'

if ([int](& $node -p 'process.versions.node.split(".")[0]') -lt 22) {
    throw 'Node.js 22+ required'
}

function Invoke-Checked([string]$Exe, [string[]]$Arguments) {
    & $Exe @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Exe failed ($LASTEXITCODE)" }
}

Push-Location $source
try {
    Invoke-Checked 'npm.cmd' @('ci', '--ignore-scripts', '--no-audit', '--no-fund')
    Invoke-Checked 'npm.cmd' @('run', 'build')
} finally {
    Pop-Location
}

New-Item -Path $root -ItemType Directory -Force | Out-Null
$marker = Join-Path $root 'managed-by-crossdesk'
if (!(Test-Path $marker) -and (Get-ChildItem $root -Force)) {
    throw "Unmanaged directory $root"
}
Invoke-Checked 'icacls.exe' @($root, '/inheritance:r', '/grant:r', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F', '*S-1-5-19:(OI)(CI)RX')

$old = Get-ScheduledTask -TaskName $taskName -TaskPath '\' -ErrorAction SilentlyContinue
if ($old) {
    Stop-ScheduledTask -InputObject $old -ErrorAction SilentlyContinue
}
Set-Content $marker 'CrossDesk' -Encoding ascii
Start-Sleep -Seconds 1

$secret = Join-Path $root 'token.txt'
if ($RotateToken -or !(Test-Path $secret)) {
    $bytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    [IO.File]::WriteAllText($secret, [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant())
}
$token = ([IO.File]::ReadAllText($secret)).Trim()
if ($token -cnotmatch '^[a-f0-9]{64}$') { throw 'Invalid token file' }

Copy-Item $node "$root\node.exe" -Force
Copy-Item "$source\dist\server.js" "$root\server.mjs" -Force
New-Item "$root\node_modules" -ItemType Directory -Force | Out-Null
Copy-Item "$source\node_modules\ws" "$root\node_modules" -Recurse -Force

@'
import { readFileSync } from 'node:fs';
process.env.SIGNALING_TOKEN = readFileSync(new URL('./token.txt', import.meta.url), 'utf8').trim();
process.env.PORT = '8787';
process.env.BIND_HOST = '0.0.0.0';
await import('./server.mjs');
'@ | Set-Content "$root\start.mjs" -Encoding ascii

# 방화벽 규칙: Private LAN + Tailscale(100.64.0.0/10)에서만 8787 허용
foreach ($rule in @('CrossDesk-Signaling-LAN', 'CrossDesk-Signaling-Tailscale')) {
    Remove-NetFirewallRule -DisplayName $rule -ErrorAction SilentlyContinue
}
New-NetFirewallRule -DisplayName 'CrossDesk-Signaling-LAN' -Direction Inbound -Protocol TCP -LocalPort 8787 -Profile Private -Action Allow | Out-Null
New-NetFirewallRule -DisplayName 'CrossDesk-Signaling-Tailscale' -Direction Inbound -Protocol TCP -LocalPort 8787 -RemoteAddress '100.64.0.0/10' -Profile Any -Action Allow | Out-Null

$principal = New-ScheduledTaskPrincipal -UserId 'S-1-5-19' -LogonType ServiceAccount
$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Days 0)
$action = New-ScheduledTaskAction -Execute "$root\node.exe" -Argument "$root\start.mjs" -WorkingDirectory $root
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName $taskName

$tsIp = $null
$tsCmd = Get-Command tailscale -ErrorAction SilentlyContinue
if (-not $tsCmd -and (Test-Path 'C:\Program Files\Tailscale\tailscale.exe')) {
    $tsCmd = Get-Command 'C:\Program Files\Tailscale\tailscale.exe'
}
if ($tsCmd) {
    try {
        $tsOut = & $tsCmd.Source ip -4 2>$null
        if ($tsOut) { $tsIp = ($tsOut | Select-Object -First 1).ToString().Trim() }
    } catch { $tsIp = $null }
}

Write-Host ''
Write-Host '=== CrossDesk Tailscale 시그널링 서버 설치 완료 ===' -ForegroundColor Cyan
if ($tsIp) {
    Write-Host "외부망(Tailscale 메인): ws://${tsIp}:8787" -ForegroundColor Green
} else {
    Write-Host '외부망(Tailscale 메인): ws://<Windows_PC_Tailscale_IP>:8787' -ForegroundColor Yellow
}
Write-Host "같은 Wi-Fi 우선 주소  : ws://${LanAddress}:8787"
Write-Host "시그널링 토큰(64자)   : $token" -ForegroundColor Yellow
Write-Host '=====================================================' -ForegroundColor Cyan

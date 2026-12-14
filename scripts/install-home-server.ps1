#Requires -RunAsAdministrator
#Requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$')]
    [string]$Domain,
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^(0|[1-9][0-9]{0,2})(\.(0|[1-9][0-9]{0,2})){3}$')]
    [string]$LanAddress,
    [string]$CaddyPath = (Get-Command caddy.exe -ErrorAction Stop).Source,
    [switch]$RotateToken
)
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:ProgramFiles 'CrossDeskSignaling'
$source = Join-Path $PSScriptRoot '..\signaling-server'
$node = (Get-Command node.exe -ErrorAction Stop).Source
$domain = $Domain.ToLowerInvariant()
$lanIp = $null
if (![Net.IPAddress]::TryParse($LanAddress, [ref]$lanIp) -or $lanIp.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetwork) {
    throw 'LanAddress must be an IPv4 address.'
}
$lan = $lanIp.ToString()
$tasks = @('CrossDesk-Signaling','CrossDesk-Caddy')
if (!(Get-NetIPAddress -IPAddress $lan -AddressFamily IPv4 -ErrorAction SilentlyContinue)) {
    throw "This server must have the LAN address $lan"
}
if (!(Test-Path $CaddyPath -PathType Leaf)) { throw 'Install Caddy v2 first.' }
if ([int](& $node -p 'process.versions.node.split(".")[0]') -lt 22) { throw 'Node.js 22+ required' }
function Invoke-Checked([string]$Exe, [string[]]$Arguments) {
    & $Exe @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Exe failed ($LASTEXITCODE)" }
}
Push-Location $source
try {
    Invoke-Checked 'npm.cmd' @('ci','--ignore-scripts','--no-audit','--no-fund')
    Invoke-Checked 'npm.cmd' @('run','build')
} finally { Pop-Location }
New-Item -Path $root -ItemType Directory -Force | Out-Null
$marker = Join-Path $root 'managed-by-crossdesk'
if (!(Test-Path $marker) -and (Get-ChildItem $root -Force)) { throw "Unmanaged directory $root" }
if ((Get-Item $root).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected reparse point' }
# Administrators, SYSTEM and Local Service only. No user-writable scheduled task paths.
Invoke-Checked 'icacls.exe' @($root,'/inheritance:r','/grant:r','*S-1-5-32-544:(OI)(CI)F','*S-1-5-18:(OI)(CI)F','*S-1-5-19:(OI)(CI)RX')
foreach ($task in $tasks) {
    $old = Get-ScheduledTask -TaskName $task -TaskPath '\' -ErrorAction SilentlyContinue
    if ($old) {
        if (!(Test-Path $marker) -or $old.Actions.WorkingDirectory -ne $root) { throw "Task name in use: $task" }
        Stop-ScheduledTask -InputObject $old
    }
}
Set-Content $marker 'CrossDesk' -Encoding ascii
Start-Sleep -Seconds 2
foreach ($port in 80,443,8787) {
    if (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue) {
        throw "TCP port $port is in use. Stop the conflicting service first."
    }
}
$secret = Join-Path $root 'token.txt'
if ($RotateToken -or !(Test-Path $secret)) {
    $bytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    [IO.File]::WriteAllText($secret, [BitConverter]::ToString($bytes).Replace('-','').ToLowerInvariant())
}
if ([IO.File]::ReadAllText($secret) -cnotmatch '^[a-f0-9]{64}$') { throw 'Invalid token file' }
Copy-Item $CaddyPath "$root\caddy.exe" -Force
Copy-Item $node "$root\node.exe" -Force
Copy-Item "$source\dist\server.js" "$root\server.mjs" -Force
New-Item "$root\node_modules" -ItemType Directory -Force | Out-Null
Copy-Item "$source\node_modules\ws" "$root\node_modules" -Recurse -Force
@'
import { readFileSync } from 'node:fs';
process.env.SIGNALING_TOKEN = readFileSync(new URL('./token.txt', import.meta.url), 'utf8').trim();
process.env.PORT = '8787';
process.env.BIND_HOST = '127.0.0.1';
await import('./server.mjs');
'@ | Set-Content "$root\start.mjs" -Encoding ascii
$dataDir = "$root\tls"
New-Item $dataDir -ItemType Directory -Force | Out-Null
Invoke-Checked 'icacls.exe' @($dataDir,'/grant:r','*S-1-5-19:(OI)(CI)M')
$storage = $dataDir.Replace('\','/')
@"
{
    admin off
    skip_install_trust
    storage file_system {
        root "$storage"
    }
}
$domain {
    reverse_proxy 127.0.0.1:8787
}
https://$lan {
    tls internal
    reverse_proxy 127.0.0.1:8787
}
"@ | Set-Content "$root\Caddyfile" -Encoding ascii
Invoke-Checked "$root\caddy.exe" @('adapt','--config',"$root\Caddyfile",'--adapter','caddyfile') | Out-Null
$principal = New-ScheduledTaskPrincipal -UserId 'S-1-5-19' -LogonType ServiceAccount
$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 10 -RestartInterval (New-TimeSpan -Minutes 1)
function Install-Task([string]$Name, [string]$Exe, [string]$Arguments) {
    $action = New-ScheduledTaskAction -Execute "$root\$Exe" -Argument $Arguments -WorkingDirectory $root
    Register-ScheduledTask -TaskName $Name -Action $action -Principal $principal -Trigger $trigger -Settings $settings -Force | Out-Null
    Start-ScheduledTask -TaskName $Name
}
Install-Task $tasks[0] 'node.exe' 'start.mjs'
$ready = $false
for ($attempt = 0; $attempt -lt 10; $attempt++) {
    try {
        $ready = (Invoke-RestMethod 'http://127.0.0.1:8787/health' -TimeoutSec 3).ok
        if ($ready) { break }
    } catch {
        Start-Sleep -Seconds 1
    }
}
if (!$ready) { throw 'Signaling health check failed. Check the CrossDesk-Signaling task.' }
$rule = 'CrossDesk-Caddy-Web'
if (Get-NetFirewallRule -Name $rule -ErrorAction SilentlyContinue) { Remove-NetFirewallRule -Name $rule }
New-NetFirewallRule -Name $rule -DisplayName $rule -Direction Inbound -Protocol TCP -LocalPort 80,443 -Action Allow -Program "$root\caddy.exe" -Profile Private | Out-Null
Install-Task $tasks[1] 'caddy.exe' 'run --config Caddyfile --adapter caddyfile'
$probe = @'
import { readFile } from 'node:fs/promises';
import https from 'node:https';
import { setTimeout as delay } from 'node:timers/promises';

const origin = process.argv[2];
for (let attempt = 0; attempt < 15; attempt++) {
    try {
        const ca = await readFile('tls/pki/authorities/local/root.crt');
        const ok = await new Promise((resolve, reject) => {
            https.get(origin + '/health', { ca, signal: AbortSignal.timeout(2000) }, response => {
                let body = '';
                response.setEncoding('utf8');
                response.on('data', text => { body += text; });
                response.on('error', reject);
                response.on('end', () => {
                    try { resolve(response.statusCode === 200 && JSON.parse(body).ok === true); }
                    catch (error) { reject(error); }
                });
            }).on('error', reject);
        });
        if (ok) process.exit(0);
    } catch {
        await delay(1000);
    }
}
console.error('Caddy HTTPS health check failed.');
process.exitCode = 1;
'@
Push-Location $root
try {
    $probe | & "$root\node.exe" --input-type=module - "https://$lan"
    if ($LASTEXITCODE -ne 0) { throw 'Check the CrossDesk-Caddy task and TCP port 443.' }
} finally { Pop-Location }
Write-Host "Local HTTPS and signaling server are healthy. Token path: $secret"
Write-Host "LAN CA public certificate: $dataDir\pki\authorities\local\root.crt"
Write-Host "Check https://$domain/health from outside your network after certificate issuance."

# CrossDesk 홈 시그널링 서버

## 빠른 시작 (Tailscale 메인 + 같은 Wi-Fi 자동 연결, 권장)

공유기 포트포워딩이나 Caddy/SSL 설정 없이 **Tailscale**로 외부망에서 연결하고, **같은 Wi-Fi**에서는 서버 없이 바로 연결하는 구성입니다.

1. **Tailscale 설치**: Windows 메인 PC(`192.168.45.99`)와 Mac에 [Tailscale](https://tailscale.com/download)을 설치하고 같은 계정으로 로그인합니다. (CrossDesk 앱 **내 기기 -> Tailscale IP**에서도 `100.x.y.z` 주소를 바로 확인할 수 있습니다.)
2. **Windows 메인 PC에서 서버 설치** (관리자 PowerShell):
   ```powershell
   .\scripts\install-tailscale-server.ps1 -LanAddress 192.168.45.99
   ```
   완료 시 출력되는 `ws://<Tailscale_IP>:8787`, `ws://192.168.45.99:8787`, 64자리 토큰을 복사합니다.
3. **앱 연결**:
   - **같은 Wi-Fi만 사용할 때**: `내부망(Wi-Fi)만 사용`을 켜두면 서버 주소/토큰 없이 **같은 Wi-Fi 기기 (LAN 자동 탐색)**에서 바로 연결됩니다.
   - **외부망(Tailscale)도 함께 사용할 때**: `내부망(Wi-Fi)만 사용`을 끄고, 시그널링 서버 주소에 `ws://<Tailscale_IP>:8787`, 내부망 우선 주소에 `ws://192.168.45.99:8787`, 그리고 64자리 토큰을 입력합니다.

---

## 고급 구성 (Tailscale 없이 DDNS + Caddy + 포트포워딩)

이 변경판의 서버와 앱을 함께 사용하세요. v0.4.0 앱은 새 인증 절차를 지원하지 않습니다. 서버 토큰은 접속할 모든 기기가 공유하며 원격 제어 PIN과 별개입니다. 토큰 소유자는 기기 등록과 중계 요청이 가능하므로 신뢰하는 기기에만 전달하세요.

## 1. 공유기와 Windows 준비

- 메인 PC가 사용하는 내부 IPv4 주소를 DHCP 설정에서 예약하고 Windows에서 신뢰하는 집 네트워크가 개인(Private) 프로필인지 확인합니다.
- ipTIME에 등록한 DDNS 주소가 집 공인 IP를 가리키는지 확인합니다. TCP 80과 443을 각각 메인 PC의 같은 포트로 전달합니다. 8787과 47832는 외부에 열지 않습니다. 통신사 CGNAT나 이중 NAT 환경에서는 외부 연결과 인증서 발급이 실패할 수 있습니다.
- Node.js 22 이상과 공식 Caddy 2를 설치합니다. 관리자 PowerShell에서 `node -v`, `npm.cmd -v`, `caddy version`을 확인합니다. 서버 설치만 할 때 Rust는 필요 없습니다.
- 이 스크립트는 서버를 설치하고 방화벽 규칙과 예약 작업을 만듭니다. 전원 설정과 공유기 설정은 변경하지 않습니다. 기존 80, 443, 8787 포트 사용 프로그램을 확인하세요.

## 2. 설치

저장소 루트에서 관리자 PowerShell로 실행합니다.

```powershell
.\scripts\install-home-server.ps1 -Domain home.example.com -LanAddress 192.168.1.10
```

예시의 도메인과 내부 IPv4 주소를 실제 값으로 바꾸세요. Caddy가 PATH에 없으면 `-CaddyPath 'C:\Tools\caddy.exe'`를 추가합니다.
설치 경로는 `C:\Program Files\CrossDeskSignaling`입니다. 다시 실행하면 두 작업을 중지하고 서버를 갱신합니다. 기존 토큰은 유지됩니다. 토큰 유출 시 `-RotateToken` 옵션으로 교체한 뒤 각 기기에 다시 입력하세요.

```powershell
Get-ScheduledTask -TaskName CrossDesk-Signaling,CrossDesk-Caddy
Invoke-RestMethod http://127.0.0.1:8787/health
```

두 작업은 Local Service 권한으로 부팅 때 시작합니다. 메인 PC에서 로그아웃해도 서버는 동작합니다. 원격 제어용 데스크톱 앱은 별도로 로그인 세션에서 실행해야 합니다. 재부팅 후 두 작업이 Running이고 health의 ok가 True인지 확인하세요. 인증서 발급 후 휴대폰 데이터망 등 외부에서 DDNS 주소에 `/health`를 붙인 HTTPS URL도 확인합니다.

## 3. 앱 연결

Windows에서는 제공된 x64 설치 파일을 실행하거나, Node.js와 Rust stable 및 Tauri 개발 도구를 설치한 뒤 저장소 루트에서 `.\scripts\build-windows.ps1`을 실행해 설치 파일을 만들 수 있습니다. 스크립트는 업데이트 서명 키가 없는 경우 일반 설치 파일을 생성합니다.

개발 모드에서는 Windows 또는 macOS에 Tauri 2 개발 전제 조건을 갖추고 `app`에서 `npm ci`, `npm run tauri dev`를 실행합니다. Rust 인증 명령은 Tauri 앱에서 실행됩니다. [Tauri 개발 전제 조건](https://v2.tauri.app/start/prerequisites/)

1. 관리자 권한으로 설치 폴더의 `token.txt`를 로컬에서 열어 64자리 값을 확인합니다. 채팅이나 저장소에 올리지 마세요. 설치 폴더는 관리자, SYSTEM과 Local Service만 읽을 수 있습니다.
2. 각 PC의 외부망 연결 영역에서 본인의 DDNS 주소를 `wss://`로 시작하는 형식으로 한 번 입력하고 서버 토큰을 넣습니다. 인증에 성공하면 주소가 기기에 저장되어 앱을 다시 시작하거나 업데이트한 뒤에도 유지됩니다. 기본 Render 주소를 쓰던 앱에서는 새 주소를 입력해야 합니다.
3. 토큰 저장과 자동 연결을 선택하면 인증이 성공한 서버 주소에 연결된 자격 증명을 Windows 자격 증명 관리자 또는 macOS 키체인에 저장합니다. 선택 해제는 자동 연결을 끕니다. 저장된 토큰은 OS 자격 증명 관리 화면의 `CrossDesk/Signaling/v2` 항목에서 삭제할 수 있습니다. 이전 테스트 빌드의 키체인 토큰은 서버 주소별로 구분되지 않았으므로 새 설정에서 토큰을 한 번 다시 입력합니다.
4. 내부망 연결을 먼저 시도하려면 같은 서버의 내부 주소를 `wss://` 형식으로 선택 입력합니다. 내부 연결을 열 수 없으면 앱은 DDNS 주소로 전환합니다. 내부망 주소를 비워 두면 DDNS 주소만 사용합니다.

내부 IP 인증서는 Caddy의 로컬 CA가 발급합니다. 기본적으로 각 기기에서 신뢰하지 않으므로 DDNS로 전환될 수 있습니다. 내부 IP 연결이 필요하면 서버의 `tls\pki\authorities\local\root.crt` **공개 인증서만** 신뢰할 수 있는 경로로 전달하고 서버와 SHA-256 지문을 직접 대조하세요. 로컬 CA를 신뢰하면 다른 사이트 인증에도 영향을 주므로 해당 서버와 키 관리를 신뢰할 경우에만 Windows 현재 사용자의 신뢰할 수 있는 루트 또는 macOS 로그인 키체인에 추가하세요. 개인 키나 tls 폴더 전체를 복사하지 마세요. 대안으로 공유기에서 DDNS 도메인을 내부 IP로 해석하도록 분할 DNS를 설정하면 공인 인증서로 접속할 수 있습니다.

## 개발 및 검증

- 서버는 기본적으로 127.0.0.1:8787에만 바인딩됩니다. 개발 시 프로세스 환경에 임시 `SIGNALING_TOKEN`을 지정합니다. PowerShell에서 `$env:SIGNALING_TOKEN = node -p "require('node:crypto').randomBytes(32).toString('hex')"`로 생성할 수 있습니다. Render와 Docker에도 같은 형식의 비밀값을 별도 설정해야 합니다. 서버는 토큰이 없으면 시작되지 않습니다.
- 서버 접속 제한은 전체 64개, IP별 동시 12개, IP별 60초 구간당 30회, 등록 대기 8초입니다. 홈 설치에서는 Caddy가 설정한 전달 IP를 사용합니다. 다른 공용 프록시 구성에서는 여러 사용자가 같은 IP 한도를 공유할 수 있습니다.
- 양쪽 디렉터리에서 `npm ci` 후 `signaling-server`에서 `npm test` 및 `node --import tsx --test ../app/test-signaling.mjs`를 실행합니다. 통합 테스트는 로컬 서버를 띄우고 Tauri 호출과 네트워크 주소를 모의 처리합니다. `app`에서 `npm run build`, `app/src-tauri`에서 `cargo test --locked signaling::tests`로 추가 검사합니다.
- 중지하려면 관리자 PowerShell에서 `'CrossDesk-Signaling','CrossDesk-Caddy' | ForEach-Object { Stop-ScheduledTask -TaskName $_; Disable-ScheduledTask -TaskName $_ }`를 실행합니다. 운영을 종료하면 `Remove-NetFirewallRule -Name CrossDesk-Caddy-Web`로 전용 규칙을 제거하고 공유기 포트 전달과 추가한 CA 신뢰도 해제합니다.

## macOS 설치 파일과 자동 업데이트

GitHub Actions의 빌드용 브랜치에서 생성하는 Apple Silicon용 DMG와 Intel용 DMG 중 Mac에 맞는 파일을 사용합니다. 빌드용 브랜치의 테스트 설치본은 정식 릴리스보다 낮은 RC 버전으로 생성됩니다.

기존 v0.4.0 앱은 GitHub Releases의 `latest.json`과 기존 공개키로 업데이트를 확인합니다. v0.4.1을 배포하려면 `main` 빌드가 기존 `TAURI_SIGNING_PRIVATE_KEY`로 플랫폼별 업데이트 파일을 서명하고 초안 릴리스에 올려야 합니다. 새 키로 교체하면 기존 설치본에서 검증에 실패할 수 있습니다. Tauri 업데이트 서명과 macOS의 Developer ID 코드 서명 및 공증은 별도입니다.

홈 서버 설치와 접속을 확인한 다음 릴리스 초안에 `latest.json` 및 Windows·Apple Silicon·Intel용 업데이트 파일과 서명이 들어 있는지 확인하고 게시합니다. 업데이트한 각 기기에는 먼저 홈 서버 토큰을 입력해야 합니다.

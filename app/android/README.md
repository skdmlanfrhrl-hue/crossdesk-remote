# CrossDesk Android 테스트 앱

Android 8.0 이상에서 Windows·macOS 화면을 보고 제어하는 앱입니다.

1. Windows 또는 Mac에서 CrossDesk 호스트를 실행하고 상대방 기기 ID와 PIN을 확인합니다.
2. Android 앱에서 홈 서버의 WSS 주소, 토큰, PC의 기기 ID와 PIN을 입력합니다.
3. PC에 승인 요청이 나타나면 승인합니다. 화면을 터치해 클릭하거나 드래그할 수 있습니다. 텍스트 입력란은 원격 클립보드를 통해 붙여넣습니다.

서버 주소는 인증 후 휴대폰에 저장됩니다. 이 테스트 앱은 토큰과 PIN을 기기에 저장하지 않습니다. 직접 제어 연결이 성립하지 않으면 기존 시그널링 릴레이를 시도합니다.

## APK 빌드

Node.js 22 이상, JDK 21, Android API 35, Android Build Tools 35.0.0, ZIP 도구가 필요합니다. `app`에서 `npm ci` 후 아래 환경 변수를 설정해 `bash android/build-apk.sh`를 실행합니다.

- `ANDROID_JAR`에 API 35의 `android.jar` 경로를 지정합니다.
- `ANDROID_BUILD_TOOLS`에 Build Tools 디렉터리를 지정합니다.
- `ANDROID_KEYSTORE`와 `ANDROID_KEY_ALIAS`에 앱 서명 키 저장소 경로와 별칭을 지정합니다.
- `ANDROID_KEYSTORE_PASSWORD`는 셸의 환경 변수로 제공합니다.

빌드된 APK는 `android/dist`에 생성됩니다. 같은 앱 ID로 업데이트를 설치하려면 이전과 같은 서명 인증서가 필요합니다.

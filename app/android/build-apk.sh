#!/usr/bin/env bash
set -euo pipefail

: "${ANDROID_JAR:?Set ANDROID_JAR to the Android API 35 android.jar}"
: "${ANDROID_BUILD_TOOLS:?Set ANDROID_BUILD_TOOLS to Android Build Tools 35.0.0}"
: "${ANDROID_KEYSTORE:?Set ANDROID_KEYSTORE to the APK signing keystore}"
: "${ANDROID_KEY_ALIAS:?Set ANDROID_KEY_ALIAS to the APK signing key alias}"
: "${ANDROID_KEYSTORE_PASSWORD:?Set the keystore password in the environment}"

android_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

cd "$android_dir/.."
npm exec --no -- tsc -p android/tsconfig.json --noEmit
npm exec --no -- vite build --config android/vite.config.ts
mkdir -p "$work/classes" "$work/dex" "$android_dir/dist"
javac --release 8 -classpath "$ANDROID_JAR" -d "$work/classes" "$android_dir"/src/org/crossdesk/client/*.java
jar cf "$work/classes.jar" -C "$work/classes" .
"$ANDROID_BUILD_TOOLS/d8" --lib "$ANDROID_JAR" --min-api 26 --output "$work/dex" "$work/classes.jar"
"$ANDROID_BUILD_TOOLS/aapt2" link -I "$ANDROID_JAR" --manifest "$android_dir/AndroidManifest.xml" -A "$android_dir/dist" -o "$work/unsigned.apk"
(cd "$work/dex" && zip -q "$work/unsigned.apk" classes.dex)
"$ANDROID_BUILD_TOOLS/zipalign" -f 4 "$work/unsigned.apk" "$work/aligned.apk"
version="$(sed -n 's/.*android:versionName="\([^"]*\)".*/\1/p' "$android_dir/AndroidManifest.xml")"
output="$android_dir/dist/CrossDesk-Android-$version.apk"
"$ANDROID_BUILD_TOOLS/apksigner" sign --ks "$ANDROID_KEYSTORE" --ks-key-alias "$ANDROID_KEY_ALIAS" --ks-pass env:ANDROID_KEYSTORE_PASSWORD --out "$output" "$work/aligned.apk"
"$ANDROID_BUILD_TOOLS/apksigner" verify --verbose "$output"

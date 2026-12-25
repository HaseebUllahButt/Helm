#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
sdk=${ANDROID_HOME:-"$HOME/Android/Sdk"}
bt="$sdk/build-tools/35.0.0"
jar="$sdk/platforms/android-35/android.jar"
key="$HOME/.android/helm-phone.jks"
umask 077
mkdir -p "$HOME/.android" build
if [[ ! -f "$key" ]]; then
  keytool -genkeypair -keystore "$key" -storepass android -keypass android -alias helm -keyalg RSA -validity 10000 -dname CN=Helm
fi
tmp=$(mktemp -d build/compile.XXXXXXXX)
trap 'rm -r "$tmp"' EXIT
mkdir "$tmp/classes" "$tmp/dex"
mkdir -p "$tmp/res/drawable"
cp ../../apps/web/public/icon-192.png "$tmp/res/drawable/helm.png"
"$bt/aapt2" compile --dir "$tmp/res" -o "$tmp/icon.zip"
"$bt/aapt2" compile --dir res -o "$tmp/res.zip"
"$bt/aapt2" link -o "$tmp/app.apk" -I "$jar" --manifest AndroidManifest.xml "$tmp/res.zip" "$tmp/icon.zip"
javac --release 8 -cp "$jar" -d "$tmp/classes" src/*.java
"$bt/d8" --min-api 30 --lib "$jar" --output "$tmp/dex" "$tmp"/classes/dev/helm/phone/*.class
(cd "$tmp/dex"; zip -q -0 ../app.apk classes.dex)
"$bt/zipalign" -f 4 "$tmp/app.apk" "$tmp/aligned.apk"
"$bt/apksigner" sign --ks "$key" --ks-pass pass:android --out build/Helm.apk "$tmp/aligned.apk"
"$bt/apksigner" verify build/Helm.apk

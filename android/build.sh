#!/bin/bash
# Builds Ezhuthu.apk without Android Studio or Gradle.
set -euo pipefail
cd "$(dirname "$0")"
T=${TOOLS:-/home/claude/tools}
ANDROID_JAR=$T/android.jar
AAPT2=$T/aapt2pkg/aapt2/bin/Linux/aapt2
DX_JAR=$(ls $T/dex2jar/*/lib/dx-*.jar)
SIGNER=$T/uber-apk-signer.jar

rm -rf build && mkdir -p build/res build/gen build/classes build/assets/web
cp -r ../web/index.html ../web/*.js build/assets/web/

chmod +x "$AAPT2"
"$AAPT2" compile --dir res -o build/res/res.zip
"$AAPT2" link -o build/unsigned.apk -I "$ANDROID_JAR" --manifest AndroidManifest.xml \
  -A build/assets --java build/gen --min-sdk-version 26 --target-sdk-version 34 build/res/res.zip

javac -source 8 -target 8 -nowarn -bootclasspath "$ANDROID_JAR" -classpath "$ANDROID_JAR" \
  -d build/classes $(find src build/gen -name '*.java') 2>&1 | grep -v "bootstrap class path\|^warning\|^1 warning" || true
java -cp "$DX_JAR" com.android.dx.command.Main --dex --min-sdk-version=26 --output=build/classes.dex build/classes

(cd build && cp unsigned.apk app.apk && zip -q -j app.apk classes.dex)

if [ ! -f signing.jks ]; then
  keytool -genkeypair -keystore signing.jks -storepass ezhuthu -keypass ezhuthu -alias ezhuthu \
    -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=Sreesh, O=Ezhuthu, C=AE" >/dev/null 2>&1
fi
java -jar "$SIGNER" -a build/app.apk --ks signing.jks --ksAlias ezhuthu --ksPass ezhuthu --ksKeyPass ezhuthu \
  -o build/signed --allowResign >/dev/null
cp build/signed/*.apk Ezhuthu.apk
java -jar "$SIGNER" -a Ezhuthu.apk --onlyVerify | grep -E "VERIFY|signature|zipalign" | head -5
ls -la Ezhuthu.apk

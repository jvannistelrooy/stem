#!/bin/bash
# Builds the app, boots an iPhone Simulator and records the automatic demo tour to a video.
# Usage (from app/ios):  scripts/record-tour.sh [output.mp4] [light|dark]
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="${1:-$PWD/stem-app-walkthrough.mp4}"
APPEARANCE="${2:-light}"

xcodebuild -version
xcodebuild -project Stem.xcodeproj -target Stem -configuration Debug -sdk iphonesimulator \
  -arch "$(uname -m)" CODE_SIGNING_ALLOWED=NO SYMROOT="$PWD/build" build | tee build.log | grep -E "error:|BUILD" || true
APP=build/Debug-iphonesimulator/Stem.app
test -d "$APP" || { echo "Build failed, see build.log"; exit 1; }

UDID=$(xcrun simctl list devices available -j | python3 -c "import json,sys; d=json.load(sys.stdin)['devices']; ph=[x for k,v in sorted(d.items()) if 'iOS' in k for x in v if x['name'].startswith('iPhone')]; m=[x for x in ph if x['name'] in ('iPhone 17','iPhone 16','iPhone 17 Pro','iPhone 16 Pro')] or ph; print(m[-1]['udid'])")
echo "Simulator: $UDID"
xcrun simctl boot "$UDID" 2>/dev/null || true
xcrun simctl bootstatus "$UDID" -b
open -a Simulator --args -CurrentDeviceUDID "$UDID" || true
xcrun simctl status_bar "$UDID" override --time "9:41" --batteryState charged --batteryLevel 100 --cellularBars 4 --wifiBars 3 || true
xcrun simctl ui "$UDID" appearance "$APPEARANCE" || true
xcrun simctl uninstall "$UDID" nl.hardwire.stem 2>/dev/null || true
xcrun simctl install "$UDID" "$APP"
# Allow notifications so no permission alert covers the tour.
xcrun simctl privacy "$UDID" grant notifications nl.hardwire.stem 2>/dev/null || true
sleep 3

rm -f "$OUT"
xcrun simctl io "$UDID" recordVideo --codec=h264 --force "$OUT" &
REC=$!
sleep 2
xcrun simctl launch "$UDID" nl.hardwire.stem -StemDemo YES -StemScreen tour
sleep 64          # the tour takes about 58 s
kill -INT $REC
wait $REC || true
xcrun simctl terminate "$UDID" nl.hardwire.stem || true
ls -la "$OUT"

# Stills of every main screen in the same appearance (for review): <out>-<screen>.png
for SCREEN in list detail debug add settings; do
  xcrun simctl terminate "$UDID" nl.hardwire.stem 2>/dev/null || true
  xcrun simctl launch "$UDID" nl.hardwire.stem -StemDemo YES -StemScreen "$SCREEN" >/dev/null
  sleep 5
  xcrun simctl io "$UDID" screenshot "${OUT%.mp4}-$SCREEN.png" >/dev/null
done
xcrun simctl terminate "$UDID" nl.hardwire.stem 2>/dev/null || true

#!/bin/bash
# Run from desktop/ after tauri build --bundles app. Preview only.
set -euo pipefail
arch=$(uname -m)
case "$arch" in arm64|x86_64) ;; *) exit 1 ;; esac
test "$arch" = "${1:-$arch}"
bundle="$PWD/target/release/bundle"
app="$bundle/macos/Bot Workbench.app"
out="$bundle/preview-$arch"
mkdir -p "$out"
scratch=$(mktemp -d)
mount="$scratch/mount"
trap 'if mount | grep -Fq " on $mount "; then hdiutil detach "$mount"; fi' EXIT

verify_app() {
  local root="$1" exe
  for exe in bot bot-desktop; do
    local binary="$root/Contents/MacOS/$exe"
    test -x "$binary"
    echo "$exe architecture $(lipo -archs "$binary")"
    test "$(lipo -archs "$binary")" = "$arch"
    codesign --verify --strict --verbose=2 "$binary"
    codesign --display --verbose=2 "$binary" 2>&1 | grep -E '^(Identifier|Signature|CDHash)='
  done
  codesign --verify --deep --strict --verbose=2 "$root"
  test -s "$root/Contents/_CodeSignature/CodeResources"
}

# Seal nested code first. Signing the app signs its main executable and
# resource envelope together. Never sign with --deep or edit a sealed bundle.
codesign --force --sign - --timestamp=none --identifier app.bot.workbench.gateway "$app/Contents/MacOS/bot"
codesign --force --sign - --timestamp=none "$app"
verify_app "$app"

ditto -c -k --keepParent "$app" "$out/Bot.app.zip"
mkdir "$scratch/image"
ditto "$app" "$scratch/image/Bot Workbench.app"
ln -s /Applications "$scratch/image/Applications"
hdiutil create -quiet -volname "Bot Workbench" -srcfolder "$scratch/image" -format UDZO -fs HFS+ "$out/Bot-$arch.dmg"
cd "$out"
shasum -a 256 Bot.app.zip "Bot-$arch.dmg" | tee SHA256SUMS
hdiutil verify "Bot-$arch.dmg"
hdiutil attach -readonly -nobrowse -mountpoint "$mount" "Bot-$arch.dmg"
ditto "$mount/Bot Workbench.app" "$scratch/from-dmg/Bot Workbench.app"
hdiutil detach "$mount"
ditto -x -k Bot.app.zip "$scratch/from-zip"
for kind in dmg zip; do
  copy="$scratch/from-$kind/Bot Workbench.app"
  echo "Checking $kind copy"
  verify_app "$copy"
  diff -qr "$app" "$copy"
done
shasum -a 256 -c SHA256SUMS
if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  echo "copies=$scratch" >> "$GITHUB_OUTPUT"
  echo "preview=$out" >> "$GITHUB_OUTPUT"
fi

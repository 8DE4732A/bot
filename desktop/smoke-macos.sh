#!/bin/bash
# Disposable macOS runner only. Do not overwrite a user's workspace choice.
set -euo pipefail
test "${GITHUB_ACTIONS:-}" = true
config="$HOME/Library/Application Support/app.bot.workbench"
mkdir -p "$config"
test ! -e "$config/workspace"
for kind in dmg zip; do
  (
    app="$1/from-$kind/Bot Workbench.app"
    echo "Launching verified $kind copy"
    cd "$(mktemp -d)"
    pwd -P | tr -d '\n' > "$config/workspace"
    port=18371
    if [[ "$kind" == zip ]]; then port=18372; fi
    "$app/Contents/MacOS/bot" gateway start --foreground --host 127.0.0.1 --port "$port" &
    gateway=$!
    trap 'kill "$gateway" || true' EXIT
    url="http://127.0.0.1:$port/"
    curl -fsS --retry 30 --retry-connrefused --retry-delay 1 "$url" -o /dev/null
    "$app/Contents/MacOS/bot-desktop" 2>desktop.log &
    desktop=$!
    for i in {1..30}; do grep -q "Workbench page loaded" desktop.log && break; sleep 1; done
    grep -q "Workbench page loaded" desktop.log
    kill -0 "$desktop"
    kill "$desktop"
    wait "$desktop" || true
    kill -0 "$gateway"
    curl -fsS "$url" -o /dev/null
    codesign --verify --deep --strict --verbose=2 "$app"
  )
done

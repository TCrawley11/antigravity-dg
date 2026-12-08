#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TARGET="${1:-$HOME/.gemini/config/plugins/dg}"

cd "$ROOT"
npm run build
agy plugin validate --strict plugin

mkdir -p "$TARGET"
rm -rf "$TARGET/dist" "$TARGET/skills" "$TARGET/assets"
cp -R plugin/. "$TARGET/"

echo "Installed Antigravity plugin dg -> $TARGET"
agy plugin validate --strict "$TARGET"

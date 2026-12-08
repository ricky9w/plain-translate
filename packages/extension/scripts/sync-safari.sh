#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC_DIR="$ROOT_DIR/.output/safari-mv3"
DEST_DIR="$ROOT_DIR/safari/Plain Translate/Shared (Extension)/Resources"

cd "$ROOT_DIR"
bun run build:safari

if [ ! -d "$SRC_DIR" ]; then
  echo "Missing $SRC_DIR" >&2
  exit 1
fi

mkdir -p "$DEST_DIR"
rsync -a --delete "$SRC_DIR/" "$DEST_DIR/"
echo "Synced Safari MV3 build to $DEST_DIR"

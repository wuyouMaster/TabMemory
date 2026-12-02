#!/bin/bash
set -euo pipefail

project="$(cd "$(dirname "$0")/.." && pwd)"
cd "$project"
export MACOSX_DEPLOYMENT_TARGET=13.0
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/Library/Caches/TabMemory-build/target}"
case "${1:-}" in
  ""|--bootstrap) ;;
  *) echo "Usage: ./scripts/build-macos.sh [--bootstrap]" >&2; exit 2 ;;
esac

if ! command -v cargo >/dev/null; then
  tool_cache="$HOME/Library/Caches/TabMemory-build"
  export CARGO_HOME="$tool_cache/cargo" RUSTUP_HOME="$tool_cache/rustup"
  export PATH="$CARGO_HOME/bin:$PATH"
  if [[ ! -x "$CARGO_HOME/bin/cargo" ]]; then
    if [[ "${1:-}" != "--bootstrap" ]]; then
      echo "Rust is required to build. Run ./scripts/build-macos.sh --bootstrap to install an isolated build toolchain." >&2
      exit 1
    fi
    mkdir -p "$tool_cache"
    curl --proto '=https' --tlsv1.2 -fLsS https://sh.rustup.rs -o "$tool_cache/install-rust.sh"
    /bin/sh "$tool_cache/install-rust.sh" -y --no-modify-path --profile minimal --default-toolchain stable
  fi
fi
mkdir -p build
stage="$(mktemp -d "$project/build/.stage.XXXXXX")"
trap 'rm -rf "$stage"' EXIT
bundle="$stage/TabMemory.app/Contents"
mkdir -p "$bundle/MacOS" "$bundle/Resources/bin" "$bundle/Resources/extension" "$bundle/Resources/licenses"
swift scripts/draw-icon.swift "$project" "$stage/TabMemory.iconset"
cargo build --locked --manifest-path src-tauri/Cargo.toml --release
cp "$CARGO_TARGET_DIR/release/tab-memory" "$bundle/MacOS/TabMemory"
swiftc -O native/bridge.swift -o "$bundle/Resources/bin/tabmemory-bridge"
swiftc -O native/collector.swift -o "$bundle/Resources/bin/tabmemory-collector"
"$bundle/Resources/bin/tabmemory-collector" --self-test
cp extension/manifest.json extension/*.js extension/icon-*.png "$bundle/Resources/extension/"
cp ui/assets/fonts/*-OFL.txt "$bundle/Resources/licenses/"
cp scripts/Info.plist "$bundle/Info.plist"
iconutil -c icns "$stage/TabMemory.iconset" -o "$bundle/Resources/TabMemory.icns"
codesign --force --sign - "$bundle/Resources/bin/tabmemory-bridge" "$bundle/Resources/bin/tabmemory-collector"
codesign --force --sign - "$stage/TabMemory.app"
codesign --verify --strict --deep "$stage/TabMemory.app"
if [[ -e build/TabMemory.app ]]; then mv build/TabMemory.app "$stage/previous.app"; fi
mv "$stage/TabMemory.app" build/TabMemory.app
ditto -c -k --keepParent build/TabMemory.app "$stage/TabMemory-macOS.zip"
mv "$stage/TabMemory-macOS.zip" build/TabMemory-macOS.zip
du -sh build/TabMemory.app build/TabMemory-macOS.zip

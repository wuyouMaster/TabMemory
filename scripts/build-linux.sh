#!/usr/bin/env bash
set -euo pipefail

project="$(cd "$(dirname "$0")/.." && pwd)"
cd "$project"
if [[ "$(uname -s)" != Linux ]]; then
  echo 'Build this package on a Debian or Ubuntu Linux host.' >&2
  exit 1
fi

architecture="$(dpkg --print-architecture)"
case "$architecture:$(uname -m)" in
  amd64:x86_64) target=x86_64-unknown-linux-gnu ;;
  arm64:aarch64) target=aarch64-unknown-linux-gnu ;;
  *) echo "Unsupported build architecture: $architecture ($(uname -m))" >&2; exit 1 ;;
esac
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$project/build/cargo}"
cargo test --locked --manifest-path native/portable/Cargo.toml --target "$target"
cargo build --release --locked --manifest-path native/portable/Cargo.toml --target "$target"
cargo build --release --locked --manifest-path src-tauri/Cargo.toml --target "$target"
release="$CARGO_TARGET_DIR/$target/release"

mkdir -p build
stage="$(mktemp -d "$project/build/.linux.XXXXXXXX")"
trap 'rm -rf "$stage"' EXIT
package="$stage/package"
app="$package/opt/tabmemory"
mkdir -p "$app/bin" "$app/extension" "$app/licenses" "$package/DEBIAN" "$stage/debian"
install -m 755 "$release/tab-memory" "$app/"
install -m 755 "$release/tabmemory-bridge" "$release/tabmemory-collector" "$app/bin/"
install -m 644 extension/manifest.json extension/*.js extension/icon-*.png "$app/extension/"
install -m 644 ui/assets/fonts/*-OFL.txt "$app/licenses/"
install -Dm 644 src-tauri/icons/icon.png "$package/usr/share/icons/hicolor/128x128/apps/tabmemory.png"
install -Dm 644 scripts/tabmemory.desktop "$package/usr/share/applications/tabmemory.desktop"
"$app/bin/tabmemory-collector" --self-test

# Generate dependency versions from the packaged ELF files on the build distribution.
cat > "$stage/debian/control" <<CONTROL
Source: tabmemory
Section: utils
Priority: optional
Maintainer: TabMemory contributors <noreply@localhost>

Package: tabmemory
Architecture: $architecture
Description: Floating memory monitor for Google Chrome tabs
CONTROL
depends="$(cd "$stage" && dpkg-shlibdeps -O "-e$app/tab-memory" \
  "-e$app/bin/tabmemory-bridge" "-e$app/bin/tabmemory-collector")"
depends="${depends#shlibs:Depends=}"
if [[ -z "$depends" ]]; then
  echo 'Could not determine package dependencies.' >&2
  exit 1
fi
# The tray backend loads AppIndicator at runtime.
if [[ "$depends" != *libayatana-appindicator3-1* ]]; then
  depends="$depends, libayatana-appindicator3-1"
fi
version="$(python3 -c 'import json; print(json.load(open("src-tauri/tauri.conf.json"))["version"])')"
cat > "$package/DEBIAN/control" <<CONTROL
Package: tabmemory
Version: $version
Architecture: $architecture
Maintainer: TabMemory contributors <noreply@localhost>
Section: utils
Priority: optional
Depends: $depends
Description: Floating memory monitor for Google Chrome tabs
CONTROL
chmod 755 "$package" "$package/DEBIAN"
output="TabMemory-Linux-$architecture.deb"
dpkg-deb --root-owner-group --build "$package" "$stage/$output"
mv "$stage/$output" "$project/build/"

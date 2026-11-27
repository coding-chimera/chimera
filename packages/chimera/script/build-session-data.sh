#!/usr/bin/env bash
# Build chimera-session-data and stage the optional N-API addon at
# chimera-session-data/prebuilds/<platform>-<arch>[-musl]/chimera-session-data.node.
# Missing artifacts never disable the legacy TypeScript session store.
#
# Usage:
#   packages/chimera/script/build-session-data.sh
#   packages/chimera/script/build-session-data.sh --target <rust-triple> [--platform <plat-arch>] [--zig]
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
CRATE="$ROOT/chimera-session-data"
GLIBC_FLOOR="${SESSION_DATA_GLIBC_FLOOR:-2.28}"
export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-11.0}"

TARGETS=()
PLATFORM=""
ZIG=0
while [ $# -gt 0 ]; do
  case "$1" in
    --target)   TARGETS+=("$2"); shift 2 ;;
    --platform) PLATFORM="$2"; shift 2 ;;
    --zig)      ZIG=1; shift ;;
    *) echo "unknown arg: $1" >&2; exit 1 ;;
  esac
done
if [ "${#TARGETS[@]}" -gt 1 ] && [ -n "$PLATFORM" ]; then
  echo "--platform only applies to a single --target build" >&2
  exit 1
fi

platform_for() {
  case "$1" in
    aarch64-apple-darwin)       echo "darwin-arm64" ;;
    x86_64-apple-darwin)        echo "darwin-x64" ;;
    x86_64-unknown-linux-gnu)   echo "linux-x64" ;;
    aarch64-unknown-linux-gnu)  echo "linux-arm64" ;;
    x86_64-unknown-linux-musl)  echo "linux-x64-musl" ;;
    aarch64-unknown-linux-musl) echo "linux-arm64-musl" ;;
    x86_64-pc-windows-msvc|x86_64-pc-windows-gnu)   echo "win32-x64" ;;
    aarch64-pc-windows-msvc|aarch64-pc-windows-gnu) echo "win32-arm64" ;;
    *) return 1 ;;
  esac
}

host_platform() {
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64)  echo "darwin-arm64" ;;
    Darwin-x86_64) echo "darwin-x64" ;;
    Linux-x86_64)  echo "linux-x64" ;;
    Linux-aarch64) echo "linux-arm64" ;;
    MINGW*-x86_64|MSYS*-x86_64)   echo "win32-x64" ;;
    MINGW*-aarch64|MSYS*-aarch64) echo "win32-arm64" ;;
    *) return 1 ;;
  esac
}

build_leg() {
  local target="$1" platform="$2" outdir lib
  local zig="$ZIG"
  if [ -n "$target" ]; then
    case "$target" in *.*) zig=1 ;; esac
    local host_os
    case "$(uname -s)" in
      Darwin) host_os=darwin ;;
      Linux)  host_os=linux ;;
      MINGW*|MSYS*|CYGWIN*) host_os=windows ;;
      *) host_os=other ;;
    esac
    case "$target" in
      *-unknown-linux-*) [ "$host_os" = linux ] || zig=1 ;;
      *-pc-windows-*)    [ "$host_os" = windows ] || { echo "[session-data] error: $target needs a Windows host (CI-native MSVC legs only; no local cross route)" >&2; exit 1; } ;;
      *-apple-darwin)    [ "$host_os" = darwin ] || { echo "[session-data] error: $target needs a macOS host (no local cross route)" >&2; exit 1; } ;;
    esac
    if [ "$zig" = "1" ]; then
      case "$target" in *-unknown-linux-gnu) target="$target.$GLIBC_FLOOR" ;; esac
    fi
    local base="${target%%.*}"
    if [ "$zig" = "1" ]; then
      command -v zig >/dev/null 2>&1 || { echo "[session-data] error: zig not installed (brew install zig)" >&2; exit 1; }
      command -v cargo-zigbuild >/dev/null 2>&1 || { echo "[session-data] error: cargo-zigbuild not installed (cargo install cargo-zigbuild)" >&2; exit 1; }
      echo "[session-data] building ${platform} (target ${target}, zig)"
    else
      echo "[session-data] building ${platform} (target ${target})"
    fi
    rustup target add "$base" >/dev/null 2>&1 || true
    local saved_encoded_rustflags="${CARGO_ENCODED_RUSTFLAGS-}"
    case "$target" in
      *-musl*) export CARGO_ENCODED_RUSTFLAGS="${saved_encoded_rustflags:+$saved_encoded_rustflags$(printf '\037')}-C$(printf '\037')target-feature=-crt-static" ;;
    esac
    if [ "$zig" = "1" ]; then
      cargo zigbuild --release --target "$target"
    else
      cargo build --release --target "$target"
    fi
    if [ -n "$saved_encoded_rustflags" ]; then
      export CARGO_ENCODED_RUSTFLAGS="$saved_encoded_rustflags"
    else
      unset CARGO_ENCODED_RUSTFLAGS
    fi
    outdir="$CRATE/target/$base/release"
  else
    echo "[session-data] building ${platform} (host toolchain)"
    cargo build --release
    outdir="$CRATE/target/release"
  fi

  case "$platform" in
    darwin-*) lib="$outdir/libchimera_session_data.dylib" ;;
    linux-*)  lib="$outdir/libchimera_session_data.so" ;;
    win32-*)  lib="$outdir/chimera_session_data.dll" ;;
    *) echo "[session-data] error: cannot derive library name for platform '$platform'" >&2; exit 1 ;;
  esac
  [ -f "$lib" ] || { echo "[session-data] error: built library not found at $lib" >&2; exit 1; }

  local dest="$CRATE/prebuilds/$platform"
  mkdir -p "$dest"
  # A fresh inode avoids stale macOS per-inode signature caches on dlopen.
  rm -f "$dest/chimera-session-data.node"
  cp "$lib" "$dest/chimera-session-data.node"
  echo "[session-data] staged $dest/chimera-session-data.node ($(du -h "$dest/chimera-session-data.node" | cut -f1))"
}

cd "$CRATE"
if [ "${#TARGETS[@]}" -eq 0 ]; then
  if [ -z "$PLATFORM" ]; then
    if ! PLATFORM="$(host_platform)"; then
      echo "unrecognized host $(uname -s)-$(uname -m); pass --target or --platform" >&2
      exit 1
    fi
  fi
  build_leg "" "$PLATFORM"
else
  for leg in "${TARGETS[@]}"; do
    leg_platform="$PLATFORM"
    if [ -z "$leg_platform" ]; then
      if ! leg_platform="$(platform_for "${leg%%.*}")"; then
        echo "cannot map rust target '$leg' to a platform name; pass --platform" >&2
        exit 1
      fi
    fi
    build_leg "$leg" "$leg_platform"
  done
fi

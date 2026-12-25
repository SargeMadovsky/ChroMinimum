#!/usr/bin/env bash
# Use cef-rs's versioned client SDK for compilation, as on Windows.
# Pass the matching native runtime and resources to the bundler only.
set -euo pipefail
cd "$(dirname "$0")/.."
version='160.1.0+g2ac1e63+chromium-160.0.8195.19'
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)
    platform=linux64
    sha1=b0c3676197c218b80d1ad1b66622b7245a40abbc
    ;;
  Darwin-arm64)
    platform=macosarm64
    sha1=410dbb172645042c4a77c17f007bdc3f30983fae
    ;;
  *) echo 'Unsupported platform' >&2; exit 1 ;;
esac
base="cef_binary_${version}_${platform}_beta_minimal"
mkdir -p target
archive="target/$base.tar.xz"
curl --retry 4 --fail --location --silent --show-error --proto '=https' \
  "https://cef-builds.spotifycdn.com/${base//+/%2B}.tar.xz" -o "$archive"
# Pinned to the file hashes in the CEF build index.
echo "$sha1  $archive" | shasum -a 1 -c -
shasum -a 256 "$archive"
tar -xf "$archive" -C target
cef="$PWD/target/$base"
cp "$cef/CREDITS.html" "$cef/Release/"
if [[ "$platform" == linux64 ]]; then
  cp -R "$cef/Resources/." "$cef/Release/"
fi
CEF_PATH="$cef/Release" target/release/bundle
if [[ -f "$cef/LICENSE.txt" ]]; then
  cp "$cef/LICENSE.txt" third_party/cef/LICENSE
else
  cp "$cef/LICENSE" third_party/cef/LICENSE
fi

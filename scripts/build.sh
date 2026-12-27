#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ "$(uname -s)" == Darwin ]]; then
  cargo build --locked --release --lib --bin chrominimum --bin chrominimum_helper --bin bundle
else
  cargo build --locked --release --lib --bin chrominimum --bin bundle
  # Chromium's close() wrapper resolves the next definition in load order.
  LC_ALL=C readelf -d target/release/chrominimum | awk '
    /NEEDED/ { print }
    /NEEDED.*\[libcef\.so\]/ { cef = NR }
    /NEEDED.*\[libc\.so\.6\]/ { libc = NR }
    END {
      if (!cef || !libc || cef >= libc) {
        print "Expected libcef.so before libc.so.6" > "/dev/stderr"
        exit 1
      }
    }'
fi
bash scripts/bundle-unix-160.sh

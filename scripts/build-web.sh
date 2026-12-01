#!/usr/bin/env bash
# Build the offline, single-file difem page.
#
# Requires: rustup target wasm32-unknown-unknown, wasm-bindgen CLI, optionally
# wasm-opt from binaryen. If the tools are not on PATH they are looked up in
# ./tools/bin (the development setup used by this repo).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

find_tool() {
  local name="$1"
  if command -v "$name" >/dev/null 2>&1; then command -v "$name"; return; fi
  if [ -x "$ROOT/tools/bin/$name" ]; then echo "$ROOT/tools/bin/$name"; return; fi
  return 1
}

WASM_BINDGEN="$(find_tool wasm-bindgen || true)"
WASM_OPT="$(find_tool wasm-opt || true)"
if [ -z "$WASM_BINDGEN" ]; then
  echo "error: wasm-bindgen not found. Install it with: cargo install wasm-bindgen-cli --version 0.2.130" >&2
  exit 1
fi

# The workspace may use a local CARGO_HOME when the default registry is not
# writable (sandboxes); honour it if present.
if [ -z "${CARGO_HOME:-}" ] && [ -d "$ROOT/dv8/.cargo" ]; then
  export CARGO_HOME="$ROOT/dv8/.cargo"
fi

echo "==> building dv8-wasm"
cargo build --manifest-path dv8/Cargo.toml -p dv8-wasm --target wasm32-unknown-unknown --release

mkdir -p web/pkg
echo "==> generating bindings"
"$WASM_BINDGEN" --target no-modules \
  --out-dir web/pkg --out-name dv8 \
  dv8/target/wasm32-unknown-unknown/release/dv8_wasm.wasm

if [ -n "$WASM_OPT" ]; then
  echo "==> optimising wasm"
  "$WASM_OPT" -O3 --strip-debug web/pkg/dv8_bg.wasm -o web/pkg/dv8_bg.wasm
fi

if [ ! -f web/ambe.wasm ]; then
  echo "error: web/ambe.wasm is missing. Run scripts/build-ambe.sh (needs Docker + emsdk) or restore the committed file." >&2
  exit 1
fi

echo "==> inlining assets"
python3 scripts/inline_web.py

SIZE=$(wc -c < dist/difem.html)
echo "==> wrote dist/difem.html (${SIZE} bytes)"

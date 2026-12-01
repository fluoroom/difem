#!/usr/bin/env bash
# Rebuild web/ambe.wasm from xombe (MIT) with Emscripten.
#
# The built wasm is committed so the page can be built without Docker; this
# script is for reproducibility and updates. Pinned xombe commit:
#   2f0a8e744645b51c1749a39c8a4ee581fef1f20a
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$ROOT/build/xombe"
mkdir -p "$ROOT/build"
if [ ! -d "$SRC/.git" ]; then
  git clone https://github.com/x0rro/xombe.git "$SRC"
fi
git -C "$SRC" fetch --quiet origin
git -C "$SRC" checkout --quiet 2f0a8e744645b51c1749a39c8a4ee581fef1f20a
docker run --rm -v "$ROOT":/work -w /work/build/xombe emscripten/emsdk:latest bash -lc '
  set -e
  emcmake cmake -S . -B build-wasm -DCMAKE_BUILD_TYPE=Release \
    -DXOMBE_ENCODER=ON -DXOMBE_DSTAR=ON \
    -DXOMBE_BUILD_TOOLS=OFF -DXOMBE_BUILD_TESTS=OFF -DXOMBE_WERROR=OFF
  cmake --build build-wasm -j8
  emcc /work/scripts/ambe_shim.c -Iinclude -Ibuild-wasm/include \
    build-wasm/libxombe.a -O3 -std=c99 -sSTANDALONE_WASM=1 \
    -sALLOW_MEMORY_GROWTH=0 \
    -sEXPORTED_FUNCTIONS="_js_frame_in,_js_frame_out,_js_pcm_in,_js_pcm_out,_js_dec_init,_js_dec_frame,_js_enc_init,_js_enc_delay,_js_enc_frame,_js_enc_flush" \
    -sEXPORTED_RUNTIME_METHODS="" --no-entry -o /work/web/ambe.wasm
'
ls -l "$ROOT/web/ambe.wasm"

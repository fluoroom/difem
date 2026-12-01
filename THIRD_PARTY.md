# Third-party components

## xombe — AMBE/AMBE+2 codec

- Upstream: <https://github.com/x0rro/xombe>
- Pinned commit for `web/ambe.wasm`: `2f0a8e744645b51c1749a39c8a4ee581fef1f20a`
- License: MIT (see `web/ambe.LICENSE`)
- Built into `web/ambe.wasm` through `scripts/ambe_shim.c` and
  `scripts/build-ambe.sh`, and inlined into `dist/difem.html`.
- **Patents:** AMBE and AMBE+2 are patented by Digital Voice Systems, Inc.
  xombe is an independent reverse-engineered implementation and is **not**
  licensed by DVSI. The difem project ships it as an optional codec at the
  user's risk, with no DVSI licence and no warranty. This is not legal advice.
- Scope used here: AMBE+2 2450 (DMR, YSF) and AMBE 2400 (D-STAR), encode and
  decode, 160 samples per 20 ms frame at 8 kHz.

## Codec2 — M17 voice

- Upstream C library: <https://github.com/drowe67/codec2>, LGPL-2.1.
- Rust crate: `codec2` (pure-Rust implementation, LGPL-2.1/MIT), used by
  `dv8-wasm` and `dv8-cli`.
- Compiled into the wasm/CLI frontends; not linked into the mode crates.

## Rust dependencies

- `wasm-bindgen` (MIT OR Apache-2.0) — wasm bindings.
- `hound` (Apache-2.0) — WAV I/O in `dv8-cli`.
- `codec2` crate and its dependencies — see the crate metadata.
- The engine crates have no third-party runtime dependencies.

## Protocol references

M17 specification and libm17 (GPL-2.0-or-later), ETSI TS 102 361, MMDVM /
MMDVMHost / DStarRepeater / dsd-fme / OP25 (GPL) were used as references for
protocol facts and for generating independent golden vectors. No GPL code was
copied into the MIT/Apache-2.0 engine; see `dv8/PROJECT_STATE.md`.

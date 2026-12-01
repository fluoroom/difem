# Third-party components

The reusable engine and its codecs live in the [`dv8`](dv8) submodule. See
[`dv8/THIRD_PARTY.md`](dv8/THIRD_PARTY.md) for the authoritative list and
licenses.

* **xombe** — MIT, vendored in `dv8/crates/dv8-ambe/vendor/xombe`; provides
  AMBE/AMBE+2 encoding and decoding for DMR, D-STAR and YSF. AMBE/AMBE+2 are
  patented by DVSI; xombe is an independent reverse-engineered implementation,
  not DVSI-licensed.
* **blip25-vocoder** — MIT, compiled into dv8 for P25 Phase 1 IMBE; see its
  `PATENT_NOTICE.md`.
* **Codec2** — LGPL-2.1/MIT, via the Rust `codec2` crate in `dv8-wasm`/`dv8-cli`.
* **wasm-bindgen** — MIT OR Apache-2.0.
* **hound** — Apache-2.0, CLI WAV I/O.

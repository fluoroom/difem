# difem — project state

Snapshot: **2026-12-01**. App repository: <https://github.com/fluoroom/difem>.
Engine: [`dv8`](dv8) submodule (<https://github.com/fluoroom/dv8>).

## 1. Summary

difem is a working browser frontend for a real handheld/mobile radio: it keys
the radio over a serial DTR/RTS line, sends 4FSK/GMSK audio into the radio's
9600 baud data port, and decodes the discriminator audio coming back. The
`dist/difem.html` file is a single offline HTML page (~410 KB) with the wasm
engine and Codec2 inlined.

Evidence at this snapshot:

* **Browser self-test passes all three modes from `file://`** in headless
  Chrome 156:
  `M17: PASS (headers 1, voice 211)`, `DMR: PASS (headers 1, voice 417)`,
  `DSTAR: PASS (headers 1, voice 403)`; `data-selftest="pass"`.
* **Engine suite:** 102 tests pass in `dv8` (`cargo test --workspace`).
* **Native round-trip:** `dv8 selftest` passes M17, DMR and D-STAR.
* **UI:** dark single-page layout, device/serial selection, per-mode config,
  live meters, event log, frame export, calibration tone, offline build.

## 2. What the page does

| Area | Status |
|---|---|
| Offline single-file page (`file://`, no network) | working |
| wasm engine load (`--target no-modules`, base64 wasm) | working |
| Audio capture (Web Audio + AudioWorklet, 48 kHz graph) | working (fake-device tested; real radio pending) |
| Audio playback (AudioWorklet queue, output device via `setSinkId`) | working |
| Web Serial port selection, DTR/RTS PTT, fail-safe line low | working (untested with a physical adapter) |
| Key-up delay / TX tail control | working |
| M17 microphone → Codec2 3200 → TX | working in loopback and self-test |
| M17 RX → Codec2 decode → monitor | working in loopback; speaker path untested without hardware |
| DMR TX: repeated Voice LC header, voice bursts, terminator | working (self-test and Rust tests) |
| DMR RX: header/terminator, 72-bit AMBE frames, hex log/export | working |
| D-STAR TX: preamble, header, voice frames, EOT | working |
| D-STAR RX: header, 72-bit frames, EOT | working |
| Imported 72-bit AMBE frames (binary or hex) | working |
| 1 kHz line-up tone | working |
| Local settings persistence | working |
| Offline frame/log export | working |

## 3. How it is built

```
scripts/build-web.sh
  → cargo build -p dv8-wasm --target wasm32-unknown-unknown --release
  → wasm-bindgen --target no-modules
  → wasm-opt -O3
  → scripts/inline_web.py  (base64 wasm + glue + app.js + style.css → dist/difem.html)
```

`web/app.js` is a classic script (no modules) because `file://` blocks ES
modules. The audio worklet source is a string passed to
`audioWorklet.addModule(data:...)` because Chrome 156 rejects blob and file
worklet URLs from `file://`. The wasm classes are attached to the
`wasm_bindgen` function object in no-modules mode.

The page's audio path:

```
getUserMedia → MediaStreamSource → capture worklet (10 ms blocks, downmix)
            → main thread → engine.process_rx → JSON events → UI + Codec2 monitor

engine.pull_tx (20 ms) → player worklet queue → output device
```

TX state machine: PTT line high → 250 ms key-up delay → prefill 100 ms of
engine audio → 20 ms pull interval; on release, `end_over()`, a configurable tail
(default 400 ms), queue clear, then PTT line low.

## 4. Test matrix

| Test | Environment | Result |
|---|---|---|
| Engine unit/integration tests | Linux, Rust 1.97, no hardware | 102 pass |
| `dv8 selftest` (native) | Linux | all three modes pass |
| Offline HTML load + wasm init | Chrome 156 headless, `file://` | pass |
| Browser engine self-test (3 modes) | Chrome 156 headless, `file://` | pass |
| Visual layout | Chrome 156 headless screenshot, 1500×1100 | reviewed |
| Real sound card / radio | — | **pending (needs bench)** |
| Real USB-serial PTT | — | **pending (needs adapter)** |
| FTM-150 9600 port | — | **pending (needs radio)** |

## 5. Known limitations

1. **No AMBE voice.** DMR/D-STAR transmit valid framing and silence or imported
   frames; live voice is not synthesised. This is a patent/licensing boundary,
   not a bug. M17 live voice works.
2. **DMR is not a full Tier II subscriber yet.** No CACH, no embedded LC, no
   A–F superframe; the TX sends the voice sync every burst and repeats the Voice
   LC header twice for acquisition. A commercial radio may still unmute with the
   right colour code/TG, but this is unverified on hardware.
3. **D-STAR slow data is filler.** Text/GPS/header-copy are not generated;
   late-entry receivers rely on the initial header.
4. **No audio-hardware validation.** The sandbox used for development has no
   `/dev/snd`, no serial adapter and no radio. `getUserMedia` constraints were
   verified with Chrome's fake devices only. Expect to tune levels and, possibly,
   the input device's AGC/echo-cancellation settings on a real machine.
5. **Web Serial is Chrome/Edge only** and file:// permission persistence is not
   guaranteed. A localhost server is recommended for regular use.
6. **Single sample rate.** The page runs a 48 kHz AudioContext; devices that
   refuse it are resampled by Chrome. M17 mic audio is downsampled to 8 kHz in
   JS with a 63-tap FIR; the RX monitor upsamples linearly (adequate for voice,
   not hi-fi).
7. **No squelch/level gating.** The receivers process everything; a noisy input
   can produce false syncs (voice has no CRC in any of these modes).
8. **The 1 kHz tone is a line-up aid, not a certified deviation measurement.**

## 6. Next steps

1. **Bench bring-up** (highest priority):
   * FTM-150 10-pin DATA cable, 9600 mode, open squelch;
   * measure TX deviation vs the gain slider and document a default;
   * confirm RX discriminator level and adjust the input device;
   * verify PTT polarity, key-up delay, tail and that both lines drop on unplug.
2. **Real-signal captures**: record discriminator audio from an M17 radio, a DMR
   repeater and a D-STAR radio; add them as fixtures and tune sync thresholds
   against them.
3. **DMR completeness**: CACH, embedded LC, superframe, CSBK/UDT, talker alias.
4. **D-STAR completeness**: slow-data text/GPS/header copy, late entry.
5. **UI polish**: waterfall/constellation, per-mode presets, saved device
   presets, better mobile layout, keyboard shortcut help.
6. **AMBE options**: keep the core clean; add an optional frontend plugin for a
   DVSI dongle over Web Serial or an explicitly licensed encoder, with a clear
   UI warning.
7. **CI**: headless Chrome self-test in CI, wasm size budget, clippy/fmt.

## 7. Repository state

```
difem/
  README.md
  PROJECT_STATE.md
  dist/difem.html          committed offline build
  web/index.html            source page + placeholders
  web/app.js                UI, audio, PTT, selftest
  web/style.css
  web/pkg/                  generated (gitignored)
  scripts/build-web.sh
  scripts/inline_web.py
  dv8/                      engine submodule (own README/PROJECT_STATE)
```

`refs/`, `tools/`, `web/pkg/` and `.cargo/` are development artifacts and are
not part of the deliverable. The engine repository is the reusable part; this
repository is a frontend and a build.

## 8. Legal

* difem: MIT OR Apache-2.0.
* The page bundles Codec2 (LGPL-2.1) for M17 voice.
* No AMBE encoder/decoder is included; AMBE+2 is patented by DVSI.
* Operating a transmitter requires an appropriate licence and mode
  authorisation; the software cannot grant that.

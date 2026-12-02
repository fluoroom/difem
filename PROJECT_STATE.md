# difem — project state

Snapshot: **2026-12-01**. App repository: <https://github.com/fluoroom/difem>.
Engine: [`dv8`](dv8) submodule (<https://github.com/fluoroom/dv8>).

## 1. Summary

difem is a working browser frontend for a real handheld/mobile radio: it keys
the radio over a serial DTR/RTS line, sends 4FSK/GMSK audio into the radio's
9600 baud data port, and decodes the discriminator audio coming back. Voice is
decoded live for M17 (Codec2), DMR/D-STAR/YSF (xombe AMBE) and P25 Phase 1
(blip25 IMBE). The `dist/difem.html` file is a single offline HTML page
(~1.07 MB) with the engine wasm (AMBE module and IMBE included) inlined.

Evidence at this snapshot:

* **Browser self-test passes all five modes + AUTO from `file://`** in headless
  Chrome 156, including decoded voice:
  `M17: PASS (voice 207, audio RMS 3827)`, `DMR: PASS (voice 417, RMS 4769)`,
  `DSTAR: PASS (voice 403, RMS 5176)`, `YSF: PASS (voice 205, RMS 4769)`,
  `P25: PASS (voice 279, RMS 2438)`, `AUTO: PASS (detected DMR)`;
  `data-selftest="pass"`.
* **Live capture path verified headless:** Chrome's fake microphone plays a
  synthesized 48 kHz DMR discriminator WAV through the page's real
  capture → `process_rx` path. The page syncs DMR and decodes voice, AUTO
  detects DMR, two consecutive overs key and unkey cleanly, a tap shorter than
  the key-up delay ends fully unkeyed, P25 silence keys, and the console stays
  clean (`node scripts/test-web.mjs`). The source page also loads
  `style.css`/`pkg/dv8.js` over HTTP with the full stylesheet applied.
* **Docker static server:** `docker compose up -d --build` builds an
  `nginx:1.29-alpine` image, publishes it on localhost, and serves the committed
  page with gzip and no-cache/security headers; `/healthz` reports healthy and
  headless Chrome loads the wasm and styles from the container with no console
  errors.
* **Engine suite:** 134 tests pass in `dv8` (`cargo test --workspace`).
* **Native round-trip:** `dv8 selftest` passes all five modes with audio RMS
  checks; `dv8 mod`/`demod --voice-out` encode and decode voice WAVs.
* **UI:** dark single-page layout, four independent radio/operator audio
  devices, serial selection, per-mode config, live meters, event log, frame
  export, calibration tone, offline build.

## 2. What the page does

| Area | Status |
|---|---|
| Offline single-file page (`file://`, no network) | working |
| wasm engine load (`--target no-modules`, base64 wasm) | working |
| Audio capture (Web Audio + AudioWorklet, 48 kHz graph) | working (fake-device tested; real radio pending) |
| Audio playback (AudioWorklet queue, radio output and monitor output on separate AudioContexts via `setSinkId`) | working (fake-device tested) |
| Device selection: radio input (RX), radio output (TX), microphone, speaker/monitor; four independent devices; labels after permission, hot-plug refresh | working |
| Web Serial port selection, DTR/RTS PTT, fail-safe line low | working (untested with a physical adapter) |
| Key-up delay / TX tail control | working |
| M17 microphone → Codec2 3200 → TX | working in loopback and self-test |
| M17 RX → Codec2 decode → monitor | working in loopback; speaker path untested without hardware |
| DMR TX: repeated Voice LC header, voice bursts, terminator | working (self-test and Rust tests) |
| DMR RX: header/terminator, 72-bit AMBE frames, decoded to the speaker | working |
| D-STAR TX: preamble, header, voice frames, EOT | working |
| D-STAR RX: header, 72-bit frames, decoded to the speaker, EOT | working |
| YSF/C4FM TX: 200 ms preamble, header, FICH, CSD callsigns, V/D Mode 1 voice, terminator | working |
| YSF/C4FM RX: sync, FICH, CSD, voice frames, decoded to the speaker, terminator | working |
| P25 TX: 200 ms preamble, NAC/NID, LDU1/LDU2, 18-byte IMBE voice, TDU | working |
| P25 RX: sync/NID, LDU cadence, LC source/dest, IMBE frames decoded to the speaker | working |
| AMBE codec: live microphone encode + received voice decode via xombe (DMR/YSF AMBE+2, D-STAR AMBE 2400) | working |
| P25 IMBE codec: live microphone encode + received voice decode via blip25 | working |
| AUTO RX: five receivers in parallel, header-weighted lock, PTT follows detected mode | working |
| CLI `demod --mode auto` on WAV captures | working for all five synthesized modes |
| Imported 72-bit AMBE frames (binary or hex) | working |
| 1 kHz line-up tone (keys PTT for 2 s) and TX output meter | working |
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

`web/index.html` is also directly runnable: it links `style.css`, `pkg/dv8.js`
and `app.js`, and `scripts/serve-web.py` serves the folder with the right wasm
MIME type and no-cache headers. `scripts/inline_web.py` replaces those three
tags with the inline assets for `dist/difem.html`.

The page's audio path (four independent devices):

```
radio input  → getUserMedia → capture worklet → onRadioCapture → engine.process_rx
microphone   → getUserMedia → capture worklet → onMicCapture → codec → engine TX

engine.pull_tx (20 ms) → player worklet → radio output device
decoded RX  → Codec2/AMBE/IMBE decode → monitor worklet → monitor output device
```

TX state machine: PTT line high → 250 ms key-up delay → prefill 100 ms of
engine audio → 20 ms pull interval; on release, encoder flush, voice-queue
drain, `end_over()` + `key(false)`, a configurable tail (default 400 ms), queue
clear, then PTT line low. The engine key is explicitly released; `end_over()`
alone leaves the transmitter keyed and breaks later overs.

## 4. Test matrix

| Test | Environment | Result |
|---|---|---|
| Engine unit/integration tests | Linux, Rust 1.97, no hardware | 134 pass |
| `dv8 selftest` (native) | Linux | all five modes pass |
| `dv8-scan` synthesized lock test | Linux, all five modes | pass |
| Offline HTML load + wasm init | Chrome 156 headless, `file://` | pass |
| Browser engine self-test (5 modes + AUTO, audio RMS) | Chrome 156 headless, `file://` | pass |
| Live capture → `process_rx` (fake mic DMR, sync + decoded voice + AUTO) | Chrome 156 headless | pass |
| PTT key/unkey, two overs, quick tap, P25 silence | Chrome 156 headless | pass |
| Source page CSS/JS/wasm over HTTP | Chrome 156 headless + `serve-web.py` | pass |
| Docker Compose static server (gzip, health, browser load) | Docker 29 / nginx 1.29-alpine | pass |
| Device lists + four independent radio/operator devices | Chrome 156 headless | pass |
| Line-up tone keys PTT, TX and monitor worklets render into the audio graph, meter resets | Chrome 156 headless | pass |
| AMBE round-trip (xombe wasm, DMR/YSF + D-STAR) | Node + Chrome, no hardware | pass |
| P25 IMBE round-trip + golden LDUs | Node/CLI/Chrome, no hardware | pass |
| Visual layout | Chrome 156 headless screenshot, 1500×1100 | reviewed |
| Real sound card / radio | — | **pending (needs bench)** |
| Real USB-serial PTT | — | **pending (needs adapter)** |
| FTM-150 9600 port | — | **pending (needs radio)** |

## 5. Known limitations

1. **AMBE lives in dv8.** The engine now carries xombe (MIT) in `dv8-ambe`;
   this page loads the module with `engine.ambe_wasm()`. AMBE/AMBE+2 are DVSI
   patents and xombe is an independent reverse-engineered implementation; see
   `dv8/THIRD_PARTY.md`. The mode layer remains codec-agnostic.
2. **DMR is not a full Tier II subscriber yet.** No CACH, no embedded LC, no
   A–F superframe; the TX sends the voice sync every burst and repeats the Voice
   LC header twice for acquisition. A commercial radio may still unmute with the
   right colour code/TG, but this is unverified on hardware.
3. **D-STAR slow data is filler.** Text/GPS/header-copy are not generated;
   late-entry receivers rely on the initial header.
4. **YSF is V/D Mode 1 only.** The page sends the FICH, a CSD callsign header,
   CSD1 in every communications frame and a terminator; text/GPS, V/D Mode 2,
   voice-FR/data-FR, DG-ID receive filtering and low-deviation mode are pending.
5. **P25 is Phase 1 conventional voice only.** No HDU, TSDU/PDU/CSBK, trunking,
   encryption, LC Reed-Solomon correction or Phase 2; the exact filter and
   deviation match still need a hardware check.
6. **No audio-hardware validation.** The sandbox used for development has no
   `/dev/snd`, no serial adapter and no radio. `getUserMedia` constraints and
   the full capture → `process_rx` path are verified with Chrome's fake devices
   and a synthesized DMR WAV only. Expect to tune levels and, possibly, the
   input device's AGC/echo-cancellation settings on a real machine.
7. **Web Serial is Chrome/Edge only** and file:// permission persistence is not
   guaranteed. A localhost server is recommended for regular use.
8. **Single sample rate.** The page runs a 48 kHz AudioContext; devices that
   refuse it are resampled by Chrome. M17 mic audio is downsampled to 8 kHz in
   JS with a 63-tap FIR; the RX monitor upsamples linearly (adequate for voice,
   not hi-fi).
9. **No squelch/level gating.** The receivers process everything; a noisy input
   can produce false syncs (voice has no CRC in any of these modes).
10. **AUTO detection is heuristic.** It runs five receivers concurrently, can
    lock late or on a false header, and PTT uses the last detected mode. A real
    radio bench is still required.
11. **The 1 kHz tone is a line-up aid, not a certified deviation measurement.**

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
5. **YSF completeness**: FICH/CSD text and GPS, DG-ID receive filtering,
   low-deviation operation, V/D Mode 2 and voice-FR/data-FR.
6. **P25 completeness**: HDU, TSDU/PDU/CSBK, LC Reed-Solomon correction,
   trunking, encryption signalling and Phase 2.
7. **AUTO robustness**: tune score weights/hysteresis on real captures and show
   per-mode confidence in the UI.
8. **UI polish**: waterfall/constellation, per-mode presets, saved device
   presets, better mobile layout, keyboard shortcut help.
9. **AMBE options**: xombe covers live voice in the page and CLI; a DVSI codec
   or dongle can replace it behind the same `dv8-ambe` API.
10. **CI**: run `node scripts/test-web.mjs` (headless Chrome self-test + fake-mic
    live path) in CI, wasm size budget, clippy/fmt.

## 7. Repository state

```
difem/
  README.md
  PROJECT_STATE.md
  dist/difem.html          committed offline build
  web/index.html            source page (runnable over HTTP; inlined into dist)
  web/app.js                UI, audio, PTT, selftest
  web/style.css
  web/pkg/                  generated (gitignored)
  scripts/build-web.sh
  scripts/inline_web.py
  scripts/serve-web.py      source-page dev server
  scripts/test-web.mjs      browser regression test
  Dockerfile                nginx image for the built page
  compose.yaml              localhost static server
  deploy/nginx.conf         gzip/cache/security headers
  dv8/                      engine submodule (all codecs, own docs)
```

`refs/`, `tools/`, `web/pkg/` and `.cargo/` are development artifacts and are
not part of the deliverable. The engine repository is the reusable part; this
repository is a frontend and a build.

## 8. Legal

* difem: MIT OR Apache-2.0.
* Codec2 (LGPL-2.1), xombe (MIT) and blip25 (MIT) provide voice through
  `dv8-wasm`/`dv8-cli`.
* AMBE/AMBE+2 are patented by DVSI; xombe is an independent reverse-engineered
  implementation. blip25 carries its own patent notice. See
  `dv8/THIRD_PARTY.md`, `dv8/crates/dv8-ambe/vendor/xombe/LICENSE` and the
  blip25 repository.
* Operating a transmitter requires an appropriate licence and mode
  authorisation; the software cannot grant that.

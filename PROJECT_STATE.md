# difem — project state

Snapshot: **2026-12-04**. App repository: <https://github.com/fluoroom/difem>.
Engine: [`dv8`](dv8) submodule (<https://github.com/fluoroom/dv8>).

## 0. Handoff snapshot — 2026-12-04

The working tree is **uncommitted** in both this repository and the `dv8`
submodule. Review, commit and re-run the tests below before continuing.

### 0.1 Changes in this working tree

**Manual RX polarity (all modes, test aid)**

* `dv8/crates/dv8-wasm/src/lib.rs`: `rx_inverted` field;
  `set_rx_inverted(bool)` negates every RX sample before the receivers and
  resets receiver state; `rx_inverted()` getter; `"rxInverted"` in the status
  JSON.
* `dv8/crates/dv8-cli/src/main.rs`: `dv8 demod ... --invert`.
* `web/index.html`: **Devices & keying → Radio interface → RX polarity**
  (Normal / Inverted).
* `web/app.js`: `rxPolarity` setting, persistence, boot application, log line,
  `audioInfo().rxInverted`; toggling resets the receivers.
* `scripts/test-web.mjs`: synthetic inverted-DMR check plus UI-to-engine check.

**DMR robustness**

* `dv8/crates/dv8-dmr/src/rx.rs`:
  * **Voice-continuity gate**: a voice sync arriving more than 400 symbols
    (~83 ms) after the previous one is dropped. Real DMR voice bursts arrive
    every 60 ms (288 symbols). This stops data/idle channels from emitting
    ~4 fps of noise. Cost: the first 60 ms burst of a real call is lost.
  * **Short data is not voice**: FLCO `0x04` (and other non-`0x00/0x03`
    opcodes) now emits `RxEvent::Data`, not `VoiceHeader`, so telemetry/data
    links no longer look like voice calls in the log.

**Docs/build**

* README/PROJECT_STATE updated; `dist/difem.html` and `web/pkg` rebuilt with
  `scripts/build-web.sh` after all engine/UI changes.
* `dist/difem.html` is 1,099,186 bytes; `web/pkg/dv8_bg.wasm` is 735,444 bytes.
* `dockerbuild.sh` is untracked and predates this work; not part of it.

### 0.2 Test evidence

* `cargo test --workspace --release`: **135 passed, 0 failed** (wasm polarity
  test added).
* `node scripts/test-web.mjs`: **OK: 0 failure(s)**, including
  `manual RX polarity recovers inverted DMR voice — plain=0, inverted=141` and
  `RX polarity control reaches the engine — on=true, off=false`.
* CLI round-trip on a 6 s DMR voice WAV: normal **354** voice frames; inverted
  input without the flag **3**; inverted input with `--invert` **354**; normal
  input with `--invert` **3**.
* Continuity gate: synthetic 6 s DMR voice **354 → 351**; `dmraud1.wav`
  **144 → 0** voice frames.
* FLCO distinction: `01-261203_1326-glued.wav` went from **46 “headers”** to
  **0 headers** (now `Data` events); synthetic voice still reports 1 header.

### 0.3 Real-capture investigation (2026-12-03/04)

Bench setup: Yaesu FTM-150R + Digirig, 9600 data output. The user confirmed the
9600 pin is the **flat/unfiltered discriminator** output. There is no DMR radio
at this bench; captures are 48 kHz mono, mostly 16-bit, later 24-bit.

| File | What it is |
|---|---|
| `capture446.wav` | DMR control/data: 240 CSBK (type 3), 22 type 8, 15 type 2, 10 type 6; **0 voice** |
| `dmr1.wav` | 147 idle (type 9), 51 terminator (type 2), 3 type 1; **0 voice** |
| `captured1.wav` | 378 CSBK, 81 terminators, 34 type 8; 40 isolated voice syncs at 360 ms; audio is noise |
| `dmraud1.wav` | 1786 data bursts, 134 isolated voice syncs at 360 ms → 144 false voice frames (**3.4/s**): reproduces the “4 fps” symptom; gate removes them |
| `rec2.wav` / `rec3.wav` (434.200 repeater) | Valid CC1/TG **722** header at 32 s (`src 2148226 → 722`), then data/idle, no voice train; WFM and NFM halves both have no voice |
| `rec4.wav` (440.060 “pirate”) | CC12: 759 idle, 44 terminators, 16 headers, **0 voice**; a data/idle system |
| `01-261203_1326-glued.wav` | CC1 **short data** (FLCO 4), 46 headers (`76758→10`, `75658→20`), 0 voice |
| `01-261203_1347-glued.wav` | 24-bit **analog voice** via the analog node; **zero DMR sync** in both polarities; M17 false-decodes 50 frames |
| `01-261203_1517-glued.wav` | Broadband noise/interference; 3 DMR frames, no sync; M17 false-decodes 27 frames |

Conclusions:

* The DMR decoder itself is validated on synthetic MS **and** BS voice, and it
  cleanly decodes real CC1/CC12 headers and idle/data bursts.
* **No capture yet contains a real DMR voice burst train.** The decoder is
  correct to stay silent; earlier “headers” were often kerchunks or short data.
* The reported **4 fps** was false voice decoded from data/idle traffic; the
  continuity gate fixes that.
* The 434.200 header was **TG 722** (BrandMeister Argentina Nacional), not
  TG 7229 (Argentina Room); it may have been a kerchunk or a different TG.
* 440.060 looks like a **short-data/data link**; the 200 kHz-down “bar” may be
  its repeater output or an SDR image, but it carries data, not voice.
* The 24-bit analog capture is the **analog node’s RF side**, not the DMR
  repeater output. The app cannot decode analog FM or post-vocoder audio.

### 0.4 Current blocker and next actions

1. **Get a real DMR voice capture.** Record the DMR **repeater output** (not
   the analog node’s FM side, not a control/data channel) during an active QSO,
   flat discriminator, 48 kHz mono. A real call must show a 60 ms voice burst
   train (~50 frames/s), not only headers. Confirm with
   `dv8 demod --mode dmr --in FILE.wav --voice-out out.wav --verbose`.
2. **Confirm frequency/TG/slot.** 434.200 is reported as +5 MHz, TG 7229,
   CC1, TS1; decoded headers showed CC1/TG 722. Check whether 434.200 is the
   repeater output or input, and whether the repeater is carrying 722 or 7229.
3. **Useful next code work**:
   * show voice frames/s and a “data/idle only” state in the UI;
   * parse CSBK/short data and, if Tier III ever appears, show the granted
     traffic channel;
   * automatic polarity detection (manual override is in place).
4. **Bench bring-up**: TX deviation vs gain, PTT polarity/timing, RX levels,
   and real DMR hardware.
5. Commit both repositories and update this file after the next confirmed
   voice capture.

### 0.5 Build and test commands

```bash
./scripts/build-web.sh
cd dv8 && CARGO_HOME=$PWD/.cargo cargo test --workspace --release
node scripts/test-web.mjs
dv8/target/release/dv8 demod --mode dmr --in FILE.wav [--invert] \
  --voice-out voice.wav --verbose
```

`CARGO_HOME=$PWD/.cargo` is required in this sandbox because the default cargo
registry is read-only.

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
* **Engine suite:** 135 tests pass in `dv8` (`cargo test --workspace --release`).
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
| Manual RX polarity (normal/inverted, all five receivers, persisted; `--invert` in the CLI) | working |
| Web Serial port selection, DTR/RTS PTT, fail-safe line low | working (untested with a physical adapter) |
| Key-up delay / TX tail control | working |
| M17 microphone → Codec2 3200 → TX | working in loopback and self-test |
| M17 RX → Codec2 decode → monitor | working in loopback; speaker path untested without hardware |
| DMR TX: repeated Voice LC header, voice bursts, terminator | working (self-test and Rust tests) |
| DMR RX: header/terminator, 72-bit AMBE frames, decoded to the speaker; voice-continuity gate rejects isolated data-burst false positives | working |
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
| Engine unit/integration tests | Linux, Rust 1.97, no hardware | 135 pass |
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
| Manual RX polarity (synthetic inverted DMR + UI toggle) | Chrome headless | pass |
| DMR voice-continuity gate (data capture vs synthetic voice) | Native CLI | pass |
| DMR short-data FLCO 0x04 labelled as Data, not VoiceHeader | Native CLI | pass |
| AMBE round-trip (xombe wasm, DMR/YSF + D-STAR) | Node + Chrome, no hardware | pass |
| P25 IMBE round-trip + golden LDUs | Node/CLI/Chrome, no hardware | pass |
| Visual layout | Chrome 156 headless screenshot, 1500×1100 | reviewed |
| Real sound card / radio | — | **pending (needs bench)** |
| Real USB-serial PTT | — | **pending (needs adapter)** |
| FTM-150 9600 port | — | **pending (needs radio)** |
| Real DMR voice capture (60 ms burst train) | Bench | **pending (current blocker)** |

## 5. Known limitations

1. **AMBE lives in dv8.** The engine now carries xombe (MIT) in `dv8-ambe`;
   this page loads the module with `engine.ambe_wasm()`. AMBE/AMBE+2 are DVSI
   patents and xombe is an independent reverse-engineered implementation; see
   `dv8/THIRD_PARTY.md`. The mode layer remains codec-agnostic.
2. **DMR is not a full Tier II subscriber yet.** No CACH, no embedded LC, no
   A–F superframe; the TX sends the voice sync every burst and repeats the Voice
   LC header twice for acquisition. A commercial radio may still unmute with the
   right colour code/TG, but this is unverified on hardware. Voice is gated on
   burst continuity (real calls send every 60 ms), so a lone voice sync from a
   data/control channel is dropped instead of decoding to noise; a real call
   loses its first 60 ms burst. Short-data bursts (FLCO 0x04) are surfaced as
   `Data` events rather than voice headers, so telemetry/data links no longer
   look like voice calls.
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
10. **RX polarity is manual.** The sync detectors are polarity-sensitive. Use
    **RX polarity → Inverted** (or `--invert` in the CLI) when a radio or
    interface presents the discriminator upside down; automatic polarity
    detection is not implemented.
11. **AUTO detection is heuristic.** It runs five receivers concurrently, can
    lock late or on a false header, and PTT uses the last detected mode. A real
    radio bench is still required.
12. **The 1 kHz tone is a line-up aid, not a certified deviation measurement.**

## 6. Next steps

**Blocker:** no capture yet contains a real DMR voice burst train. Record the
DMR repeater output during an active QSO (flat discriminator, 48 kHz mono);
expect ~50 voice frames/s and 60 ms burst spacing, not just headers/idle.

1. **Bench bring-up** (highest priority):
   * FTM-150 10-pin DATA cable, 9600 mode, open squelch;
   * measure TX deviation vs the gain slider and document a default;
   * confirm RX discriminator level and adjust the input device;
   * verify PTT polarity, key-up delay, tail and that both lines drop on unplug.
2. **Real-signal captures**: record discriminator audio from an M17 radio, an
   active DMR voice call and a D-STAR radio; add them as fixtures and tune sync
   thresholds against them.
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

At handoff (2026-12-04) these changes are **uncommitted**:

* `dv8` submodule: `crates/dv8-cli/src/main.rs`,
  `crates/dv8-dmr/src/rx.rs`, `crates/dv8-wasm/src/lib.rs`.
* difem: `PROJECT_STATE.md`, `README.md`, `dist/difem.html`,
  `scripts/test-web.mjs`, `web/app.js`, `web/index.html`.
* `dockerbuild.sh` is untracked and predates this work.
* Commit `dv8` first, then the app repository (the submodule pointer moves).

`dist/difem.html` is the rebuilt artifact for the current source; run
`./scripts/build-web.sh` after any further engine/UI change.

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

# difem — project state

Snapshot: **2026-12-04**. App repository: <https://github.com/fluoroom/difem>.
Engine: [`dv8`](dv8) submodule (<https://github.com/fluoroom/dv8>).

## 0. Handoff snapshot — 2026-12-04 (first real DMR voice capture)

GLM's handoff (manual RX polarity + bench findings, commit `fe7438a`) is
committed and pushed on `main-glm` and `main`. This snapshot adds the first
real-capture DMR voice fix, an AUTO-detection fix, and the documentation that
was still marked uncommitted. The tree is clean; `.work/` is local analysis
scratch and is not tracked.

### 0.1 What changed

**DMR error tolerance — the real-capture bug**

* xombe's stock DMR error rule treated **3+3 corrected Golay errors** as a bad
  frame and muted after three in a row, and muted at a **9.6%** running error
  rate. The 434.200 repeater capture sits at ~6 corrected bits per 72-bit
  frame, so every frame was concealed and `dv8` produced digital silence even
  though the call is present.
* `dv8/crates/dv8-ambe/vendor/xombe/fec/stats.c`: only **uncorrectable** words
  are bad frames; high-error muting waits for a **20%** running error rate.
  This is a small local patch to the vendored codec, documented in
  `dv8/crates/dv8-ambe/VENDORED.md`.
* `dv8/crates/dv8-ambe/src/lib.rs`: regression test
  `correctable_errors_still_play` flips 3 C0 and 3 C1 air bits and requires the
  decoder to keep playing; the stock rule mutes that stream.
* `ambe.wasm` rebuilt from the patched sources with `build-wasm.sh`, then
  `dist/difem.html` rebuilt with `scripts/build-web.sh`.

**AUTO mode detection**

* `dv8-scan`: a DMR 48-bit sync is weighted `0.5` and an M17 16-bit sync
  `0.05` (other modes `0.2`); M17 voice is not scored until a CRC-valid LSF
  header has been seen. Real discriminator noise produces M17 syncs
  continuously, and the old weights locked the 434.200 DMR capture as **M17**.
* `ScanStatus` now exposes per-mode event and weighted totals, and
  `dv8 demod --mode auto --verbose` prints the scores for diagnosis.
* The scanner still keeps a lock while the current mode's score stays within
  4.0 of the leader. After the DMR carrier drops, noise can let M17 syncs
  accumulate; force the mode if the tail matters. Hangtime/squelch is the
  next improvement.

**Tests/build**

* `dv8` workspace: **136 passed, 0 failed** (was 135; the new AMBE regression
  test).
* `node scripts/test-web.mjs`: **0 failures** for both the synthetic DMR source
  and a real 20 s capture excerpt.
* `scripts/test-web.mjs` accepts `DIFEM_TEST_WAV=/path/capture.wav` to replay a
  real discriminator WAV through Chrome's fake microphone and the page's live
  `process_rx` path. A 20 s excerpt decoded as DMR with 111 frames and 93 voice
  events, and the monitor rendered non-silent audio.
* `dist/difem.html` is 1,098,914 bytes; `web/pkg/dv8_bg.wasm` 735,240 bytes;
  `ambe.wasm` 163,516 bytes.
* `dockerbuild.sh` is now tracked: it rebuilds the page and recreates the
  Compose container in one step.

### 0.2 Real-capture evidence

`/home/nic0/Desktop/Recording-6.wav`: 48 kHz stereo (both channels identical),
62.5 s, FTM-150R + Digirig 9600 flat discriminator recording of the 434.200
repeater, containing the female voice. `dmrrec7.wav` (17.8 s, mono 48 kHz) is
the same setup.

| Decoder | Before this snapshot | After this snapshot |
|---|---|---|
| `dv8 demod --mode dmr` on Recording-6 | 2298 voice frames, audio **RMS 1** (digital silence) | 2298 frames, audio **RMS 2039**, peak 0.998 |
| `dv8 demod --mode dmr` on dmrrec7 | 1095 frames, audio RMS 1 | 1095 frames, audio **RMS 3165** |
| `dv8 demod --mode auto` on Recording-6 | detected **M17** | detected **DMR**, 45.7 s of voice audio |

Cross-checks used while diagnosing (reference tools are under `refs/`, not part
of the deliverable):

* **DSD-FME + mbelib** decodes the same file to voice; its per-slot output puts
  the call on **TS2** and confirms the FEC-corrected frames are real. This is
  what proved the capture was valid and the silence was xombe's mute policy,
  not a dead signal or wrong polarity.
* A PocketSphinx sanity pass over the DSD/xombe output returns speech-like
  words rather than noise, but this is not a transcription and the audio is
  marginal.

The capture is **not clean**: DSD-FME reports 1-4 corrected errors per word and
`dv8` sits at ~6 corrected bits per 72-bit frame. The FEC handles it, but the
residual artifacts are expected. A cleaner capture and a bench deviation check
are still needed to judge audio quality.

No voice LC header decoded in this recording (0 headers); the call may have
started before the recording or the header was lost. The earlier CC/TG
observations (CC1/TG 722 on 434.200) stand.

### 0.3 Review of GLM's proposed next steps

| Idea | Verdict |
|---|---|
| Show voice frames/s and a "data/idle only" state in the UI | **Worth it.** It would have made this bug obvious immediately; the status JSON already has the counters. |
| Automatic RX polarity detection | **Nice-to-have, later.** Manual polarity plus `--invert` covers the real cases; the real capture is normal polarity. |
| Parse CSBK/short data and show Tier III grants | **Low priority for voice.** Useful for a data/control channel, not for this repeater. |
| Real captures as fixtures and sync-threshold tuning | **Worth it.** A small, agreed excerpt should become a regression fixture; do not commit the user's audio without permission. |
| AUTO score/hysteresis tuning and per-mode confidence | **Worth it, partly done.** Sync weights and M17 LSF gating are in; hangtime and a confidence display remain. |
| DMR completeness (CACH, embedded LC, superframe, alias) | **Later.** The receiver decodes voice without CACH; talker alias is cosmetic. |
| Bench bring-up, TX deviation/PTT timing | **Blocked on hardware.** Still the top item once the radio is on the bench. |
| UI polish, AMBE alternatives, CI | **Later.** CI for `test-web.mjs` is the most valuable of the three. |

### 0.4 Next actions

1. **Listen to the decoded capture** (and `dmrrec7`) and confirm the female
   voice is intelligible; tune the AMBE/comfort-noise path if it is not.
2. **Clean up the capture**: check the 9600-port level, any emphasis/filtering
   on the Digirig path, and the recording gain. ~6 corrected bits/frame is
   marginal; a clean capture separates codec artifacts from channel errors.
3. **AUTO hangtime/squelch**: do not let a noise-only tail flip a locked mode;
   show per-mode confidence in the UI.
4. **UI diagnostics**: voice frames/s, voice/data/idle state, corrected-error
   rate (the data is already in `RxStatus`/`ScanStatus`).
5. **Bench bring-up** (highest priority with hardware): TX deviation vs gain,
   PTT polarity/timing, RX level; verify the FTM-150 9600 port.
6. **Real captures for M17/D-STAR** and a small agreed DMR fixture.
7. Commit both repositories and push.

### 0.5 Build and test commands

```bash
./scripts/build-web.sh
cd dv8 && CARGO_HOME=$PWD/.cargo cargo test --workspace --release
node scripts/test-web.mjs
# replay a real capture through the live browser path
DIFEM_TEST_WAV=/path/capture.wav node scripts/test-web.mjs
dv8/target/release/dv8 demod --mode dmr --in FILE.wav [--invert] \
  --voice-out voice.wav --verbose
dv8/target/release/dv8 demod --mode auto --in FILE.wav --verbose
# rebuild the AMBE wasm from the vendored sources (Docker + emsdk)
cd dv8/crates/dv8-ambe && ./build-wasm.sh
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
* **Real discriminator capture (434.200 repeater):** the 62.5 s
  `Recording-6.wav` and 17.8 s `dmrrec7.wav` now decode to voice (audio RMS
  2039/3165 instead of digital silence). The same 20 s excerpt replayed through
  Chrome's fake microphone is detected as DMR with 111 frames and 93 voice
  events. The signal is marginal (~6 corrected bits per 72-bit frame); DSD-FME
  was used as the reference decoder. See §0.2.
* **Docker static server:** `docker compose up -d --build` builds an
  `nginx:1.29-alpine` image, publishes it on localhost, and serves the committed
  page with gzip and no-cache/security headers; `/healthz` reports healthy and
  headless Chrome loads the wasm and styles from the container with no console
  errors.
* **Engine suite:** 136 tests pass in `dv8` (`cargo test --workspace --release`).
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
| Audio capture (Web Audio + AudioWorklet, 48 kHz graph) | working (fake-device and real discriminator capture tested; real radio pending) |
| Audio playback (AudioWorklet queue, radio output and monitor output on separate AudioContexts via `setSinkId`) | working (fake-device tested) |
| Device selection: radio input (RX), radio output (TX), microphone, speaker/monitor; four independent devices; labels after permission, hot-plug refresh | working |
| Manual RX polarity (normal/inverted, all five receivers, persisted; `--invert` in the CLI) | working |
| Web Serial port selection, DTR/RTS PTT, fail-safe line low | working (untested with a physical adapter) |
| Key-up delay / TX tail control | working |
| M17 microphone → Codec2 3200 → TX | working in loopback and self-test |
| M17 RX → Codec2 decode → monitor | working in loopback; speaker path untested without hardware |
| DMR TX: repeated Voice LC header, voice bursts, terminator | working (self-test and Rust tests) |
| DMR RX: header/terminator, 72-bit AMBE frames, decoded to the speaker; voice-continuity gate rejects isolated data-burst false positives; tolerates high-but-correctable error rates | working; validated on a real 434.200 repeater capture |
| D-STAR TX: preamble, header, voice frames, EOT | working |
| D-STAR RX: header, 72-bit frames, decoded to the speaker, EOT | working |
| YSF/C4FM TX: 200 ms preamble, header, FICH, CSD callsigns, V/D Mode 1 voice, terminator | working |
| YSF/C4FM RX: sync, FICH, CSD, voice frames, decoded to the speaker, terminator | working |
| P25 TX: 200 ms preamble, NAC/NID, LDU1/LDU2, 18-byte IMBE voice, TDU | working |
| P25 RX: sync/NID, LDU cadence, LC source/dest, IMBE frames decoded to the speaker | working |
| AMBE codec: live microphone encode + received voice decode via xombe (DMR/YSF AMBE+2, D-STAR AMBE 2400) | working |
| P25 IMBE codec: live microphone encode + received voice decode via blip25 | working |
| AUTO RX: five receivers in parallel, sync-strength-weighted lock, M17 voice gated on a CRC-valid LSF, PTT follows detected mode | working; real DMR capture no longer locks as M17 |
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
| Engine unit/integration tests | Linux, Rust 1.97, no hardware | 136 pass |
| `dv8 selftest` (native) | Linux | all five modes pass |
| `dv8-scan` synthesized lock test | Linux, all five modes | pass |
| Offline HTML load + wasm init | Chrome 156 headless, `file://` | pass |
| Browser engine self-test (5 modes + AUTO, audio RMS) | Chrome 156 headless, `file://` | pass |
| Live capture → `process_rx` (fake mic DMR, sync + decoded voice + AUTO) | Chrome 156 headless | pass |
| Real DMR capture → live page path (`DIFEM_TEST_WAV`, 20 s excerpt) | Chrome 156 headless + real WAV | pass (DMR, 111 frames, 93 voice) |
| PTT key/unkey, two overs, quick tap, P25 silence | Chrome 156 headless | pass |
| Source page CSS/JS/wasm over HTTP | Chrome 156 headless + `serve-web.py` | pass |
| Docker Compose static server (gzip, health, browser load) | Docker 29 / nginx 1.29-alpine | pass |
| Device lists + four independent radio/operator devices | Chrome 156 headless | pass |
| Line-up tone keys PTT, TX and monitor worklets render into the audio graph, meter resets | Chrome 156 headless | pass |
| Manual RX polarity (synthetic inverted DMR + UI toggle) | Chrome headless | pass |
| DMR voice-continuity gate (data capture vs synthetic voice) | Native CLI | pass |
| DMR high-BER tolerance (3 C0 + 3 C1 corrected bits still play) | Native unit test | pass |
| DMR short-data FLCO 0x04 labelled as Data, not VoiceHeader | Native CLI | pass |
| AMBE round-trip (xombe wasm, DMR/YSF + D-STAR) | Node + Chrome, no hardware | pass |
| P25 IMBE round-trip + golden LDUs | Node/CLI/Chrome, no hardware | pass |
| Visual layout | Chrome 156 headless screenshot, 1500×1100 | reviewed |
| Real sound card / radio | — | **pending (needs bench)** |
| Real USB-serial PTT | — | **pending (needs adapter)** |
| FTM-150 9600 port | — | **pending (needs radio)** |
| Real DMR voice capture (60 ms burst train) | Native CLI + Chrome fake mic | **pass**, marginal (~6 corrected bits/frame) |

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
6. **No TX hardware validation.** The sandbox has no radio or serial adapter,
   so `getUserMedia` and the full capture → `process_rx` path are verified with
   Chrome's fake devices plus a real discriminator capture, but PTT, deviation
   and the FTM-150 DATA port are still untested. Expect to tune levels and,
   possibly, the input device's AGC/echo-cancellation settings on a real
   machine.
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
    detection is not implemented. The validated 434.200 capture is normal
    polarity, so this was not the cause of the earlier silence.
11. **AUTO detection is heuristic.** It runs five receivers concurrently and
    can lock late. DMR's 48-bit sync is weighted above M17's 16-bit sync, and
    M17 voice is ignored until a CRC-valid LSF header, so the real DMR capture
    no longer locks as M17. A noise-only tail can still let M17 syncs
    accumulate: the scanner keeps DMR while it is within 4.0 of the leader, but
    there is no hangtime yet. Force the mode if the tail matters. PTT uses the
    last detected mode.
12. **The 1 kHz tone is a line-up aid, not a certified deviation measurement.**
13. **The DMR error rule is a local xombe patch.** Only uncorrectable words are
    bad frames and muting waits for a 20% running error rate. This is what lets
    marginal captures play; it is documented in `dv8-ambe/VENDORED.md` and
    covered by `correctable_errors_still_play`. Re-apply it when updating
    xombe.

## 6. Next steps

The first real DMR voice capture is in hand (434.200 repeater) and decodes;
the signal is marginal, and TX hardware is still untested.

1. **Confirm the capture by ear / clean it up** (highest priority):
   * listen to the decoded `Recording-6` and `dmrrec7` audio and confirm the
     female voice is intelligible;
   * check the 9600-port level, Digirig emphasis/jumpering and recording gain;
   * re-record a clean call and compare the corrected-error rate.
2. **Bench bring-up** (highest priority with hardware):
   * FTM-150 10-pin DATA cable, 9600 mode, open squelch;
   * measure TX deviation vs the gain slider and document a default;
   * confirm RX discriminator level and adjust the input device;
   * verify PTT polarity, key-up delay, tail and that both lines drop on unplug.
3. **Real-signal captures**: add the DMR capture (with permission) and record
   M17/D-STAR; tune sync thresholds against them.
4. **DMR completeness**: CACH, embedded LC, superframe, CSBK/UDT, talker alias.
5. **D-STAR completeness**: slow-data text/GPS/header copy, late entry.
6. **YSF completeness**: FICH/CSD text and GPS, DG-ID receive filtering,
   low-deviation operation, V/D Mode 2 and voice-FR/data-FR.
7. **P25 completeness**: HDU, TSDU/PDU/CSBK, LC Reed-Solomon correction,
   trunking, encryption signalling and Phase 2.
8. **AUTO robustness**: add hangtime/squelch so a noise-only tail cannot flip
   the mode, and show the per-mode `ScanStatus` scores in the UI.
9. **UI polish**: waterfall/constellation, per-mode presets, saved device
   presets, better mobile layout, keyboard shortcut help.
10. **AMBE options**: xombe covers live voice in the page and CLI; a DVSI codec
   or dongle can replace it behind the same `dv8-ambe` API.
11. **CI**: run `node scripts/test-web.mjs` (headless Chrome self-test + fake-mic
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

At this snapshot (2026-12-04) both repositories are **committed and pushed**:
the app on `main-glm` and `main`, the engine submodule on its `main`/`main-glm`.
The working tree is clean; `.work/` is local analysis scratch and is ignored.

The AMBE error-rule patch lives in `dv8` (`crates/dv8-ambe/vendor/xombe`),
`ambe.wasm` is rebuilt from it, and `dist/difem.html` is the rebuilt artifact
for the current source. Run `./scripts/build-web.sh` after any further
engine/UI change; rebuild `ambe.wasm` first if the vendored codec changes.

`dockerbuild.sh` is tracked and rebuilds the page plus the Compose container.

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

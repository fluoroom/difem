# difem

**difem is a browser-based digital voice transceiver for analog radios.**
It turns the audio from a radio's 9600 baud / discriminator port into M17, DMR
and D-STAR, and synthesises the audio that goes back into the radio's modulator.
No SDR, no hotspot, no network: the radio is the RF front end and the engine is
the modem.

The DSP engine lives in the [`dv8`](dv8) submodule and is reusable on its own
(Rust, wasm, CLI, future frontends). This repository is the page and the build,
plus a native CLI in the engine.

```
mic/line ──► Web Audio ──► dv8 wasm ──► 4FSK/GMSK audio ──► radio 9600 data in
                                     ◄── discriminator audio ◄── radio 9600 data out
serial DTR/RTS ─────────────────────► PTT (optocoupler/NPN)
```

## Quick start

1. **Build the page** (requires Rust, the `wasm32-unknown-unknown` target,
   `wasm-bindgen` 0.2.130 and Python 3):

   ```bash
   ./scripts/build-web.sh
   ```

   This produces a single self-contained file: **`dist/difem.html`** (~1.08 MB,
   engine wasm (AMBE module and P25 IMBE included) base64-inlined, no network
   access at runtime).

2. **Open it** in Chrome or Edge:

   ```bash
   chrome dist/difem.html
   ```

   `file://` works (Web Serial and WebAssembly are available), but the browser's
   serial permission may not persist between reloads. For a more predictable
   setup serve the folder over localhost:

   ```bash
   python3 -m http.server 8000
   # open http://localhost:8000/dist/difem.html
   ```

   or use the Docker stack described below:

   ```bash
   docker compose up -d --build
   # open http://localhost:8090/
   ```

3. **Click Enable audio** and grant microphone permission. Device names appear
   only after permission. Then choose the four devices: radio input (RX), radio
   output (TX), microphone and speaker/monitor (see
   [Selecting devices](#selecting-devices)).

4. **Connect serial** if you have a DTR/RTS PTT interface, choose the line, and
   use **Test PTT** to verify.

5. Choose a mode, configure callsigns / colour code / IDs, set the TX level, then
   hold the **PTT** button or the space bar.

6. Press **Run engine self-test** to verify the wasm build on the spot. The page
   runs the same loopback for M17, DMR, D-STAR, YSF and P25, plus AUTO
   detection.

## Selecting devices

The page has four independent device roles, split into the radio path and the
operator path:

| Group | Control | What to choose |
|---|---|---|
| Radio | **Radio input (RX)** | The sound-card **input** wired to the radio's 9600 baud discriminator/data output. |
| Radio | **RX polarity** | Manual test aid. Leave **Normal** unless a known-good signal syncs but decodes nothing; then try **Inverted**. Some radios and interfaces present the discriminator upside down. |
| Radio | **Radio output (TX)** | The sound-card **output** wired to the radio's modulator/data input. Not a listening speaker. |
| Operator | **Microphone** | The microphone used to encode your voice for transmission. This is separate from the radio input, so the radio's discriminator audio is never treated as your voice. |
| Operator | **Speaker / monitor** | Speakers or headphones where decoded receive voice is played. Defaults to the system output and is separate from the radio output. |

All four can be different physical devices. A typical setup is a 9600 baud USB
interface for radio RX/TX plus the PC's normal microphone and speakers; another
is a USB ADC for the discriminator, a DAC for the modulator, a headset mic and a
monitor speaker. Selecting one never changes another.

Click **Enable audio** first and accept the browser's microphone prompt: the
device labels are hidden until permission is granted, and the lists initially
show only their defaults. **Refresh** re-enumerates after hot-plugging; Chrome
also refreshes automatically on `devicechange`.

Independent output routing uses `AudioContext.setSinkId` (Chrome/Edge); browsers
without it fall back to the system default and the output selects are disabled.
Only the selected device IDs are constrained; the browser keeps its native
sample rate and channel count, and the page resamples the graph to 48 kHz and
downmixes to mono.

Audio capture needs a secure context. `http://localhost`, `http://127.0.0.1`
and `file://` qualify; plain `http://<LAN-IP>` does not expose media devices
(and Web Serial is also unavailable there). Use the local Docker port or an
HTTPS reverse proxy for remote access.

## Radio wiring

The engine expects the **flat, unfiltered discriminator output** and the
**direct modulator input** of a radio's 9600 baud data port — the same signals a
TNC or a hotspot uses. Do not use the 1200 baud de-emphasised pin.

**Yaesu FTM-150** (10-pin mini-DIN DATA jack — *not* the common 6-pin):

| Pin | Signal | Use |
|---|---|---|
| 1 | PKD | TX audio into the modulator (from the PC output) |
| 2 | GND | ground |
| 3 | PKS / PTT | ground to transmit |
| 4 | RX 9600 | flat discriminator output (to the PC input) |
| 5 | RX 1200 | de-emphasised, **do not use** |
| 6 | PK SQL | squelch status (optional) |
| 7–10 | TXD/RXD/CTS/RTS | programming/clone, not audio |

Set **menu 46 DATA SPEED = 9600**, select the correct DATA BAND, and open the
squelch. The matching adapter is Yaesu CT-164/CT-167 or a 6-pin-to-10-pin cable
such as the Masters DIN6-164. Levels are not published by Yaesu; generic 9600
ports expect roughly 0.5–2 V p-p into ~10 kΩ on TX and deliver 0.15–1 V p-p on
RX. Always calibrate.

Other radios differ: Kenwood, Icom and Yaesu use different mini-DIN pinouts and
some only offer 1200 baud. Verify your manual before connecting anything.

**PTT** is a separate USB-serial adapter (or the radio's CAT/CI-V port) keyed by
DTR or RTS. Use an optocoupler or NPN transistor; never connect RS-232 voltage
levels to the radio. The page forces both lines inactive when the port opens and
after every transmission.

## Calibration

1. Set **TX level** to 0.5. Press **1 kHz line-up tone**: the button keys PTT
   for 2 s and sends the tone through the same radio output path as the digital
   signal. Measure the deviation with the radio's service menu or a second
   receiver. Aim for about 2.4 kHz (the DMR/M17 symbol deviation is
   1.944/2.4 kHz; the tone is a rough line-up, not a substitute for a deviation
   meter).
2. Adjust the TX level until the deviation is right and the radio does not clip.
   A too-high level splatters; a too-low level loses range.
3. Watch the **input level** meter while receiving a known signal. Around
   −20 to −6 dBFS is comfortable; the slicer is amplitude-agnostic but clipping
   is not.
4. If the receiver shows "inverted", the radio's discriminator or your sound
   card inverts polarity; the engine resolves it from the sync/FEC, so no action
   is needed.

## Modes: what actually works

| Mode | Voice TX | Voice RX | Framing / metadata |
|---|---|---|---|
| **M17** | live microphone via Codec2 3200 | decoded to the speaker | LSF, callsigns, text META, stream, EOT |
| **DMR** | live microphone via xombe AMBE+2, silence or imported frames | decoded to the speaker via xombe; tolerates high-but-correctable error rates (real 434.200 capture) | colour code, slot, TG/ID, Voice LC header, terminator |
| **D-STAR** | live microphone via xombe AMBE 2400, silence or imported frames | decoded to the speaker via xombe | callsigns, repeater fields, header, slow data, EOT |
| **YSF / C4FM** | live microphone via xombe AMBE+2, silence or imported frames | decoded to the speaker via xombe | callsigns, DG-ID, FICH, CSD, V/D Mode 1 voice |
| **P25** | live microphone via blip25 IMBE, silence | decoded to the speaker via blip25 | Phase 1 C4FM, NAC, LDU1/2, RS/Hamming link control, source/destination IDs, TDU |
| **AUTO** | uses the detected mode | all five receivers run in parallel; 48-bit DMR sync outweighs M17's 16-bit sync, M17 voice needs a CRC-valid LSF | mode label + detection state; PTT follows the detected mode |

**AUTO RX** feeds the same discriminator audio to all five receivers and locks
onto the mode with the strongest recent evidence. Sync length matters: DMR's
48-bit sync is weighted above M17's 16-bit sync, and M17 voice is ignored until
a CRC-valid LSF header, because discriminator noise produces M17 syncs
continuously. PTT then uses that mode; configure each mode once in its own tab.
This is heuristic detection, not a parallel multi-mode decoder; force a mode if
a noise-only tail confuses it.

**All voice codecs live in dv8.** DMR, D-STAR and YSF use
[`xombe`](https://github.com/x0rro/xombe) (MIT) in `dv8-ambe`; P25 Phase 1 uses
[`blip25-vocoder`](https://github.com/openBLIP25/blip25-vocoder) (MIT) for IMBE
7200. The page gets the AMBE module bytes from `engine.ambe_wasm()` and
instantiates the exported `P25Vocoder`; there is no codec asset in this
repository. You can also send canonical silence frames or import 9-byte
(72-bit) AMBE frames (binary `.air`/`.dstar` records or 18-hex-digit lines).

Import expects 9-byte (72-bit) codewords. The 8-byte `.amb`/`.dmb` format stores
the 49-bit parameters and would need an FEC conversion to become a 72-bit
codeword; that path is not implemented because the live encoder covers the same
use case.

## Offline use

`dist/difem.html` is fully self-contained: the engine wasm (including the AMBE
module bytes and the blip25 IMBE codec), the audio worklet (from a `data:` URL),
CSS and JS are all inline, and there are no module imports or network requests. Copy it to a USB stick and open it on a
machine with Chrome/Edge and a sound card.

Platform constraints (measured on Chrome 156):

* Chrome/Edge desktop only for Web Serial; Firefox/Safari lack it.
* `file://` is a secure context for Web Serial, but permissions may reset on
  reload; localhost is safer.
* No ES modules, `fetch()` of local files, `SharedArrayBuffer` or blob worklets
  from `file://` — the build avoids all of them.
* The page downmixes whatever the input device gives (often 44.1 kHz stereo) and
  runs the audio graph at 48 kHz, which Chrome resamples to the hardware.

## Docker / static server

The built page is also served by nginx from a small Compose stack. Build the
page first (the image copies `dist/difem.html`), then:

```bash
docker compose up -d --build
# open http://127.0.0.1:8090/
```

The container runs `nginx:1.29-alpine`, is named **`difem-web`** (fixed name in
`compose.yaml`, no generated `-1` suffix), publishes to localhost only, uses a
read-only root filesystem, gzips the page, sends no-cache/security headers and
health-checks `/healthz`. Port and bind address are configurable:

```bash
DIFEM_PORT=9000 docker compose up -d
DIFEM_BIND=0.0.0.0 docker compose up -d   # deliberately expose it to the LAN
docker compose down
```

Use `localhost`, not a LAN IP, for Web Serial and audio devices: browsers only
treat `localhost` and HTTPS origins as secure contexts. Rebuild the image after `dist/difem.html`
changes; `docker compose up -d` rebuilds because the service uses
`pull_policy: build`, and `docker compose ps` shows the health state.

## Architecture

```
web/                  page sources (index.html, app.js, style.css)
web/pkg/              generated wasm-bindgen output (gitignored)
scripts/build-web.sh  build + inline
scripts/inline_web.py single-file assembler
scripts/serve-web.py  source-page dev server (style.css + pkg/dv8.js + wasm)
scripts/test-web.mjs  browser regression test (selftest + fake-mic live path)
dist/difem.html       committed offline build
Dockerfile            nginx image that serves the built page
compose.yaml          localhost static server (read-only, health-checked)
deploy/nginx.conf     gzip, cache and security headers
dv8/                  engine submodule (all codecs, see dv8/README.md)
THIRD_PARTY.md        license pointers
```

The page speaks to `dv8-wasm`:

* `process_rx(Float32Array)` — 48 kHz discriminator audio;
* `pull_tx(Float32Array)` — 48 kHz modulator audio;
* `set_mode('auto')` — scan all five receivers; `status().detected` names the lock;
* `key`, `push_codec2`, `push_ambe`, `push_imbe`, `end_over`;
* `ambe_wasm()` — bytes of the standalone xombe module (8 kHz PCM ⇄ 9-byte
  AMBE frames);
* `P25Vocoder` — 160 samples ⇄ 18-byte IMBE frames;
* `poll()` / `status()` — JSON events, meters, `auto`/`detected` state.

Audio uses four devices and two independent capture streams: the radio input
feeds `process_rx`, while the operator microphone is downsampled and encoded for
transmission. Playback has a radio-output player and a separate monitor-output
player. PTT is Web Serial `setSignals({requestToSend})` or
`{dataTerminalReady}`. The page's key-up delay lets the radio settle before the
preamble, and the TX tail flushes the terminator/EOT before the PTT line drops.

## Development

```bash
# engine tests and native round-trip
cd dv8 && cargo test --workspace && cargo run -p dv8-cli -- selftest

# scan a captured WAV and decode the detected mode
cargo run -p dv8-cli -- demod --mode auto --in capture.wav --voice-out voice.wav
# add --invert if the capture has inverted discriminator polarity
cargo run -p dv8-cli -- demod --mode dmr --in capture.wav --voice-out voice.wav --invert

# page build (single offline file in dist/)
./scripts/build-web.sh

# source page with live edits: style.css, app.js and pkg/dv8.js are loaded
# directly, so a reload picks up changes. Run one build first to create web/pkg.
python3 scripts/serve-web.py
# open http://127.0.0.1:8000/

# full browser test (Node 22+, Chrome/Edge): offline page + engine self-test,
# fake-microphone live RX/PTT path, and the source page over HTTP
node scripts/test-web.mjs
```

The self-test runs the wasm engine against itself for all five modes, checks
headers, voice frames and decoded audio RMS, then feeds a synthesized DMR signal
to the AUTO scanner and verifies it detects DMR. `scripts/test-web.mjs` goes one
step further: Chrome's fake microphone plays a synthesized 48 kHz DMR
discriminator signal through the page's real capture → `process_rx` path, so a
missing live path cannot pass unnoticed. It also checks two consecutive overs,
a quick tap, P25 silence, Space on a focused button and the source page assets.

Source-page notes: `web/index.html` links `style.css`, `pkg/dv8.js` and
`app.js`; `scripts/build-web.sh` inlines those same assets into
`dist/difem.html`. Opening the source page from `file://` shows the UI but
cannot fetch the wasm — use `serve-web.py` or open the built file.

## Legal

* difem and dv8: MIT OR Apache-2.0.
* Codec2: LGPL-2.1; the pure-Rust Codec2 crate is compiled into the wasm/CLI
  frontends.
* xombe: MIT, vendored and compiled inside dv8 (`dv8-ambe`). AMBE/AMBE+2 are
  patented by DVSI; xombe is an independent reverse-engineered implementation.
  See `dv8/THIRD_PARTY.md` and `dv8/crates/dv8-ambe/vendor/xombe/LICENSE`.
* blip25-vocoder: MIT, compiled into dv8 for P25 IMBE; see its patent notice
  through `dv8/THIRD_PARTY.md`.
* Transmitting on amateur or licensed bands requires the appropriate licence and
  mode authorisation. You are responsible for the RF you emit.

## Troubleshooting

| Symptom | Check |
|---|---|
| No devices in the lists | Click **Enable audio** and grant microphone permission; labels need permission. On a LAN IP over HTTP, media devices are blocked — use localhost or HTTPS |
| Page is unstyled / buttons do nothing | You opened the source `web/index.html` from `file://` without a build. Open `dist/difem.html`, or run `./scripts/build-web.sh` once and `python3 scripts/serve-web.py` |
| Wasm does not load | Open `dist/difem.html`, not the source `web/index.html`; the source page needs HTTP and `web/pkg`. Check the browser console |
| No RX sync | Enable audio, select the **Radio input (RX)**, check the input level meter moves; the engine needs the flat 9600 discriminator signal |
| No RX voice on a DMR control/rest channel | Expected: DMR RX requires voice-burst continuity (60 ms spacing), so isolated voice syncs from a data channel are rejected. Tune to an active voice call; the first 60 ms burst of a call is dropped |
| Web Serial missing | Use Chrome/Edge desktop, not Firefox/Safari; localhost if `file://` misbehaves |
| Radio keys but the other receiver hears silence | Run the **1 kHz line-up tone** (it keys PTT for 2 s) and check the TX meter moves; make sure **Radio output (TX)** is the sound card wired to the radio's data input, not the speakers or **Default**, and unmute/raise that card in the OS mixer |
| Radio keys but no decode | TX level, DATA SPEED=9600, squelch open, flat (9600) pin not the 1200 pin |
| Decodes but audio is silent | Check the voice source in the Voice panel and that the page reports xombe/IMBE codecs loaded; choose a **Speaker / monitor** output (the radio output is not a monitor) |
| DMR syncs but the audio is very quiet/clipped | A marginal signal can sit near the FEC limit; check the 9600-port level and recording gain. The xombe error rule now plays correctable frames instead of muting them, but it cannot repair a signal that is too poor |
| No voice transmitted | Select a **Microphone**; the radio input is receive-only and is not used as the operator mic |
| Inverted/no sync | Select **RX polarity → Inverted** and retry; the DMR/YSF/P25 sync detectors are polarity-sensitive and some radios or interfaces invert the discriminator. The setting applies to every mode and resets the receivers. |
| PTT never releases | The page forces both lines low on open and after every over; unplug the adapter if a driver latches |

## Credits

Protocol facts and field layouts come from the M17 specification and libm17, ETSI
TS 102 361, and the MMDVM / DStarRepeater / dsd-fme / OP25 ecosystem. The
implementation is independent; see `dv8/PROJECT_STATE.md` for the verification
record.

/* difem frontend — dv8 engine + Web Audio + Web Serial.
 * Single-file offline build: no ES modules, no fetch, no SharedArrayBuffer.
 */
(() => {
  'use strict';

  const SR = 48000;
  const TX_CHUNK = 960;            // 20 ms at 48 kHz
  const SILENCE_DMR = [0xB9, 0xE8, 0x81, 0x52, 0x61, 0x73, 0x00, 0x2A, 0x6B];
  const SILENCE_DSTAR = [0x9E, 0x8D, 0x32, 0x88, 0x26, 0x1A, 0x3F, 0x61, 0xE8];
  // Valid 18-byte on-air IMBE silence (FEC included), matching
  // dv8-p25::consts::SILENCE_IMBE. The engine also substitutes this when its
  // queue starves; the page uses it to prime the P25 transmitter.
  const SILENCE_IMBE = [
    0x14, 0x33, 0xF9, 0xC8, 0x02, 0xCC, 0x7C, 0x3B, 0x51,
    0x4B, 0x00, 0xB6, 0xAA, 0xE9, 0xBF, 0xA2, 0x89, 0xED,
  ];
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  const state = {
    mode: 'm17',
    auto: false,
    txMode: 'm17',
    engine: null,
    codec: null,
    wasm: null,
    serial: null,
    serialOpen: false,
    pttLine: 'rts',
    keyed: false,
    pttPending: false,
    releasing: false,
    toneBusy: false,
    tonePhase: 0,
    txToken: 0,
    txActive: false,
    overMode: null,
    txDelay: 250,
    txTail: 400,
    gain: 0.5,
    micGain: 1,
    radioAudio: null,
    micAudio: null,
    ctx: null,
    monCtx: null,
    player: null,
    txAnalyser: null,
    txStats: null,
    monitor: null,
    monitorAnalyser: null,
    monitorStats: null,
    down: null,
    pcm8: [],
    ambe: null,
    p25: null,
    p25Source: 'silence',
    ambeFrames: [],
    ambeIndex: 0,
    ambeSource: 'silence',
    pumpTimer: null,
    feederTimer: null,
    pollTimer: null,
    frames: [],
    logLines: [],
    lastSyncLog: 0,
    lastRxError: 0,
    radioBlocks: 0,
    micBlocks: 0,
    micFrames: 0,
    voiceCount: 0,
    monPending: [],
    monLast: 0,
    monStarted: false,
    settings: null,
  };

  const DEFAULTS = {
    mode: 'm17',
    radioInput: '',
    radioOutput: '',
    micInput: '',
    monitorOutput: '',
    pttLine: 'rts',
    txDelay: 250,
    txTail: 400,
    gain: 0.5,
    micGain: 1,
    rxPolarity: 'normal',
    m17: { src: 'N0CALL', dst: '@ALL', type: 5, text: '' },
    dmr: { cc: 1, slot: 1, src: 1234567, dst: 9, private: false },
    dstar: { mycall: 'N0CALL', urcall: 'CQCQCQ', rpt1: 'DIRECT', rpt2: 'DIRECT', suffix: '' },
    ysf: { src: 'N0CALL', dst: 'ALL', dgid: 0 },
    p25: { nac: 0x293, src: 1, dst: 1, group: true },
  };

  // ---------------------------------------------------------------- logging
  function log(text, cls = '') {
    const line = document.createElement('div');
    const t = new Date();
    const stamp = t.toISOString().slice(11, 23);
    line.innerHTML = `<span class="t">${stamp}</span> <span class="${cls}"></span>`;
    line.lastChild.textContent = text;
    const box = $('#log');
    box.appendChild(line);
    while (box.childElementCount > 400) box.removeChild(box.firstChild);
    box.scrollTop = box.scrollHeight;
    state.logLines.push(`${stamp} ${text}`);
    if (state.logLines.length > 2000) state.logLines.shift();
    $('#log-download').href = URL.createObjectURL(new Blob([state.logLines.join('\n')], { type: 'text/plain' }));
  }

  // ---------------------------------------------------------------- storage
  function loadSettings() {
    try {
      const raw = localStorage.getItem('difem.settings.v1');
      state.settings = mergeSettings(migrateSettings(raw ? JSON.parse(raw) : null));
    } catch (_) {
      state.settings = structuredCloneSafe(DEFAULTS);
    }
    const s = state.settings;
    state.mode = ['m17', 'dmr', 'dstar', 'ysf', 'p25', 'auto'].includes(s.mode) ? s.mode : 'm17';
    state.pttLine = ['rts', 'dtr', 'manual'].includes(s.pttLine) ? s.pttLine : 'rts';
    state.txDelay = s.txDelay ?? 250;
    state.txTail = s.txTail ?? 400;
    state.gain = s.gain ?? 0.5;
    state.micGain = s.micGain ?? 1;
    if (s.rxPolarity !== 'inverted') s.rxPolarity = 'normal';
  }

  // v1 stored one input/output pair plus a monitor. The page now has separate
  // radio and operator-audio paths; migrate the old keys on first load.
  function migrateSettings(saved) {
    if (!saved || typeof saved !== 'object') return saved;
    if (saved.radioInput === undefined && typeof saved.input === 'string') saved.radioInput = saved.input;
    if (saved.radioOutput === undefined && typeof saved.output === 'string') saved.radioOutput = saved.output;
    if (saved.monitorOutput === undefined && typeof saved.monitor === 'string') saved.monitorOutput = saved.monitor;
    delete saved.input;
    delete saved.output;
    delete saved.monitor;
    return saved;
  }

  // Deep-merge saved settings over the defaults so a partial/older record
  // cannot leave e.g. `settings.m17` undefined and break the config panel.
  function mergeSettings(saved) {
    const out = structuredCloneSafe(DEFAULTS);
    if (!saved || typeof saved !== 'object') return out;
    for (const key of Object.keys(out)) {
      if (!(key in saved)) continue;
      const dv = out[key];
      const sv = saved[key];
      if (dv && typeof dv === 'object' && !Array.isArray(dv)
          && sv && typeof sv === 'object' && !Array.isArray(sv)) {
        out[key] = Object.assign({}, dv, sv);
      } else {
        out[key] = sv;
      }
    }
    return out;
  }

  function structuredCloneSafe(o) {
    return JSON.parse(JSON.stringify(o));
  }

  function saveSettings() {
    const s = state.settings;
    s.mode = state.mode;
    s.pttLine = state.pttLine;
    s.txDelay = state.txDelay;
    s.txTail = state.txTail;
    s.gain = state.gain;
    s.micGain = state.micGain;
    s.rxPolarity = state.settings.rxPolarity === 'inverted' ? 'inverted' : 'normal';
    s.radioInput = $('#radio-input').value || s.radioInput;
    s.radioOutput = $('#radio-output').value || s.radioOutput;
    s.micInput = $('#mic-input').value || s.micInput;
    s.monitorOutput = $('#monitor-output').value || s.monitorOutput;
    try { localStorage.setItem('difem.settings.v1', JSON.stringify(s)); } catch (_) {}
  }

  // ---------------------------------------------------------------- worklet
  const WORKLET_SRC = `
class CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(480);
    this.n = 0;
  }
  process(inputs) {
    const input = inputs && inputs[0];
    if (!input || input.length === 0 || !input[0]) return true;
    const a = input[0];
    const b = input.length > 1 ? input[1] : null;
    for (let i = 0; i < a.length; i++) {
      let s = a[i];
      if (b) s = 0.5 * (s + b[i]);
      this.buf[this.n++] = s;
      if (this.n === this.buf.length) {
        this.port.postMessage(this.buf, [this.buf.buffer]);
        this.buf = new Float32Array(480);
        this.n = 0;
      }
    }
    return true;
  }
}
registerProcessor('dv8-capture', CaptureProcessor);

class PlayerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.q = [];
    this.cur = null;
    this.pos = 0;
    this.calls = 0;
    this.filled = 0;
    this.lastOut = -1;
    this.port.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'pcm') this.q.push(m.pcm);
      else if (m.type === 'clear') { this.q = []; this.cur = null; this.pos = 0; }
      else if (m.type === 'stats') {
        this.port.postMessage({ type: 'stats', calls: this.calls, filled: this.filled,
          queued: this.q.length, lastOut: this.lastOut });
      }
    };
  }
  process(inputs, outputs) {
    // process(inputs, outputs): the player is a source, so the first argument
    // (inputs) is empty; the audio must be written to the second argument.
    this.calls++;
    const out = outputs && outputs[0] && outputs[0][0];
    this.lastOut = out ? out.length : -1;
    if (!out) return true;
    let i = 0;
    while (i < out.length) {
      if (!this.cur) {
        if (this.q.length === 0) { out.fill(0, i); break; }
        this.cur = this.q.shift();
        this.pos = 0;
      }
      const n = Math.min(out.length - i, this.cur.length - this.pos);
      out.set(this.cur.subarray(this.pos, this.pos + n), i);
      this.pos += n;
      i += n;
      if (this.pos >= this.cur.length) this.cur = null;
    }
    this.filled += out.length;
    return true;
  }
}
registerProcessor('dv8-player', PlayerProcessor);
`;

  function workletUrl() {
    return 'data:text/javascript;charset=utf-8,' + encodeURIComponent(WORKLET_SRC);
  }

  // ---------------------------------------------------------------- audio
  async function openInputStream(deviceId, settingKey, selectId, what) {
    // Only the device is constrained. Sample rate/channel count are left to
    // the browser so any microphone or line input can be selected; the
    // AudioContext resamples to 48 kHz and the worklet downmixes to mono.
    const base = {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    };
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: Object.assign({}, base, deviceId ? { deviceId: { exact: deviceId } } : {}),
      });
    } catch (e) {
      if (!deviceId) throw e;
      log(what + ' unavailable (' + (e.name || e.message) + '); using default', 'warn');
      state.settings[settingKey] = '';
      const sel = $(selectId);
      if (sel) sel.value = '';
      saveSettings();
      return await navigator.mediaDevices.getUserMedia({ audio: base });
    }
  }

  function makeCapture(ctx, stream, handler) {
    const src = ctx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(ctx, 'dv8-capture', {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
    });
    const silent = ctx.createGain();
    silent.gain.value = 0;
    src.connect(node);
    node.connect(silent);
    silent.connect(ctx.destination);
    node.port.onmessage = (e) => handler(e.data);
    return { stream, src, node, silent };
  }

  function stopCapture(cap, keepStream) {
    if (!cap) return;
    try { cap.src.disconnect(); } catch (_) {}
    try { cap.node.disconnect(); } catch (_) {}
    try { cap.silent.disconnect(); } catch (_) {}
    // A path may share its MediaStream with the other path when both select
    // the same device and the browser refuses a second stream.
    if (cap.stream !== keepStream) {
      for (const t of cap.stream.getTracks()) t.stop();
    }
  }

  // Route a context to the saved device. A stale/unplugged device must not
  // leave the UI claiming it is in use: fall back to the system default and
  // clear the saved id so the status line and the next over are honest.
  async function applySink(ctx, kind) {
    if (!ctx || !ctx.setSinkId) return;
    const key = kind === 'radio' ? 'radioOutput' : 'monitorOutput';
    const el = $(kind === 'radio' ? '#radio-output' : '#monitor-output');
    const id = state.settings[key] || (el ? el.value : '') || '';
    if (!id) return;
    try {
      await ctx.setSinkId(id);
    } catch (e) {
      log(kind + ' output selection failed (' + e.message + '); using the system default', 'bad');
      state.settings[key] = '';
      if (el) el.value = '';
      saveSettings();
      try { await ctx.setSinkId(''); } catch (_) {}
    }
  }

  async function ensureAudio() {
    if (state.ctx) {
      if (state.ctx.state === 'suspended') await state.ctx.resume();
      if (state.monCtx && state.monCtx.state === 'suspended') await state.monCtx.resume();
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('audio devices need a secure context: open http://localhost:8090 or an HTTPS origin, not a LAN HTTP address');
    }
    const ctx = new AudioContext({ sampleRate: SR, latencyHint: 'interactive' });
    await ctx.resume();
    await ctx.audioWorklet.addModule(workletUrl());

    const radioId = state.settings.radioInput || $('#radio-input').value || '';
    const micId = state.settings.micInput || $('#mic-input').value || '';

    let radioStream;
    try {
      radioStream = await openInputStream(radioId, 'radioInput', '#radio-input', 'radio input');
    } catch (e) {
      await ctx.close();
      throw new Error('radio input: ' + e.message);
    }

    let micStream = null;
    try {
      micStream = await openInputStream(micId, 'micInput', '#mic-input', 'microphone');
    } catch (e) {
      log('microphone unavailable (' + e.message + '); voice TX disabled', 'bad');
    }
    // Both paths on the same device (or both on the system default): if the
    // browser refused a second stream, reuse the first so voice still works.
    if (!micStream && micId === radioId) {
      micStream = radioStream;
      log('microphone shares the radio input device (second stream refused)', 'warn');
    }

    state.ctx = ctx;
    state.radioAudio = makeCapture(ctx, radioStream, onRadioCapture);
    state.micAudio = micStream ? makeCapture(ctx, micStream, onMicCapture) : null;
    state.down = micStream ? new Downsampler() : null;
    state.pcm8 = [];

    const player = new AudioWorkletNode(ctx, 'dv8-player', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1] });
    // Measure what the worklet actually renders, not just what the main thread
    // posts: an AnalyserNode between the player and the destination separates
    // "the graph is silent" from "the selected device is silent".
    const txAnalyser = ctx.createAnalyser();
    txAnalyser.fftSize = 1024;
    player.connect(txAnalyser);
    txAnalyser.connect(ctx.destination);
    state.player = player;
    state.txAnalyser = txAnalyser;
    player.port.onmessage = (e) => {
      if (e.data && e.data.type === 'stats') state.txStats = e.data;
    };

    // Decoded RX voice goes to its own AudioContext so the monitor device can
    // be a speaker/headphone while the radio output stays on the modulator.
    let monCtx = null;
    try {
      monCtx = new AudioContext({ sampleRate: SR, latencyHint: 'interactive' });
      await monCtx.resume();
      await monCtx.audioWorklet.addModule(workletUrl());
      const monitor = new AudioWorkletNode(monCtx, 'dv8-player', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1] });
      const monitorAnalyser = monCtx.createAnalyser();
      monitorAnalyser.fftSize = 1024;
      monitor.connect(monitorAnalyser);
      monitorAnalyser.connect(monCtx.destination);
      state.monitor = monitor;
      state.monitorAnalyser = monitorAnalyser;
      monitor.port.onmessage = (e) => {
        if (e.data && e.data.type === 'stats') state.monitorStats = e.data;
      };
    } catch (e) {
      log('monitor output unavailable: ' + e.message, 'warn');
      if (monCtx) { try { await monCtx.close(); } catch (_) {} }
      monCtx = null;
      state.monitor = null;
    }
    state.monCtx = monCtx;

    await applySink(ctx, 'radio');
    await applySink(monCtx, 'monitor');

    $('#audio-start').textContent = 'Audio running';
    $('#audio-start').disabled = true;
    await refreshDevices();
    $('#audio-state').textContent = audioStatusText();
    log('audio started at ' + ctx.sampleRate + ' Hz', 'ok');
  }

  function deviceLabel(selectId, fallback) {
    const sel = $(selectId);
    const opt = sel && sel.selectedOptions && sel.selectedOptions[0];
    return opt && opt.textContent ? opt.textContent : fallback;
  }

  function audioStatusText() {
    return 'Audio running at 48 kHz · radio in: ' + deviceLabel('#radio-input', 'default')
      + ' · radio TX: ' + deviceLabel('#radio-output', 'default')
      + ' · mic: ' + (state.micAudio ? deviceLabel('#mic-input', 'default') : 'unavailable')
      + ' · monitor: ' + (state.monCtx ? deviceLabel('#monitor-output', 'default') : 'unavailable');
  }

  async function switchInput(kind, deviceId) {
    if (!state.ctx) return;
    const spec = kind === 'radio'
      ? { key: 'radioInput', sel: '#radio-input', what: 'radio input', handler: onRadioCapture, stateKey: 'radioAudio' }
      : { key: 'micInput', sel: '#mic-input', what: 'microphone', handler: onMicCapture, stateKey: 'micAudio' };
    const stream = await openInputStream(deviceId, spec.key, spec.sel, spec.what);
    const cap = makeCapture(state.ctx, stream, spec.handler);
    const old = state[spec.stateKey];
    const other = state[kind === 'radio' ? 'micAudio' : 'radioAudio'];
    stopCapture(old, other ? other.stream : null);
    state[spec.stateKey] = cap;
    if (kind === 'mic') {
      state.down = new Downsampler();
      state.pcm8 = [];
    }
    log(spec.what + ' changed', 'ok');
  }

  async function refreshDevices() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
    let devices;
    try {
      devices = await navigator.mediaDevices.enumerateDevices();
    } catch (e) {
      log('device enumeration failed: ' + e.message, 'warn');
      return;
    }
    const inputs = devices.filter(d => d.kind === 'audioinput');
    const outputs = devices.filter(d => d.kind === 'audiooutput');
    fillSelect($('#radio-input'), inputs, state.settings.radioInput, 'Default radio input');
    fillSelect($('#radio-output'), outputs, state.settings.radioOutput, 'Default radio output');
    fillSelect($('#mic-input'), inputs, state.settings.micInput, 'Default microphone');
    fillSelect($('#monitor-output'), outputs, state.settings.monitorOutput, 'Default speaker');
    if (state.ctx) $('#audio-state').textContent = audioStatusText();
  }

  function fillSelect(sel, devices, selected, fallback) {
    const current = selected || sel.value;
    sel.innerHTML = '';
    const def = document.createElement('option');
    def.value = '';
    def.textContent = fallback;
    sel.appendChild(def);
    for (const d of devices) {
      const o = document.createElement('option');
      o.value = d.deviceId;
      o.textContent = d.label || ('device ' + d.deviceId.slice(0, 6));
      sel.appendChild(o);
    }
    if (current && devices.some(d => d.deviceId === current)) sel.value = current;
  }

  // ---------------------------------------------------------------- AMBE
  // xombe (MIT) provides AMBE+2 (DMR/YSF) and AMBE 2400 (D-STAR) encode and
  // decode. AMBE+2 is patented by DVSI; xombe is reverse-engineered and not
  // DVSI-licensed, so this is an explicit user risk decision.
  const MODE_LABELS = { m17: 'M17', dmr: 'DMR', dstar: 'D-STAR', ysf: 'YSF', p25: 'P25', auto: 'AUTO' };
  const modeKey = (name) => ({ M17: 'm17', DMR: 'dmr', 'D-STAR': 'dstar', YSF: 'ysf', P25: 'p25' }[name] || null);

  const AMBE_DMR = 0;
  const AMBE_DSTAR = 1;
  const ambeCodecFor = (mode) => (mode === 'dstar' ? AMBE_DSTAR : AMBE_DMR);

  class AmbeCodec {
    constructor(bytes) {
      const module = new WebAssembly.Module(bytes);
      this.e = new WebAssembly.Instance(module, {}).exports;
      const mem = this.e.memory;
      this.pcmIn = new Int16Array(mem.buffer, this.e.js_pcm_in(), 160);
      this.pcmOut = new Int16Array(mem.buffer, this.e.js_pcm_out(), 160);
      this.frameIn = new Uint8Array(mem.buffer, this.e.js_frame_in(), 9);
      this.frameOut = new Uint8Array(mem.buffer, this.e.js_frame_out(), 9);
      this.encCodec = -1;
      this.decCodec = -1;
    }
    ensureEnc(codec) {
      if (this.encCodec !== codec) {
        if (!this.e.js_enc_init(codec)) throw new Error('xombe encoder init failed');
        this.encCodec = codec;
      }
    }
    ensureDec(codec) {
      if (this.decCodec !== codec) {
        if (!this.e.js_dec_init(codec)) throw new Error('xombe decoder init failed');
        this.decCodec = codec;
      }
    }
    delay(codec) {
      this.ensureEnc(codec);
      return this.e.js_enc_delay();
    }
    encode(pcm160, codec) {
      this.ensureEnc(codec);
      this.pcmIn.set(pcm160);
      this.e.js_enc_frame();
      return this.frameOut.slice();
    }
    flush(codec) {
      this.ensureEnc(codec);
      this.e.js_enc_flush();
      return this.frameOut.slice();
    }
    decode(frame9, codec) {
      this.ensureDec(codec);
      this.frameIn.set(frame9);
      if (this.e.js_dec_frame() !== 1) return null;
      return this.pcmOut.slice();
    }
  }

  function rmsOf(pcm) {
    let s = 0;
    for (let i = 0; i < pcm.length; i++) s += pcm[i] * pcm[i];
    return Math.sqrt(s / Math.max(1, pcm.length));
  }

  function updateAmbeUi() {
    const live = !!state.ambe;
    const opt = $('#ambe-source option[value="live"]');
    if (opt) opt.disabled = !live;
    if (!live && state.ambeSource === 'live') state.ambeSource = 'silence';
    $('#ambe-source').value = state.ambeSource;
    const el = $('#ambe-state');
    if (!el) return;
    if (!live) el.textContent = 'AMBE codec not loaded; silence/import only.';
    else if (state.ambeSource === 'live') el.textContent = 'Live microphone -> xombe AMBE encoder.';
    else if (state.ambeSource === 'import') el.textContent = state.ambeFrames.length ? ('Loaded ' + state.ambeFrames.length + ' frames.') : 'No frames loaded yet.';
    else el.textContent = 'Using canonical silence frames.';
  }

  function updateP25Ui() {
    const live = !!state.p25;
    const opt = $('#p25-source option[value="live"]');
    if (opt) opt.disabled = !live;
    if (!live && state.p25Source === 'live') state.p25Source = 'silence';
    $('#p25-source').value = state.p25Source;
    const el = $('#p25-state');
    if (!el) return;
    el.textContent = live
      ? (state.p25Source === 'live' ? 'Live microphone -> IMBE encoder.' : 'Using silence frames.')
      : 'IMBE codec not loaded; silence only.';
  }

  // 48 kHz -> 8 kHz streaming decimator with a windowed-sinc low-pass.
  class Downsampler {
    constructor() {
      this.taps = designLowpass(63, 3400 / SR);
      this.hist = new Float32Array(0);
    }
    push(x) {
      const buf = new Float32Array(this.hist.length + x.length);
      buf.set(this.hist, 0);
      buf.set(x, this.hist.length);
      const n = this.taps.length;
      const out = [];
      let i = 0;
      while (i + n <= buf.length) {
        let acc = 0;
        for (let j = 0; j < n; j++) acc += buf[i + j] * this.taps[j];
        out.push(acc);
        i += 6;
      }
      this.hist = buf.slice(i);
      return out;
    }
  }

  function designLowpass(n, fc) {
    const taps = new Float32Array(n);
    let sum = 0;
    const m = (n - 1) / 2;
    for (let i = 0; i < n; i++) {
      const k = i - m;
      const sinc = k === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * k) / (Math.PI * k);
      const w = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (n - 1));
      taps[i] = sinc * w;
      sum += taps[i];
    }
    for (let i = 0; i < n; i++) taps[i] /= sum;
    return taps;
  }

  function onRadioCapture(samples) {
    if (!samples || samples.length === 0 || !state.engine) return;
    state.radioBlocks++;
    // Live RX: this stream is the radio's discriminator audio. No processing
    // while keyed: the radio's data port is not receiving, and in AUTO a stray
    // detection must not switch the transmitter mid-over.
    if (state.keyed) return;
    try {
      state.engine.process_rx(samples);
    } catch (e) {
      const now = performance.now();
      if (now - state.lastRxError > 2000) {
        state.lastRxError = now;
        log('RX processing failed: ' + e.message, 'bad');
      }
    }
  }

  function onMicCapture(samples) {
    if (!samples || samples.length === 0) return;
    state.micBlocks++;
    let rms = 0;
    for (let i = 0; i < samples.length; i++) rms += samples[i] * samples[i];
    rms = Math.sqrt(rms / Math.max(1, samples.length));
    $('#mic-level').style.width = Math.min(100, rms * 400) + '%';

    if (!state.txActive || !state.down) return;
    const vm = state.overMode || (state.auto ? state.txMode : state.mode);
    if (!vm) return;
    const ds = state.down.push(samples);
    for (let i = 0; i < ds.length; i++) state.pcm8.push(ds[i]);
    while (state.pcm8.length >= 160) {
      const frame = new Int16Array(160);
      for (let i = 0; i < 160; i++) {
        const v = state.pcm8[i] * state.micGain;
        frame[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
      }
      state.pcm8.splice(0, 160);
      state.micFrames++;
      try {
        if (vm === 'm17') {
          state.engine.push_codec2(state.codec.encode(frame));
        } else if (vm === 'p25') {
          if (state.p25 && state.p25Source === 'live') {
            state.engine.push_imbe(state.p25.encode(frame));
          }
        } else if (state.ambe && state.ambeSource === 'live') {
          state.engine.push_ambe(state.ambe.encode(frame, ambeCodecFor(vm)));
        }
      } catch (e) {
        log('voice encode: ' + e.message, 'bad');
      }
    }
    if (state.pcm8.length > 1600) state.pcm8.splice(0, state.pcm8.length - 1600);
  }

  function upsample(i16) {
    const out = new Float32Array(960);
    let prev = state.monLast;
    for (let i = 0; i < 160; i++) {
      const cur = i16[i] / 32768;
      for (let j = 0; j < 6; j++) {
        const t = j / 6;
        out[i * 6 + j] = prev + (cur - prev) * t;
      }
      prev = cur;
    }
    state.monLast = prev;
    return out;
  }

  function queueMonitor(i16) {
    if (!state.monitor) return;
    if (!state.monStarted) {
      state.monPending.push(i16);
      if (state.monPending.length < 4) return;
      state.monStarted = true;
      for (const f of state.monPending) state.monitor.port.postMessage({ type: 'pcm', pcm: upsample(f) });
      state.monPending = [];
    } else {
      state.monitor.port.postMessage({ type: 'pcm', pcm: upsample(i16) });
    }
  }

  // ---------------------------------------------------------------- serial
  async function connectSerial() {
    if (!('serial' in navigator)) {
      log('Web Serial is not available in this browser', 'bad');
      return;
    }
    try {
      const port = await navigator.serial.requestPort();
      await port.open({ baudRate: 115200 });
      state.serial = port;
      state.serialOpen = true;
      await setLine(false);
      $('#serial-state').textContent = 'connected';
      $('#serial-connect').disabled = true;
      $('#serial-disconnect').disabled = false;
      updatePttChip();
      log('serial port opened; PTT line forced inactive', 'ok');
    } catch (e) {
      log('serial open failed: ' + e.message, 'bad');
    }
  }

  async function disconnectSerial() {
    if (!state.serial) return;
    await setLine(false);
    forceUnkey();
    try { await state.serial.close(); } catch (_) {}
    state.serial = null;
    state.serialOpen = false;
    $('#serial-state').textContent = 'not connected';
    $('#serial-connect').disabled = false;
    $('#serial-disconnect').disabled = true;
    log('serial port closed');
  }

  async function setLine(on) {
    if (!state.serial || !state.serialOpen) return;
    // Both lines are always driven; an unkey or a PTT-line change must never
    // leave a stale high line on the adapter.
    const sig = { dataTerminalReady: false, requestToSend: false };
    if (on && state.pttLine !== 'manual') {
      if (state.pttLine === 'dtr') sig.dataTerminalReady = true;
      else sig.requestToSend = true;
    }
    try {
      await state.serial.setSignals(sig);
    } catch (e) {
      log('setSignals failed: ' + e.message, 'bad');
    }
  }

  // ---------------------------------------------------------------- PTT
  // PTT is an async sequence (audio setup, serial line, key-up delay, tail).
  // A token cancels a key-up that is overtaken by a release, and `releasing`
  // keeps a new over from starting until the old tail/line-low finished.
  async function pttOn() {
    if (state.toneBusy) { log('line-up tone in progress', 'warn'); return; }
    if (state.keyed || state.pttPending || state.releasing) return;
    if (!state.engine) { log('engine not loaded', 'bad'); return; }
    const vm = state.auto ? state.txMode : state.mode;
    if (!vm) { log('waiting for AUTO to detect a mode', 'warn'); return; }

    const token = ++state.txToken;
    state.pttPending = true;
    state.keyed = true;
    state.overMode = vm;
    state.pcm8 = [];
    state.frames = state.frames || [];
    $('#ptt-btn').classList.add('on');
    $('#chip-tx').textContent = 'TX keyed';
    $('#chip-tx').className = 'chip tx';
    try {
      if (!state.ctx) {
        try {
          await ensureAudio();
        } catch (e) {
          log('cannot start audio: ' + e.message, 'bad');
          if (token === state.txToken) await abortPtt(token);
          return;
        }
      }
      if (token !== state.txToken) return;
      if (state.ctx.state === 'suspended') await state.ctx.resume();
      if (token !== state.txToken) return;

      await setLine(true);
      if (token !== state.txToken) return;
      state.engine.key(true);
      log('PTT on (' + vm + ') → ' + deviceLabel('#radio-output', 'default output')
        + ' [' + state.ctx.state + ']', 'warn');
      await sleep(Math.max(0, state.txDelay));
      if (token !== state.txToken || !state.keyed) return;

      state.txActive = true;
      if (vm === 'p25') {
        if (state.p25 && state.p25Source === 'live') {
          for (let i = 0; i < 4; i++) {
            try { state.engine.push_imbe(Uint8Array.from(SILENCE_IMBE)); } catch (_) {}
          }
        } else {
          startP25Feeder();
        }
      } else if (vm !== 'm17') {
        if (state.ambe && state.ambeSource === 'live') {
          // Prime the queue while the encoder's lookahead fills.
          const silence = vm === 'dstar' ? SILENCE_DSTAR : SILENCE_DMR;
          for (let i = 0; i < 4; i++) {
            try { state.engine.push_ambe(Uint8Array.from(silence)); } catch (_) {}
          }
        } else {
          startAmbeFeeder(vm);
        }
      }
      startPump();
    } catch (e) {
      log('PTT on failed: ' + e.message, 'bad');
      if (token === state.txToken) await abortPtt(token);
    } finally {
      if (token === state.txToken) state.pttPending = false;
    }
  }

  async function abortPtt(token) {
    if (token !== state.txToken) return;
    state.keyed = false;
    state.txActive = false;
    state.overMode = null;
    $('#ptt-btn').classList.remove('on');
    try { state.engine.key(false); } catch (_) {}
    await setLine(false);
    $('#chip-tx').textContent = 'TX idle';
    $('#chip-tx').className = 'chip';
  }

  // Wait (briefly) for the transmitter's voice queue to empty so end_over()
  // does not cut off the last frames. The pump keeps running meanwhile.
  async function drainVoiceQueue(maxMs) {
    const end = performance.now() + maxMs;
    while (state.engine && performance.now() < end) {
      let queued = 0;
      try { queued = JSON.parse(state.engine.status()).txQueued || 0; } catch (_) { return; }
      if (!queued) return;
      await sleep(20);
    }
  }

  async function pttOff() {
    if (state.releasing) return;
    if (!state.keyed && !state.pttPending) return;
    state.releasing = true;
    state.txToken++;              // cancel any in-flight pttOn continuation
    state.pttPending = false;
    try {
      const vm = state.overMode || (state.auto ? state.txMode : state.mode);
      const wasActive = state.txActive;
      state.keyed = false;
      state.txActive = false;
      state.overMode = null;
      $('#ptt-btn').classList.remove('on');
      $('#chip-tx').textContent = 'TX tail';
      stopAmbeFeeder();
      if (wasActive && vm === 'p25' && state.p25 && state.p25Source === 'live') {
        try {
          const f = state.p25.flush();
          if (f.length === 18) state.engine.push_imbe(f);
        } catch (_) {}
      } else if (wasActive && vm && vm !== 'm17' && state.ambe && state.ambeSource === 'live') {
        try {
          const c = ambeCodecFor(vm);
          const delay = state.ambe.delay(c);
          for (let i = 0; i < delay; i++) state.engine.push_ambe(state.ambe.flush(c));
        } catch (_) {}
      }
      // Play out the last voice frames before the terminator, otherwise
      // end_over() jumps the state machine and clips the final syllable.
      if (wasActive) await drainVoiceQueue(400);
      try { state.engine.end_over(); } catch (_) {}
      // Mark the transmitter unkeyed; end_over() alone leaves keyed=true in
      // the engine, which breaks every over after the first.
      try { state.engine.key(false); } catch (_) {}
      // A release that beat the key-up delay still has a terminator queued;
      // run the pump through the tail so it is emitted and tx goes idle.
      if (!wasActive && state.player && !state.pumpTimer) startPump();
      log('PTT off, sending terminator/EOT', 'warn');
      await sleep(Math.max(150, state.txTail));
      stopPump();
      await sleep(80);
      await setLine(false);
      $('#chip-tx').textContent = 'TX idle';
      $('#chip-tx').className = 'chip';
    } finally {
      state.releasing = false;
      state.pttPending = false;
    }
  }

  // Last-resort fail safe for page hide/unload: unkey the engine and ask the
  // serial adapter to drop both lines without waiting for a tail.
  function forceUnkey() {
    state.txToken++;
    state.keyed = false;
    state.txActive = false;
    state.pttPending = false;
    state.overMode = null;
    stopAmbeFeeder();
    stopPump();
    if (state.engine) {
      try { state.engine.key(false); } catch (_) {}
    }
    dropPttLine();
  }

  function dropPttLine() {
    if (!state.serial || !state.serialOpen) return;
    const sig = { dataTerminalReady: false, requestToSend: false };
    try {
      const p = state.serial.setSignals(sig);
      if (p && p.catch) p.catch(() => {});
    } catch (_) {}
  }

  function fillTone(buf) {
    // Line-up level: half the TX-level setting, matching the level the
    // calibration procedure in the README assumes.
    const amp = Math.max(0.02, state.gain) * 0.5;
    const step = 2 * Math.PI * 1000 / SR;
    for (let i = 0; i < buf.length; i++) {
      buf[i] = amp * Math.sin(state.tonePhase);
      state.tonePhase += step;
      if (state.tonePhase >= 2 * Math.PI) state.tonePhase -= 2 * Math.PI;
    }
  }

  // Peak actually rendered by the worklet (post-worklet, pre-device).
  function txGraphPeak() {
    return peakOf(state.txAnalyser);
  }

  function peakOf(analyser) {
    if (!analyser) return 0;
    const buf = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(buf);
    let peak = 0;
    for (let i = 0; i < buf.length; i++) {
      const a = Math.abs(buf[i]);
      if (a > peak) peak = a;
    }
    return peak;
  }

  function audioInfo() {
    const peak = txGraphPeak();
    return {
      ctxState: state.ctx ? state.ctx.state : 'none',
      ctxSink: state.ctx ? state.ctx.sinkId : '',
      ctxRate: state.ctx ? state.ctx.sampleRate : 0,
      ctxTime: state.ctx ? state.ctx.currentTime : 0,
      player: !!state.player,
      txGraphPeak: peak,
      txGraphDb: peak > 0.0005 ? 20 * Math.log10(peak) : null,
      monitorState: state.monCtx ? state.monCtx.state : 'none',
      monitorSink: state.monCtx ? state.monCtx.sinkId : '',
      monitorPeak: peakOf(state.monitorAnalyser),
      monitorStats: state.monitorStats,
      selectedRadioOut: state.ctx ? deviceLabel('#radio-output', 'default') : '',
      rxPolarity: state.settings.rxPolarity,
      rxInverted: !!(state.engine && state.engine.rx_inverted()),
    };
  }

  // Show the audio the page is actually handing to the radio output device.
  function updateTxMeter(buf) {
    let peak = 0;
    for (let i = 0; i < buf.length; i++) {
      const a = Math.abs(buf[i]);
      if (a > peak) peak = a;
    }
    const bar = $('#tx-meter');
    if (bar) bar.style.width = Math.min(100, peak * 100).toFixed(1) + '%';
    const label = $('#tx-db');
    if (label) label.textContent = peak > 0.0005 ? (20 * Math.log10(peak)).toFixed(1) + ' dBFS' : '—';
  }

  function startPump(source = 'engine') {
    if (!state.player) return;
    state.player.port.postMessage({ type: 'clear' });
    state.tonePhase = 0;
    const pumpOnce = () => {
      const buf = new Float32Array(TX_CHUNK);
      if (source === 'tone') fillTone(buf);
      else { try { state.engine.pull_tx(buf); } catch (_) {} }
      updateTxMeter(buf);
      state.player.port.postMessage({ type: 'pcm', pcm: buf });
    };
    for (let i = 0; i < 5; i++) pumpOnce();
    state.pumpTimer = setInterval(pumpOnce, 20);
  }

  function stopPump() {
    if (state.pumpTimer) clearInterval(state.pumpTimer);
    state.pumpTimer = null;
    if (state.player) state.player.port.postMessage({ type: 'clear' });
    updateTxMeter(new Float32Array(0));
  }

  function startAmbeFeeder(mode = state.mode) {
    const silence = mode === 'dstar' ? SILENCE_DSTAR : SILENCE_DMR;
    state.feederTimer = setInterval(() => {
      if (!state.txActive) return;
      try {
        if (state.ambeSource === 'import' && state.ambeFrames.length > 0) {
          const f = state.ambeFrames[state.ambeIndex % state.ambeFrames.length];
          state.ambeIndex++;
          state.engine.push_ambe(f);
        } else {
          state.engine.push_ambe(Uint8Array.from(silence));
        }
      } catch (e) { /* queue full or unsupported */ }
    }, 20);
  }

  function startP25Feeder() {
    state.feederTimer = setInterval(() => {
      if (!state.txActive) return;
      try { state.engine.push_imbe(Uint8Array.from(SILENCE_IMBE)); } catch (_) {}
    }, 20);
  }

  function stopAmbeFeeder() {
    if (state.feederTimer) clearInterval(state.feederTimer);
    state.feederTimer = null;
  }

  // ---------------------------------------------------------------- RX
  function poll() {
    if (!state.engine) return;
    let st;
    try { st = JSON.parse(state.engine.status()); } catch (_) { return; }
    updateStatus(st);
    let events;
    try { events = JSON.parse(state.engine.poll()); } catch (_) { return; }
    for (const ev of events) handleEvent(ev);
  }

  function updateStatus(st) {
    if (state.auto) {
      const det = st.detected || null;
      // Freeze the detected TX mode while an over is in progress.
      if (!state.keyed) state.txMode = modeKey(det);
      $('#rx-mode').textContent = det || 'AUTO';
      $('#chip-mode').textContent = 'AUTO';
      $('#auto-state').textContent = det
        ? ('Detected ' + det + '; PTT uses this mode.')
        : 'Listening for a mode…';
    } else {
      $('#rx-mode').textContent = st.mode;
      $('#chip-mode').textContent = MODE_LABELS[state.mode] || st.mode;
    }
    $('#rx-state').textContent = st.synced ? (st.inverted ? 'synced (inverted)' : 'synced') : 'searching';
    const db = Math.max(-80, Math.min(0, st.levelDb));
    $('#level-bar').style.width = ((db + 80) / 80 * 100).toFixed(1) + '%';
    $('#level-db').textContent = st.levelDb > -100 ? st.levelDb.toFixed(1) + ' dBFS' : '—';
    $('#status-snr').textContent = st.synced ? st.snrDb.toFixed(1) + ' dB' : '—';
    $('#status-ber').textContent = st.framesOk + ' ok / ' + st.framesBad + ' bad';
    $('#chip-rx').textContent = st.synced ? 'RX synced' : 'RX idle';
    $('#chip-rx').className = 'chip' + (st.synced ? ' ok' : '');
    $('#chip-tx').textContent = state.toneBusy
      ? 'TX tone'
      : (st.txKeyed ? 'TX keyed' : (st.txIdle ? 'TX idle' : 'TX tail'));
    $('#chip-tx').className = 'chip' + ((st.txKeyed || state.toneBusy) ? ' tx' : '');
  }

  function handleEvent(ev) {
    if (ev.t === 'sync') {
      if (performance.now() - state.lastSyncLog > 1000) {
        state.lastSyncLog = performance.now();
        log('sync ' + ev.m + ' conf ' + ev.conf.toFixed(2) + (ev.inv ? ' inverted' : ''), 'ok');
      }
      return;
    }
    if (ev.t === 'hdr') {
      $('#hdr-src').textContent = (ev.src || '—') + (ev.id ? ' #' + ev.id : '');
      $('#hdr-dst').textContent = ev.dst || '—';
      $('#hdr-cc').textContent = ev.m === 'DMR' ? ('CC ' + ev.cc) : (ev.rpt1 ? ev.rpt1 + ' / ' + ev.rpt2 : '—');
      const extra = ev.text ? ' "' + ev.text + '"' : '';
      log(ev.m + ' ' + ev.kind + ': ' + (ev.src || '?') + ' -> ' + (ev.dst || '?') + extra, 'hdr');
      return;
    }
    if (ev.t === 'voice') {
      state.voiceCount++;
      $('#voice-count').textContent = state.voiceCount;
      const bytes = hexToBytes(ev.hex);
      if (ev.m === 'M17' && ev.codec === 'codec2' && bytes.length % 8 === 0) {
        for (let off = 0; off < bytes.length; off += 8) {
          try {
            const pcm = state.codec.decode(bytes.slice(off, off + 8));
            queueMonitor(pcm);
          } catch (_) {}
        }
      } else if (ev.codec === 'ambe72' && state.ambe && bytes.length === 9) {
        try {
          const pcm = state.ambe.decode(Uint8Array.from(bytes), ambeCodecFor(ev.m));
          if (pcm) queueMonitor(pcm);
        } catch (_) {}
      } else if (ev.codec === 'imbe' && state.p25 && bytes.length === 18) {
        try {
          const pcm = state.p25.decode(Uint8Array.from(bytes));
          if (pcm) queueMonitor(pcm);
        } catch (_) {}
      }
      state.frames.push(ev.hex);
      if (state.frames.length > 4000) state.frames.shift();
      if (state.voiceCount % 20 === 1) {
        $('#frame-hex').textContent = ev.m + ' seq ' + ev.seq + ': ' + ev.hex;
      }
      return;
    }
    if (ev.t === 'data') {
      log(ev.m + ' data kind ' + ev.kind + ' ' + ev.hex, 'voice');
      return;
    }
    if (ev.t === 'end') {
      log(ev.m + ' end of transmission', 'ok');
      state.monStarted = false;
      state.monPending = [];
      setTimeout(() => { $('#rx-state').textContent = 'idle'; }, 800);
      return;
    }
    if (ev.t === 'err') {
      log(ev.m + ' frame error (' + ev.errors + ')', 'bad');
    }
  }

  function hexToBytes(hex) {
    const out = [];
    for (const part of hex.trim().split(/\s+/)) {
      if (part.length) out.push(parseInt(part, 16));
    }
    return out;
  }

  // ---------------------------------------------------------------- config
  function renderConfig() {
    const box = $('#mode-config');
    const s = state.settings;
    if (state.mode === 'auto') {
      box.innerHTML = `<p class="small">RX auto-detect is active. Configure each mode in its own tab first; PTT uses the detected mode.</p>`;
      return;
    }
    if (state.mode === 'm17') {
      box.innerHTML = `
        <label class="row">Source <input id="cfg-m17-src" type="text" maxlength="9" value="${esc(s.m17.src)}"></label>
        <label class="row">Destination <input id="cfg-m17-dst" type="text" maxlength="9" value="${esc(s.m17.dst)}"></label>
        <label class="row">TYPE
          <select id="cfg-m17-type">
            <option value="5">Stream voice 3200 (0x0005)</option>
            <option value="1">Stream data (0x0001)</option>
            <option value="7">Voice + data 1600 (0x0007)</option>
          </select>
        </label>
        <label class="row">Text META <input id="cfg-m17-text" type="text" maxlength="13" value="${esc(s.m17.text)}"></label>`;
      $('#cfg-m17-type').value = String(s.m17.type);
    } else if (state.mode === 'dmr') {
      box.innerHTML = `
        <label class="row">Colour code <input id="cfg-dmr-cc" type="number" min="0" max="15" value="${s.dmr.cc}"></label>
        <label class="row">Timeslot
          <select id="cfg-dmr-slot"><option value="1">TS1</option><option value="2">TS2</option></select>
        </label>
        <label class="row">Source ID <input id="cfg-dmr-src" type="number" min="0" max="16777215" value="${s.dmr.src}"></label>
        <label class="row">Destination ID <input id="cfg-dmr-dst" type="number" min="0" max="16777215" value="${s.dmr.dst}"></label>
        <label class="row">Call type
          <select id="cfg-dmr-private"><option value="0">Group</option><option value="1">Unit-to-unit</option></select>
        </label>`;
      $('#cfg-dmr-slot').value = String(s.dmr.slot);
      $('#cfg-dmr-private').value = s.dmr.private ? '1' : '0';
    } else if (state.mode === 'ysf') {
      box.innerHTML = `
        <label class="row">Source callsign <input id="cfg-ysf-src" type="text" maxlength="10" value="${esc(s.ysf.src)}"></label>
        <label class="row">Destination <input id="cfg-ysf-dst" type="text" maxlength="10" value="${esc(s.ysf.dst)}"></label>
        <label class="row">DG-ID <input id="cfg-ysf-dgid" type="number" min="0" max="127" value="${s.ysf.dgid}"></label>`;
    } else if (state.mode === 'p25') {
      box.innerHTML = `
        <label class="row">NAC <input id="cfg-p25-nac" type="number" min="0" max="4095" value="${s.p25.nac}"></label>
        <label class="row">Source ID <input id="cfg-p25-src" type="number" min="0" max="16777215" value="${s.p25.src}"></label>
        <label class="row">Destination ID <input id="cfg-p25-dst" type="number" min="0" max="16777215" value="${s.p25.dst}"></label>
        <label class="row">Call type
          <select id="cfg-p25-group"><option value="1">Group (talkgroup)</option><option value="0">Unit-to-unit</option></select>
        </label>`;
      $('#cfg-p25-group').value = s.p25.group ? '1' : '0';
    } else {
      box.innerHTML = `
        <label class="row">MYCALL <input id="cfg-dstar-my" type="text" maxlength="8" value="${esc(s.dstar.mycall)}"></label>
        <label class="row">URCALL <input id="cfg-dstar-ur" type="text" maxlength="8" value="${esc(s.dstar.urcall)}"></label>
        <label class="row">RPT1 <input id="cfg-dstar-r1" type="text" maxlength="8" value="${esc(s.dstar.rpt1)}"></label>
        <label class="row">RPT2 <input id="cfg-dstar-r2" type="text" maxlength="8" value="${esc(s.dstar.rpt2)}"></label>
        <label class="row">Suffix <input id="cfg-dstar-sfx" type="text" maxlength="4" value="${esc(s.dstar.suffix)}"></label>`;
    }
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function applyAllConfigs() {
    if (!state.engine) return;
    const s = state.settings;
    try {
      state.engine.configure_m17(s.m17.src, s.m17.dst, s.m17.type, s.m17.text);
      state.engine.configure_dmr(s.dmr.cc, s.dmr.slot, s.dmr.src, s.dmr.dst, s.dmr.private);
      state.engine.configure_dstar(s.dstar.mycall, s.dstar.urcall, s.dstar.rpt1, s.dstar.rpt2, s.dstar.suffix);
      state.engine.configure_ysf(s.ysf.src, s.ysf.dst, s.ysf.dgid);
      state.engine.configure_p25(s.p25.nac, s.p25.src, s.p25.dst, s.p25.group);
    } catch (e) {
      log('auto configuration rejected: ' + e.message, 'bad');
    }
  }

  function applyConfig(verbose = true) {
    const s = state.settings;
    if (!state.engine) return;
    if (state.auto) {
      applyAllConfigs();
      return;
    }
    try {
      if (state.mode === 'm17') {
        s.m17.src = $('#cfg-m17-src').value.trim().toUpperCase();
        s.m17.dst = $('#cfg-m17-dst').value.trim().toUpperCase() || '@ALL';
        s.m17.type = parseInt($('#cfg-m17-type').value, 10) || 5;
        s.m17.text = $('#cfg-m17-text').value;
        state.engine.configure_m17(s.m17.src, s.m17.dst, s.m17.type, s.m17.text);
      } else if (state.mode === 'dmr') {
        s.dmr.cc = parseInt($('#cfg-dmr-cc').value, 10);
        s.dmr.slot = parseInt($('#cfg-dmr-slot').value, 10);
        s.dmr.src = parseInt($('#cfg-dmr-src').value, 10);
        s.dmr.dst = parseInt($('#cfg-dmr-dst').value, 10);
        s.dmr.private = $('#cfg-dmr-private').value === '1';
        state.engine.configure_dmr(s.dmr.cc, s.dmr.slot, s.dmr.src, s.dmr.dst, s.dmr.private);
      } else if (state.mode === 'ysf') {
        s.ysf.src = $('#cfg-ysf-src').value.trim().toUpperCase().slice(0, 10);
        s.ysf.dst = $('#cfg-ysf-dst').value.trim().toUpperCase().slice(0, 10) || 'ALL';
        s.ysf.dgid = Math.max(0, Math.min(127, parseInt($('#cfg-ysf-dgid').value, 10) || 0));
        state.engine.configure_ysf(s.ysf.src, s.ysf.dst, s.ysf.dgid);
      } else if (state.mode === 'p25') {
        s.p25.nac = Math.max(0, Math.min(4095, parseInt($('#cfg-p25-nac').value, 10) || 0));
        s.p25.src = Math.max(0, Math.min(0xFFFFFF, parseInt($('#cfg-p25-src').value, 10) || 0));
        s.p25.dst = Math.max(0, Math.min(0xFFFFFF, parseInt($('#cfg-p25-dst').value, 10) || 0));
        s.p25.group = $('#cfg-p25-group').value === '1';
        state.engine.configure_p25(s.p25.nac, s.p25.src, s.p25.dst, s.p25.group);
      } else {
        s.dstar.mycall = $('#cfg-dstar-my').value.trim().toUpperCase();
        s.dstar.urcall = $('#cfg-dstar-ur').value.trim().toUpperCase();
        s.dstar.rpt1 = $('#cfg-dstar-r1').value.trim().toUpperCase();
        s.dstar.rpt2 = $('#cfg-dstar-r2').value.trim().toUpperCase();
        s.dstar.suffix = $('#cfg-dstar-sfx').value.trim().toUpperCase();
        state.engine.configure_dstar(s.dstar.mycall, s.dstar.urcall, s.dstar.rpt1, s.dstar.rpt2, s.dstar.suffix);
      }
      saveSettings();
      if (verbose) log('configuration applied for ' + state.mode, 'ok');
    } catch (e) {
      log('configuration rejected: ' + e.message, 'bad');
    }
  }

  // Manual test aid for a radio or interface that presents the discriminator
  // upside down. The engine negates every RX sample before the mode receivers.
  function applyRxPolarity(verbose = true) {
    const inverted = state.settings.rxPolarity === 'inverted';
    if (state.engine) {
      try { state.engine.set_rx_inverted(inverted); } catch (_) {}
    }
    document.body.dataset.rxPolarity = inverted ? 'inverted' : 'normal';
    if (verbose) {
      log('RX polarity ' + (inverted ? 'inverted' : 'normal') + ' (manual); receiver state reset', 'warn');
    }
  }

  function setMode(mode) {
    if (state.keyed || state.releasing) return;
    state.auto = mode === 'auto';
    state.mode = mode;
    state.txMode = state.auto ? null : mode;
    state.settings.mode = mode;
    $$('.mode-tab').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
    $('#chip-mode').textContent = MODE_LABELS[mode] || mode.toUpperCase();
    $('#rx-mode').textContent = state.auto ? 'AUTO' : (MODE_LABELS[mode] || mode.toUpperCase());
    $('#voice-m17').hidden = mode !== 'm17';
    $('#voice-ambe').hidden = mode === 'm17' || mode === 'p25' || mode === 'auto';
    $('#voice-p25').hidden = mode !== 'p25';
    $('#voice-auto').hidden = mode !== 'auto';
    if (mode === 'ysf') log('YSF selected: V/D Mode 1 framing, AMBE voice import/silence', 'warn');
    if (mode === 'p25') log('P25 selected: Phase 1 C4FM, NAC/LDU/IMBE voice', 'warn');
    if (mode === 'auto') log('AUTO selected: running all five RX mode detectors', 'warn');
    if (state.engine) state.engine.set_mode(mode === 'dstar' ? 'dstar' : mode);
    renderConfig();
    if (state.auto) applyAllConfigs(); else applyConfig(false);
    saveSettings();
  }

  // ---------------------------------------------------------------- AMBE import
  async function importAmbe(file) {
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let frames = [];
    const asText = new TextDecoder().decode(bytes);
    const hexish = /^[0-9a-fA-F\s]+$/.test(asText);
    if (asText.includes('\n') || hexish) {
      for (const line of asText.split(/\r?\n/)) {
        const clean = line.replace(/[^0-9a-fA-F]/g, '');
        if (clean.length === 18) {
          frames.push(hexToBytes(clean.match(/../g).join(' ')));
        }
      }
    } else if (bytes.length % 9 === 0) {
      for (let off = 0; off < bytes.length; off += 9) frames.push(Array.from(bytes.slice(off, off + 9)));
    }
    if (!frames.length) {
      $('#ambe-state').textContent = 'No 9-byte frames found. Use .air/.dstar 9-byte records or 18-hex-digit lines.';
      log('AMBE import: no 72-bit frames found in ' + file.name, 'bad');
      return;
    }
    state.ambeFrames = frames.map(f => Uint8Array.from(f));
    state.ambeSource = 'import';
    $('#ambe-source').value = 'import';
    state.ambeIndex = 0;
    updateAmbeUi();
    $('#ambe-state').textContent = 'Loaded ' + frames.length + ' frames from ' + file.name + '.';
    log('loaded ' + frames.length + ' AMBE frames', 'ok');
  }

  // ---------------------------------------------------------------- selftest
  async function runSelftest(updateUi = true) {
    if (!state.wasm || !state.engine) {
      log('self-test: engine is not loaded', 'bad');
      return { pass: false, out: [] };
    }
    if (state.keyed || state.releasing) {
      log('self-test: finish the current over first', 'warn');
      return { pass: false, out: [] };
    }
    const out = [];
    const eng = new state.wasm.Engine();
    const voc = new state.wasm.Codec2Vocoder();
    const ambe = state.ambe;
    const p25 = state.p25;
    for (const mode of ['m17', 'dmr', 'dstar', 'ysf', 'p25']) {
      let phase = 0;
      let codec = 0;
      try {
        eng.set_mode(mode);
        if (mode === 'm17') eng.configure_m17('N0CALL', '@ALL', 5, 'SELFTEST');
        else if (mode === 'dmr') eng.configure_dmr(1, 1, 0x1234, 0x56, false);
        else if (mode === 'dstar') eng.configure_dstar('N0CALL', 'CQCQCQ', 'DIRECT', 'DIRECT', '');
        else if (mode === 'p25') eng.configure_p25(0x293, 0x123456, 0x789A, true);
        else eng.configure_ysf('N0CALL', 'ALL', 3);
        codec = mode === 'dstar' ? 1 : 0;
        const tone = () => {
          const pcm = new Int16Array(160);
          for (let k = 0; k < 160; k++) {
            pcm[k] = Math.round(7000 * Math.sin(2 * Math.PI * 500 * (phase++) / 8000));
          }
          return pcm;
        };
        eng.key(true);
        const chunk = new Float32Array(960);
        const events = [];
        for (let i = 0; i < 80; i++) {
          if (mode === 'm17') {
            eng.push_codec2(voc.encode(tone()));
          } else if (mode === 'p25') {
            if (i < 9) eng.push_imbe(p25 ? p25.encode(tone()) : Uint8Array.from(SILENCE_IMBE));
          } else if (ambe) {
            eng.push_ambe(ambe.encode(tone(), codec));
          } else {
            eng.push_ambe(Uint8Array.from(mode === 'dstar' ? SILENCE_DSTAR : SILENCE_DMR));
          }
        }
        for (let i = 0; i < 420; i++) {
          if (mode === 'p25') {
            eng.push_imbe(p25 ? p25.encode(tone()) : Uint8Array.from(SILENCE_IMBE));
          }
          eng.pull_tx(chunk);
          eng.process_rx(chunk);
          const raw = eng.poll();
          let evs;
          try { evs = JSON.parse(raw); }
          catch (err) { throw new Error(err.message + ' raw=' + raw.slice(0, 160)); }
          for (const e of evs) events.push(e);
        }
        eng.key(false);
        eng.end_over();
        for (let i = 0; i < 160; i++) {
          eng.pull_tx(chunk);
          eng.process_rx(chunk);
          const raw = eng.poll();
          let evs;
          try { evs = JSON.parse(raw); }
          catch (err) { throw new Error(err.message + ' raw=' + raw.slice(0, 160)); }
          for (const e of evs) events.push(e);
        }
        const hdr = events.filter(e => e.t === 'hdr').length;
        const voices = events.filter(e => e.t === 'voice');
        let audioRms = 0;
        for (const e of voices.slice(0, 30)) {
          if (mode === 'm17' && e.codec === 'codec2') {
            const b = hexToBytes(e.hex);
            for (let off = 0; off + 8 <= b.length; off += 8) {
              try {
                const pcm = voc.decode(Uint8Array.from(b.slice(off, off + 8)));
                audioRms = Math.max(audioRms, rmsOf(pcm));
              } catch (_) {}
            }
          } else if (e.codec === 'ambe72' && ambe) {
            try {
              const pcm = ambe.decode(Uint8Array.from(hexToBytes(e.hex)), codec);
              if (pcm) audioRms = Math.max(audioRms, rmsOf(pcm));
            } catch (_) {}
          } else if (e.codec === 'imbe' && p25) {
            try {
              const pcm = p25.decode(Uint8Array.from(hexToBytes(e.hex)));
              if (pcm) audioRms = Math.max(audioRms, rmsOf(pcm));
            } catch (_) {}
          }
        }
        const ok = hdr > 0 && voices.length > 0 && audioRms > 50;
        out.push({ mode, hdr, voice: voices.length, rms: audioRms, ok });
      } catch (e) {
        out.push({ mode, hdr: 0, voice: 0, rms: 0, ok: false, error: String(e) });
      }
    }
    let autoDetected = '';
    try {
      const tx = new state.wasm.Engine();
      tx.set_mode('dmr');
      tx.configure_dmr(1, 1, 0x1234, 0x56, false);
      tx.key(true);
      const scan = new state.wasm.Engine();
      scan.set_mode('auto');
      const chunk = new Float32Array(960);
      for (let i = 0; i < 240; i++) {
        tx.push_ambe(Uint8Array.from(SILENCE_DMR));
        tx.pull_tx(chunk);
        scan.process_rx(chunk);
        const st = JSON.parse(scan.status());
        if (st.detected) { autoDetected = st.detected; break; }
      }
      try { tx.free(); scan.free(); } catch (_) {}
    } catch (e) {
      autoDetected = 'error: ' + e.message;
    }
    out.push({ mode: 'auto', hdr: 0, voice: 0, rms: 0, ok: autoDetected === 'DMR', detected: autoDetected });
    try { eng.free(); voc.free(); } catch (_) {}
    const pass = out.every(r => r.ok);
    if (updateUi) {
      const el = $('#selftest-result');
      el.className = pass ? 'pass' : 'fail';
      el.textContent = out.map(r => r.mode === 'auto'
        ? `AUTO: ${r.ok ? 'PASS' : 'FAIL'} (detected ${r.detected || 'none'})`
        : `${r.mode.toUpperCase()}: ${r.ok ? 'PASS' : 'FAIL'} (headers ${r.hdr}, voice ${r.voice}, audio RMS ${Math.round(r.rms)}${r.error ? ', ' + r.error : ''})`).join('\n');
      document.body.dataset.selftest = pass ? 'pass' : 'fail';
      log('self-test ' + (pass ? 'PASS' : 'FAIL'), pass ? 'ok' : 'bad');
    }
    return { pass, out };
  }

  // ---------------------------------------------------------------- tone
  async function playTone() {
    if (state.toneBusy) return;
    if (state.keyed || state.pttPending || state.releasing) {
      log('finish the current over before the line-up tone', 'warn');
      return;
    }
    state.toneBusy = true;
    const canKey = state.serialOpen && state.pttLine !== 'manual';
    try {
      await ensureAudio();
      if (!state.player) throw new Error('audio player is not running');
      if (canKey) {
        await setLine(true);
        await sleep(Math.max(0, state.txDelay));
      }
      startPump('tone');
      log('1 kHz line-up tone, 2 s' + (canKey
        ? ', PTT keyed on ' + state.pttLine.toUpperCase()
        : ' (PTT not keyed: connect serial or key the radio manually)'), 'warn');
      await sleep(400);
      const info = audioInfo();
      log('TX graph: context ' + info.ctxState + ', sink "' + (info.selectedRadioOut || 'default')
        + '", worklet ' + (info.txGraphPeak > 0.0005
          ? info.txGraphDb.toFixed(1) + ' dBFS'
          : 'SILENT'), info.txGraphPeak > 0.0005 ? 'ok' : 'bad');
      await sleep(1600);
      stopPump();
      if (canKey) {
        await sleep(100);
        await setLine(false);
      }
    } catch (e) {
      log('line-up tone failed: ' + e.message, 'bad');
      if (canKey) { try { await setLine(false); } catch (_) {} }
    } finally {
      state.toneBusy = false;
    }
  }

  // ---------------------------------------------------------------- boot
  async function boot() {
    loadSettings();
    const urlMode = new URLSearchParams(location.search).get('mode');
    if (urlMode && ['m17', 'dmr', 'dstar', 'ysf', 'p25', 'auto'].includes(urlMode)) {
      state.mode = urlMode;
    }
    bindUi();
    state.settings.mode = state.mode;
    setMode(state.mode);
    try {
      if (typeof wasm_bindgen !== 'function') {
        throw new Error('wasm glue missing; build with scripts/build-web.sh');
      }
      const b64 = window.__DV8_WASM_B64;
      if (b64) {
        // Offline build: the wasm bytes are base64-inlined in the page.
        await wasm_bindgen({ module_or_path: base64ToBytes(b64) });
      } else {
        // Development: load web/pkg/dv8_bg.wasm beside the page. fetch() of a
        // local file is blocked from file://, so a static server is required.
        if (location.protocol === 'file:') {
          throw new Error('source page needs a local HTTP server; open dist/difem.html for file:// use');
        }
        await wasm_bindgen({ module_or_path: 'pkg/dv8_bg.wasm' });
      }
      // In --target no-modules the classes are attached to the wasm_bindgen
      // function itself; the resolved value is the raw wasm exports object.
      state.wasm = wasm_bindgen;
      state.engine = new state.wasm.Engine();
      state.engine.set_tx_gain(state.gain);
      applyRxPolarity(false);
      state.codec = new state.wasm.Codec2Vocoder();
      try {
        state.ambe = new AmbeCodec(state.engine.ambe_wasm());
        state.ambeSource = 'live';
        log('xombe AMBE codec loaded from dv8', 'warn');
      } catch (e) {
        log('AMBE codec failed: ' + e.message, 'bad');
      }
      try {
        state.p25 = new state.wasm.P25Vocoder();
        state.p25Source = 'live';
        log('blip25 IMBE codec loaded from dv8', 'warn');
      } catch (e) {
        log('IMBE codec failed: ' + e.message, 'bad');
      }
      $('#version').textContent = state.engine.version();
      $('#engine-state').textContent = 'engine loaded · wasm ready';
      document.body.dataset.engine = 'ready';
      log('dv8 engine ' + state.engine.version() + ' loaded', 'ok');
      setMode(state.mode);
      updateAmbeUi();
      updateP25Ui();
      state.pollTimer = setInterval(poll, 40);
      if (new URLSearchParams(location.search).get('selftest') === '1') {
        const r = await runSelftest(true);
        document.body.dataset.selftest = r.pass ? 'pass' : 'fail';
      }
    } catch (e) {
      document.body.dataset.engine = 'error';
      $('#engine-state').textContent = 'engine failed: ' + e.message;
      log('engine load failed: ' + e.message, 'bad');
      console.error(e);
    }
  }

  function base64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function seedDeviceSelects() {
    fillSelect($('#radio-input'), [], '', state.settings.radioInput ? 'Saved radio input · enable audio' : 'Default radio input');
    fillSelect($('#radio-output'), [], '', state.settings.radioOutput ? 'Saved radio output · enable audio' : 'Default radio output');
    fillSelect($('#mic-input'), [], '', state.settings.micInput ? 'Saved microphone · enable audio' : 'Default microphone');
    fillSelect($('#monitor-output'), [], '', state.settings.monitorOutput ? 'Saved monitor · enable audio' : 'Default speaker');
  }

  function bindUi() {
    $$('.mode-tab').forEach(b => b.addEventListener('click', () => setMode(b.dataset.mode)));
    seedDeviceSelects();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      $('#audio-state').textContent = 'Audio devices need a secure context (localhost or HTTPS). Open http://localhost:8090, not a LAN HTTP address.';
    }
    const canRouteOutput = typeof AudioContext !== 'undefined'
      && 'setSinkId' in AudioContext.prototype;
    if (!canRouteOutput) {
      $('#radio-output').disabled = true;
      $('#monitor-output').disabled = true;
      $('#audio-state').textContent = 'This browser cannot select output devices (AudioContext.setSinkId is missing); it will use the system default. Use Chrome or Edge for independent TX and monitor outputs.';
    }
    $('#apply-config').addEventListener('click', () => applyConfig(true));
    $('#audio-start').addEventListener('click', async () => {
      try {
        await ensureAudio();
      } catch (e) {
        $('#audio-state').textContent = 'Audio start failed: ' + e.message;
        log('audio: ' + e.message, 'bad');
      }
    });
    $('#refresh-devices').addEventListener('click', refreshDevices);
    $('#rx-polarity').value = state.settings.rxPolarity === 'inverted' ? 'inverted' : 'normal';
    $('#rx-polarity').addEventListener('change', (e) => {
      state.settings.rxPolarity = e.target.value === 'inverted' ? 'inverted' : 'normal';
      saveSettings();
      applyRxPolarity();
    });
    if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
      navigator.mediaDevices.addEventListener('devicechange', () => { refreshDevices(); });
    }
    $('#radio-input').addEventListener('change', async (e) => {
      state.settings.radioInput = e.target.value;
      saveSettings();
      if (!state.ctx) return;
      try {
        await switchInput('radio', state.settings.radioInput);
        $('#audio-state').textContent = audioStatusText();
      } catch (err) {
        $('#audio-state').textContent = 'Radio input switch failed: ' + err.message;
        log('radio input switch failed: ' + err.message, 'bad');
      }
    });
    $('#mic-input').addEventListener('change', async (e) => {
      state.settings.micInput = e.target.value;
      saveSettings();
      if (!state.ctx) return;
      try {
        await switchInput('mic', state.settings.micInput);
        $('#audio-state').textContent = audioStatusText();
      } catch (err) {
        $('#audio-state').textContent = 'Microphone switch failed: ' + err.message;
        log('microphone switch failed: ' + err.message, 'bad');
      }
    });
    $('#radio-output').addEventListener('change', async (e) => {
      state.settings.radioOutput = e.target.value;
      saveSettings();
      if (!state.ctx) return;
      if (!state.ctx.setSinkId) {
        log('this browser cannot switch output devices', 'warn');
        return;
      }
      try {
        await state.ctx.setSinkId(state.settings.radioOutput);
        $('#audio-state').textContent = audioStatusText();
        log('radio output device changed to ' + deviceLabel('#radio-output', 'default'), 'ok');
      } catch (err) {
        log('radio output switch failed (' + err.message + '); using the system default', 'bad');
        state.settings.radioOutput = '';
        e.target.value = '';
        saveSettings();
        try { await state.ctx.setSinkId(''); } catch (_) {}
        $('#audio-state').textContent = audioStatusText();
      }
    });
    $('#monitor-output').addEventListener('change', async (e) => {
      state.settings.monitorOutput = e.target.value;
      saveSettings();
      if (!state.monCtx) return;
      if (!state.monCtx.setSinkId) {
        log('this browser cannot switch monitor devices', 'warn');
        return;
      }
      try {
        await state.monCtx.setSinkId(state.settings.monitorOutput);
        $('#audio-state').textContent = audioStatusText();
        log('monitor output device changed to ' + deviceLabel('#monitor-output', 'default'), 'ok');
      } catch (err) {
        log('monitor switch failed (' + err.message + '); using the system default', 'bad');
        state.settings.monitorOutput = '';
        e.target.value = '';
        saveSettings();
        try { await state.monCtx.setSinkId(''); } catch (_) {}
        $('#audio-state').textContent = audioStatusText();
      }
    });
    $('#serial-connect').addEventListener('click', connectSerial);
    $('#serial-disconnect').addEventListener('click', disconnectSerial);
    $('#serial-disconnect').disabled = true;
    if ('serial' in navigator) {
      navigator.serial.addEventListener('disconnect', (e) => {
        if (!state.serial || e.target !== state.serial) return;
        forceUnkey();
        state.serial = null;
        state.serialOpen = false;
        $('#serial-state').textContent = 'disconnected';
        $('#serial-connect').disabled = false;
        $('#serial-disconnect').disabled = true;
        log('serial adapter disconnected; PTT line forced inactive', 'bad');
      });
    }
    $('#ptt-line').value = state.pttLine;
    updatePttChip();
    $('#ptt-line').addEventListener('change', (e) => {
      if (state.keyed) pttOff();
      state.pttLine = e.target.value;
      saveSettings();
      updatePttChip();
      // Drop a stale high line from the previous selection.
      if (state.serialOpen) setLine(false);
    });
    $('#tx-delay').value = state.txDelay;
    $('#tx-tail').value = state.txTail;
    $('#tx-delay').addEventListener('change', (e) => { state.txDelay = Math.max(0, parseInt(e.target.value, 10) || 0); saveSettings(); });
    $('#tx-tail').addEventListener('change', (e) => { state.txTail = Math.max(150, parseInt(e.target.value, 10) || 400); saveSettings(); });
    $('#tx-gain').value = state.gain;
    $('#gain-value').textContent = Number(state.gain).toFixed(2);
    $('#tx-gain').addEventListener('input', (e) => {
      state.gain = parseFloat(e.target.value);
      $('#gain-value').textContent = state.gain.toFixed(2);
      if (state.engine) state.engine.set_tx_gain(state.gain);
      saveSettings();
    });
    $('#mic-gain').value = state.micGain;
    $('#mic-gain-value').textContent = Number(state.micGain).toFixed(2);
    $('#mic-gain').addEventListener('input', (e) => {
      state.micGain = parseFloat(e.target.value);
      $('#mic-gain-value').textContent = state.micGain.toFixed(2);
      saveSettings();
    });
    $('#ptt-btn').addEventListener('pointerdown', (e) => { e.preventDefault(); pttOn(); });
    $('#ptt-btn').addEventListener('pointerup', (e) => { e.preventDefault(); pttOff(); });
    $('#ptt-btn').addEventListener('pointercancel', () => pttOff());
    $('#ptt-btn').addEventListener('pointerleave', () => { if (state.keyed) pttOff(); });
    let spaceHeld = false;
    window.addEventListener('keydown', (e) => {
      if (e.code !== 'Space' || e.repeat) return;
      const el = document.activeElement;
      const tag = (el && el.tagName ? el.tagName : '').toLowerCase();
      const editing = tag === 'input' || tag === 'textarea' || tag === 'select'
        || (el && el.isContentEditable);
      // Let a focused button/link handle its own Space activation; only the
      // PTT button itself may key the transmitter from the keyboard.
      const otherControl = (tag === 'button' || tag === 'a') && el.id !== 'ptt-btn';
      if (editing || otherControl) return;
      // Do not let a Space tap release a PTT that the mouse is holding.
      if (state.keyed || state.pttPending || state.releasing) return;
      e.preventDefault();
      spaceHeld = true;
      pttOn();
    });
    window.addEventListener('keyup', (e) => {
      if (e.code !== 'Space' || !spaceHeld) return;
      spaceHeld = false;
      e.preventDefault();
      pttOff();
    });
    window.addEventListener('blur', () => {
      if (spaceHeld) { spaceHeld = false; pttOff(); }
    });
    window.addEventListener('pagehide', forceUnkey);
    window.addEventListener('beforeunload', forceUnkey);
    $('#ptt-test').addEventListener('click', async () => {
      if (!state.serialOpen) { log('connect a serial port first', 'bad'); return; }
      await setLine(true);
      await sleep(400);
      await setLine(false);
      log('PTT test pulse sent on ' + state.pttLine.toUpperCase(), 'ok');
    });
    $('#tone-btn').addEventListener('click', playTone);
    $('#self-test').addEventListener('click', () => runSelftest(true));
    $('#ambe-source').addEventListener('change', (e) => {
      state.ambeSource = e.target.value;
      updateAmbeUi();
    });
    $('#p25-source').addEventListener('change', (e) => {
      state.p25Source = e.target.value;
      updateP25Ui();
    });
    $('#ambe-file').addEventListener('change', (e) => { if (e.target.files[0]) importAmbe(e.target.files[0]); });
    $('#frames-export').addEventListener('click', () => {
      const body = state.frames.join('\n') + '\n';
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([body], { type: 'text/plain' }));
      a.download = 'difem-' + state.mode + '-frames.txt';
      a.click();
    });
    $('#log-clear').addEventListener('click', () => { $('#log').innerHTML = ''; state.logLines = []; });
  }

  function updatePttChip() {
    $('#chip-ptt').textContent = 'PTT ' + (state.pttLine === 'manual' ? 'manual' : state.pttLine.toUpperCase());
  }

  // Make a few handles available for debugging and for the selftest driver.
  window.difem = {
    state,
    version: () => (state.engine ? state.engine.version() : 'unloaded'),
    selftest: () => runSelftest(true),
    audioInfo,
    log,
  };

  document.addEventListener('DOMContentLoaded', boot);
})();

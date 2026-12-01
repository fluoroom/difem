/* difem frontend — dv8 engine + Web Audio + Web Serial.
 * Single-file offline build: no ES modules, no fetch, no SharedArrayBuffer.
 */
(() => {
  'use strict';

  const SR = 48000;
  const TX_CHUNK = 960;            // 20 ms at 48 kHz
  const SILENCE_DMR = [0xB9, 0xE8, 0x81, 0x52, 0x61, 0x73, 0x00, 0x2A, 0x6B];
  const SILENCE_DSTAR = [0x9E, 0x8D, 0x32, 0x88, 0x26, 0x1A, 0x3F, 0x61, 0xE8];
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
    txActive: false,
    txDelay: 250,
    txTail: 400,
    gain: 0.5,
    micGain: 1,
    audio: null,
    ctx: null,
    capture: null,
    player: null,
    monitor: null,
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
    voiceCount: 0,
    monPending: [],
    monLast: 0,
    monStarted: false,
    settings: null,
  };

  const DEFAULTS = {
    mode: 'm17',
    input: '',
    output: '',
    pttLine: 'rts',
    txDelay: 250,
    txTail: 400,
    gain: 0.5,
    micGain: 1,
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
      state.settings = raw ? Object.assign({}, DEFAULTS, JSON.parse(raw)) : structuredCloneSafe(DEFAULTS);
    } catch (_) {
      state.settings = structuredCloneSafe(DEFAULTS);
    }
    const s = state.settings;
    state.mode = s.mode || 'm17';
    state.pttLine = s.pttLine || 'rts';
    state.txDelay = s.txDelay ?? 250;
    state.txTail = s.txTail ?? 400;
    state.gain = s.gain ?? 0.5;
    state.micGain = s.micGain ?? 1;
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
    s.input = $('#input-device').value || s.input;
    s.output = $('#output-device').value || s.output;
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
    const input = inputs[0];
    if (!input || input.length === 0) return true;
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
    this.port.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'pcm') this.q.push(m.pcm);
      else if (m.type === 'clear') { this.q = []; this.cur = null; this.pos = 0; }
    };
  }
  process(outputs) {
    const out = outputs[0][0];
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
    return true;
  }
}
registerProcessor('dv8-player', PlayerProcessor);
`;

  function workletUrl() {
    return 'data:text/javascript;charset=utf-8,' + encodeURIComponent(WORKLET_SRC);
  }

  // ---------------------------------------------------------------- audio
  async function ensureAudio() {
    if (state.ctx) {
      if (state.ctx.state === 'suspended') await state.ctx.resume();
      return;
    }
    const ctx = new AudioContext({ sampleRate: SR, latencyHint: 'interactive' });
    await ctx.resume();
    await ctx.audioWorklet.addModule(workletUrl());

    const inputId = state.settings.input || $('#input-device').value || '';
    const constraints = {
      audio: {
        deviceId: inputId ? { exact: inputId } : undefined,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
        sampleRate: SR,
      },
    };
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia(constraints);
    } catch (e) {
      await ctx.close();
      throw new Error('microphone/line input: ' + e.message);
    }
    const src = ctx.createMediaStreamSource(stream);
    const capture = new AudioWorkletNode(ctx, 'dv8-capture', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
    const silent = ctx.createGain();
    silent.gain.value = 0;
    src.connect(capture);
    capture.connect(silent);
    silent.connect(ctx.destination);

    const player = new AudioWorkletNode(ctx, 'dv8-player', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1] });
    player.connect(ctx.destination);
    const monitor = new AudioWorkletNode(ctx, 'dv8-player', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1] });
    monitor.connect(ctx.destination);

    state.ctx = ctx;
    state.audio = { stream, src };
    state.capture = capture;
    state.player = player;
    state.monitor = monitor;
    state.down = new Downsampler();
    capture.port.onmessage = (e) => onCapture(e.data);

    const outputId = state.settings.output || $('#output-device').value || '';
    if (outputId && ctx.setSinkId) {
      try { await ctx.setSinkId(outputId); } catch (e) { log('output selection failed: ' + e.message, 'warn'); }
    }
    $('#audio-start').textContent = 'Audio running';
    $('#audio-start').disabled = true;
    $('#audio-state').textContent = 'Audio running at 48 kHz. Input: ' + (inputId || 'default') + '.';
    log('audio started at ' + ctx.sampleRate + ' Hz', 'ok');
    await refreshDevices();
  }

  async function switchInput(deviceId) {
    if (!state.ctx || !state.capture) return;
    if (state.audio && state.audio.stream) {
      for (const t of state.audio.stream.getTracks()) t.stop();
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: deviceId ? { exact: deviceId } : undefined,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
        sampleRate: SR,
      },
    });
    const src = state.ctx.createMediaStreamSource(stream);
    src.connect(state.capture);
    state.audio = { stream, src };
    log('input device changed', 'ok');
  }

  async function refreshDevices() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
    const devices = await navigator.mediaDevices.enumerateDevices();
    const inputs = devices.filter(d => d.kind === 'audioinput');
    const outputs = devices.filter(d => d.kind === 'audiooutput');
    fillSelect($('#input-device'), inputs, state.settings.input, 'Default input');
    fillSelect($('#output-device'), outputs, state.settings.output, 'Default output');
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

  function onCapture(samples) {
    const vm = state.auto ? state.txMode : state.mode;
    if (!state.txActive || !vm) return;
    let rms = 0;
    for (let i = 0; i < samples.length; i++) rms += samples[i] * samples[i];
    rms = Math.sqrt(rms / Math.max(1, samples.length));
    $('#mic-level').style.width = Math.min(100, rms * 400) + '%';
    if (!state.down) return;
    const ds = state.down.push(samples);
    for (let i = 0; i < ds.length; i++) state.pcm8.push(ds[i]);
    while (state.pcm8.length >= 160) {
      const frame = new Int16Array(160);
      for (let i = 0; i < 160; i++) {
        const v = state.pcm8[i] * state.micGain;
        frame[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
      }
      state.pcm8.splice(0, 160);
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
      $('#chip-ptt').textContent = 'PTT ' + state.pttLine.toUpperCase();
      log('serial port opened; PTT line forced inactive', 'ok');
    } catch (e) {
      log('serial open failed: ' + e.message, 'bad');
    }
  }

  async function disconnectSerial() {
    if (!state.serial) return;
    try { await state.serial.close(); } catch (_) {}
    state.serial = null;
    state.serialOpen = false;
    $('#serial-state').textContent = 'not connected';
    $('#serial-connect').disabled = false;
    $('#serial-disconnect').disabled = true;
    log('serial port closed');
  }

  async function setLine(on) {
    if (!state.serial || !state.serialOpen || state.pttLine === 'manual') return;
    const sig = { dataTerminalReady: false, requestToSend: false };
    if (state.pttLine === 'dtr') sig.dataTerminalReady = on;
    else sig.requestToSend = on;
    try {
      await state.serial.setSignals(sig);
    } catch (e) {
      log('setSignals failed: ' + e.message, 'bad');
    }
  }

  // ---------------------------------------------------------------- PTT
  async function pttOn() {
    if (state.keyed) return;
    if (!state.engine) { log('engine not loaded', 'bad'); return; }
    const vm = state.auto ? state.txMode : state.mode;
    if (!vm) { log('waiting for AUTO to detect a mode', 'warn'); return; }
    if (!state.ctx) {
      try { await ensureAudio(); } catch (e) { log('cannot start audio: ' + e.message, 'bad'); return; }
    }
    if (state.ctx.state === 'suspended') await state.ctx.resume();
    state.keyed = true;
    state.pcm8 = [];
    state.frames = state.frames || [];
    $('#ptt-btn').classList.add('on');
    $('#chip-tx').textContent = 'TX keyed';
    $('#chip-tx').className = 'chip tx';
    await setLine(true);
    state.engine.key(true);
    log('PTT on (' + vm + ')', 'warn');
    await sleep(Math.max(0, state.txDelay));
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
  }

  async function pttOff() {
    if (!state.keyed) return;
    const vm = state.auto ? state.txMode : state.mode;
    state.keyed = false;
    state.txActive = false;
    $('#ptt-btn').classList.remove('on');
    $('#chip-tx').textContent = 'TX tail';
    stopAmbeFeeder();
    if (vm === 'p25' && state.p25 && state.p25Source === 'live') {
      try {
        const f = state.p25.flush();
        if (f.length === 18) state.engine.push_imbe(f);
      } catch (_) {}
    } else if (vm && vm !== 'm17' && state.ambe && state.ambeSource === 'live') {
      try {
        const c = ambeCodecFor(vm);
        const delay = state.ambe.delay(c);
        for (let i = 0; i < delay; i++) state.engine.push_ambe(state.ambe.flush(c));
      } catch (_) {}
    }
    try { state.engine.end_over(); } catch (_) {}
    log('PTT off, sending terminator/EOT', 'warn');
    await sleep(Math.max(150, state.txTail));
    stopPump();
    await sleep(80);
    await setLine(false);
    $('#chip-tx').textContent = 'TX idle';
    $('#chip-tx').className = 'chip';
  }

  function startPump() {
    if (!state.player) return;
    state.player.port.postMessage({ type: 'clear' });
    const pumpOnce = () => {
      const buf = new Float32Array(TX_CHUNK);
      try { state.engine.pull_tx(buf); } catch (_) {}
      state.player.port.postMessage({ type: 'pcm', pcm: buf });
    };
    for (let i = 0; i < 5; i++) pumpOnce();
    state.pumpTimer = setInterval(pumpOnce, 20);
  }

  function stopPump() {
    if (state.pumpTimer) clearInterval(state.pumpTimer);
    state.pumpTimer = null;
    if (state.player) state.player.port.postMessage({ type: 'clear' });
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
      state.txMode = modeKey(det);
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
    $('#chip-tx').textContent = st.txKeyed ? 'TX keyed' : (st.txIdle ? 'TX idle' : 'TX tail');
    $('#chip-tx').className = 'chip' + (st.txKeyed ? ' tx' : '');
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

  function setMode(mode) {
    if (state.keyed) return;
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
    try { await ensureAudio(); } catch (e) { log(e.message, 'bad'); return; }
    const ctx = state.ctx;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 1000;
    gain.gain.value = Math.max(0.01, state.gain) * 0.5;
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 2.0);
    log('1 kHz line-up tone, 2 s at ' + (gain.gain.value * 100).toFixed(0) + '% FS', 'warn');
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
      const b64 = window.__DV8_WASM_B64;
      if (!b64) throw new Error('wasm payload missing (build the page with scripts/build-web.sh)');
      const bytes = base64ToBytes(b64);
      await wasm_bindgen({ module_or_path: bytes });
      // In --target no-modules the classes are attached to the wasm_bindgen
      // function itself; the resolved value is the raw wasm exports object.
      state.wasm = wasm_bindgen;
      state.engine = new state.wasm.Engine();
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
      $('#engine-state').textContent = 'engine loaded · ' + (state.wasmBytesKb || '') + 'wasm ready';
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

  function bindUi() {
    $$('.mode-tab').forEach(b => b.addEventListener('click', () => setMode(b.dataset.mode)));
    $('#apply-config').addEventListener('click', () => applyConfig(true));
    $('#audio-start').addEventListener('click', async () => {
      try { await ensureAudio(); } catch (e) { log('audio: ' + e.message, 'bad'); }
    });
    $('#refresh-devices').addEventListener('click', refreshDevices);
    $('#input-device').addEventListener('change', async (e) => {
      state.settings.input = e.target.value;
      saveSettings();
      if (!state.ctx) return;
      try { await switchInput(state.settings.input); }
      catch (err) { log('input switch failed: ' + err.message, 'bad'); }
    });
    $('#output-device').addEventListener('change', async (e) => {
      state.settings.output = e.target.value;
      saveSettings();
      if (!state.ctx || !state.ctx.setSinkId) return;
      try {
        await state.ctx.setSinkId(state.settings.output);
        log('output device changed', 'ok');
      } catch (err) { log('output switch failed: ' + err.message, 'bad'); }
    });
    $('#serial-connect').addEventListener('click', connectSerial);
    $('#serial-disconnect').addEventListener('click', disconnectSerial);
    $('#serial-disconnect').disabled = true;
    $('#ptt-line').value = state.pttLine;
    $('#ptt-line').addEventListener('change', (e) => { state.pttLine = e.target.value; saveSettings(); updatePttChip(); });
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
    window.addEventListener('keydown', (e) => {
      if (e.code === 'Space' && !e.repeat && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) {
        e.preventDefault();
        pttOn();
      }
    });
    window.addEventListener('keyup', (e) => {
      if (e.code === 'Space') { e.preventDefault(); pttOff(); }
    });
    window.addEventListener('beforeunload', () => { if (state.keyed) pttOff(); });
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
    log,
  };

  document.addEventListener('DOMContentLoaded', boot);
})();

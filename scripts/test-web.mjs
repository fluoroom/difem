#!/usr/bin/env node
/**
 * End-to-end web tests for difem (no audio hardware, no radio).
 *
 * Requires Node 22+ (global WebSocket), Chrome/Edge, and a built page:
 *
 *     ./scripts/build-web.sh
 *     node scripts/test-web.mjs
 *
 * Three checks run:
 *   1. dist/difem.html: styles applied, engine self-test 5 modes + AUTO.
 *   2. Live capture path: Chrome's fake microphone plays a synthetic DMR
 *      discriminator signal; the page must sync, decode voice and key/release
 *      cleanly (two overs, quick tap, P25 silence, Space on a focused button).
 *   3. web/index.html over HTTP: source page loads style.css and pkg/dv8.js.
 */
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME || 'google-chrome-stable';
const DIST = path.join(ROOT, 'dist', 'difem.html');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'difem-test-'));

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}

function fileUrl(query) {
  return 'file://' + DIST + query;
}

// ---------------------------------------------------------------- signal
const SILENCE_DMR = [0xB9, 0xE8, 0x81, 0x52, 0x61, 0x73, 0x00, 0x2A, 0x6B];

function writeWav(file, pcm, rate = 48000) {
  const data = Buffer.alloc(44 + pcm.length * 2);
  data.write('RIFF', 0);
  data.writeUInt32LE(36 + pcm.length * 2, 4);
  data.write('WAVE', 8);
  data.write('fmt ', 12);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(rate, 24);
  data.writeUInt32LE(rate * 2, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write('data', 36);
  data.writeUInt32LE(pcm.length * 2, 40);
  for (let i = 0; i < pcm.length; i++) {
    const v = Math.max(-32768, Math.min(32767, Math.round(pcm[i] * 32767)));
    data.writeInt16LE(v, 44 + i * 2);
  }
  fs.writeFileSync(file, data);
}

async function generateDmrWav(file) {
  const glue = path.join(ROOT, 'web', 'pkg', 'dv8.js');
  const wasm = path.join(ROOT, 'web', 'pkg', 'dv8_bg.wasm');
  if (!fs.existsSync(glue) || !fs.existsSync(wasm)) {
    throw new Error('web/pkg is missing; run scripts/build-web.sh first');
  }
  vm.runInThisContext(fs.readFileSync(glue, 'utf8'), { filename: glue });
  await wasm_bindgen({ module_or_path: fs.readFileSync(wasm) });

  const eng = new wasm_bindgen.Engine();
  eng.set_mode('dmr');
  eng.configure_dmr(1, 1, 0x1234, 0x56, false);
  eng.key(true);
  const silence = Uint8Array.from(SILENCE_DMR);
  const chunk = new Float32Array(960);
  const pcm = [];
  for (let i = 0; i < 220; i++) {
    for (let k = 0; k < 3; k++) eng.push_ambe(silence);
    eng.pull_tx(chunk);
    for (const v of chunk) pcm.push(v);
  }
  eng.key(false);
  eng.end_over();
  for (let i = 0; i < 80; i++) {
    eng.pull_tx(chunk);
    for (const v of chunk) pcm.push(v);
  }
  eng.free();
  writeWav(file, pcm);
}

// ---------------------------------------------------------------- browser
class Browser {
  constructor(proc, profile, ws) {
    this.proc = proc;
    this.profile = profile;
    this.ws = ws;
    this.nextId = 0;
    this.pending = new Map();
    this.errors = [];
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result);
      } else if (m.method === 'Runtime.exceptionThrown') {
        const d = m.params.exceptionDetails;
        this.errors.push(d.exception?.description || d.text);
      } else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
        this.errors.push(m.params.entry.text);
      }
    };
  }

  static async launch(url, wav = null) {
    const profile = fs.mkdtempSync(path.join(TMP, 'profile-'));
    const args = [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      // The suite keys PTT and plays the line-up tone through the real audio
      // graph; mute the output so a test run never blasts the bench speakers.
      // The graph (and the analyser assertions) still runs.
      '--mute-audio',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--allow-file-access-from-files',
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      '--window-size=1500,1100',
    ];
    if (wav) args.push(`--use-file-for-fake-audio-capture=${wav}`);
    args.push(url);
    const proc = spawn(CHROME, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    proc.stderr.on('data', () => {});
    const exited = new Promise((resolve) => proc.once('exit', resolve));

    let port = 0;
    for (let i = 0; i < 200; i++) {
      if (proc.exitCode !== null) break;
      try {
        const lines = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').trim().split('\n');
        if (lines[0]) { port = Number(lines[0]); break; }
      } catch (_) {}
      await delay(50);
    }
    if (!port) {
      proc.kill('SIGKILL');
      await exited;
      throw new Error(`Chrome did not start (${CHROME})`);
    }

    let target = null;
    for (let i = 0; i < 100; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
        target = list.find(t => t.type === 'page');
        if (target) break;
      } catch (_) {}
      await delay(50);
    }
    if (!target) throw new Error('Chrome exposed no page target');

    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    const browser = new Browser(proc, profile, ws);
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++browser.nextId;
      browser.pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
    browser.send = send;
    await send('Runtime.enable');
    await send('Log.enable');
    await send('Page.enable');
    return browser;
  }

  async eval(expression) {
    const r = await this.send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, userGesture: true,
    });
    if (r.exceptionDetails) {
      throw new Error('page eval failed: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    }
    return r.result.value;
  }

  async waitFor(expression, timeoutMs, label) {
    const end = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < end) {
      try {
        const v = await this.eval(expression);
        if (v) return v;
        last = v;
      } catch (e) { last = e.message; }
      await delay(100);
    }
    throw new Error(`timeout waiting for ${label} (last: ${JSON.stringify(last)})`);
  }

  async status() {
    return this.eval(`(() => {
      const st = JSON.parse(window.difem.state.engine.status());
      return {
        synced: st.synced, detected: st.detected, mode: st.mode,
        framesOk: st.framesOk, txKeyed: st.txKeyed, txIdle: st.txIdle,
        keyed: window.difem.state.keyed, txActive: window.difem.state.txActive,
        overMode: window.difem.state.overMode,
        voice: window.difem.state.voiceCount,
        chip: document.querySelector('#chip-tx').textContent,
      };
    })()`);
  }

  async ptt(type) {
    return this.eval(`document.querySelector('#ptt-btn').dispatchEvent(new PointerEvent('${type}', { bubbles: true, cancelable: true })), 'ok'`);
  }

  async close() {
    try { this.ws.close(); } catch (_) {}
    this.proc.kill('SIGTERM');
    await delay(200);
    try { this.proc.kill('SIGKILL'); } catch (_) {}
    fs.rmSync(this.profile, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- tests
async function testOfflinePage() {
  console.log('\n== offline page + engine self-test');
  const b = await Browser.launch(fileUrl('?selftest=1'));
  try {
    await b.waitFor("document.body?.dataset.engine === 'ready'", 30000, 'engine ready');
    const styles = await b.eval(`(() => ({
      sheets: document.styleSheets.length,
      rules: [...document.styleSheets].reduce((n, s) => { try { return n + s.cssRules.length; } catch (_) { return n; } }, 0),
      radius: getComputedStyle(document.querySelector('.panel')).borderRadius,
    }))()`);
    check('offline page applies its styles', styles.rules > 40 && styles.radius === '14px',
      `${styles.sheets} sheet(s), ${styles.rules} rules, panel radius ${styles.radius}`);
    const result = await b.waitFor("document.body.dataset.selftest || ''", 180000, 'engine self-test');
    const seeded = await b.eval(`['radio-input', 'radio-output', 'mic-input', 'monitor-output']
      .map(id => document.getElementById(id).options.length)`);
    check('device selects are populated before permission', seeded.every(n => n >= 1), `options=${seeded.join(',')}`);

    const polarity = await b.eval(`(() => {
      const w = window.difem.state.wasm;
      const SIL = Uint8Array.from([0xB9, 0xE8, 0x81, 0x52, 0x61, 0x73, 0x00, 0x2A, 0x6B]);
      const tx = new w.Engine();
      tx.set_mode('dmr');
      tx.configure_dmr(1, 1, 0x1234, 0x56, false);
      tx.key(true);
      const chunk = new Float32Array(960);
      const audio = [];
      for (let i = 0; i < 150; i++) {
        tx.push_ambe(SIL);
        tx.pull_tx(chunk);
        audio.push(chunk.slice());
      }
      tx.free();
      const run = (override) => {
        const rx = new w.Engine();
        rx.set_mode('dmr');
        rx.set_rx_inverted(override);
        let voices = 0;
        for (const block of audio) {
          const inv = new Float32Array(block.length);
          for (let i = 0; i < block.length; i++) inv[i] = -block[i];
          rx.process_rx(inv);
          for (const e of JSON.parse(rx.poll())) if (e.t === 'voice') voices++;
        }
        const flag = rx.rx_inverted();
        rx.free();
        return { voices, flag };
      };
      const plain = run(false);
      const fixed = run(true);
      const sel = document.querySelector('#rx-polarity');
      sel.value = 'inverted';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      const uiOn = window.difem.state.engine.rx_inverted();
      sel.value = 'normal';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      const uiOff = window.difem.state.engine.rx_inverted();
      return { plain, fixed, uiOn, uiOff, attr: document.body.dataset.rxPolarity };
    })()`);
    check('manual RX polarity recovers inverted DMR voice',
      polarity.plain.voices < 10 && polarity.fixed.voices > 100,
      `plain=${polarity.plain.voices}, inverted=${polarity.fixed.voices}`);
    check('RX polarity control reaches the engine',
      polarity.uiOn === true && polarity.uiOff === false && polarity.attr === 'normal',
      `on=${polarity.uiOn}, off=${polarity.uiOff}, attr=${polarity.attr}`);

    await b.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    const narrow = await b.eval('({ scrollWidth: document.documentElement.scrollWidth, innerWidth })');
    await b.send('Emulation.clearDeviceMetricsOverride');
    check('mobile layout has no horizontal overflow', narrow.scrollWidth <= narrow.innerWidth + 1,
      `scrollWidth=${narrow.scrollWidth}, viewport=${narrow.innerWidth}`);

    const chip = await b.eval("document.querySelector('#chip-ptt').textContent");
    check('PTT chip reflects the saved line', chip === 'PTT RTS', chip);
    check('engine self-test (5 modes + AUTO)', result === 'pass', `data-selftest=${result}`);
    check('no console errors', b.errors.length === 0, b.errors.slice(0, 3).join(' | '));
  } finally {
    await b.close();
  }
}

async function testLiveCapture(wav) {
  console.log('\n== live capture path (fake microphone)');
  const b = await Browser.launch(fileUrl('?mode=auto'), wav);
  try {
    await b.waitFor("document.body?.dataset.engine === 'ready'", 30000, 'engine ready');
    await b.eval("document.querySelector('#audio-start').click()");
    await b.waitFor("!!(window.difem.state.ctx && window.difem.state.monitor)", 15000, 'audio graph');
    const devices = await b.eval(`(() => ({
      radioInputs: document.querySelector('#radio-input').options.length,
      radioOutputs: document.querySelector('#radio-output').options.length,
      micInputs: document.querySelector('#mic-input').options.length,
      monitors: document.querySelector('#monitor-output').options.length,
      separate: !!(window.difem.state.monCtx && window.difem.state.monCtx !== window.difem.state.ctx),
      monitorNode: !!window.difem.state.monitor,
      radioStream: !!window.difem.state.radioAudio,
      micStream: !!window.difem.state.micAudio,
      status: document.querySelector('#audio-state').textContent,
    }))()`);
    check('device lists populate after Enable audio',
      devices.radioInputs > 1 && devices.radioOutputs > 1 && devices.micInputs > 1 && devices.monitors > 1,
      `radioIn=${devices.radioInputs}, radioOut=${devices.radioOutputs}, micIn=${devices.micInputs}, monitors=${devices.monitors}`);
    check('radio and microphone capture are separate streams', devices.radioStream && devices.micStream,
      `radio=${devices.radioStream}, mic=${devices.micStream}`);
    await b.waitFor("window.difem.state.radioBlocks > 0 && window.difem.state.micBlocks > 0",
      5000, 'radio and microphone capture blocks');
    const blocks = await b.eval('({ radio: window.difem.state.radioBlocks, mic: window.difem.state.micBlocks })');
    check('both capture worklets are receiving blocks', blocks.radio > 0 && blocks.mic > 0,
      `radio=${blocks.radio}, mic=${blocks.mic}`);
    check('monitor has an independent output context', devices.separate && devices.monitorNode,
      `separate=${devices.separate}, node=${devices.monitorNode}`);
    check('audio status names the selected devices', devices.status.includes('monitor:'), devices.status);

    const monitorPick = await b.eval(`(async () => {
      const s = document.querySelector('#monitor-output');
      if (s.options.length < 2) return { skipped: true };
      s.value = s.options[1].value;
      s.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise(r => setTimeout(r, 300));
      return { value: s.value, setting: window.difem.state.settings.monitorOutput,
               status: document.querySelector('#audio-state').textContent };
    })()`);
    check('monitor device selection is applied', monitorPick.skipped || monitorPick.setting === monitorPick.value,
      JSON.stringify(monitorPick));

    const tone = await b.eval(`(async () => {
      const st = window.difem.state;
      const calls = [];
      st.serial = { setSignals: async (s) => { calls.push(s); } };
      st.serialOpen = true;
      st.pttLine = 'rts';
      st.txDelay = 0;
      const probe = { chunks: 0, nonzero: 0, peak: 0 };
      const p = st.player;
      const orig = p.port.postMessage.bind(p.port);
      p.port.postMessage = (m) => {
        if (m && m.type === 'pcm' && m.pcm) {
          let pk = 0;
          for (let i = 0; i < m.pcm.length; i++) pk = Math.max(pk, Math.abs(m.pcm[i]));
          probe.chunks++;
          if (pk > 1e-4) probe.nonzero++;
          probe.peak = Math.max(probe.peak, pk);
        }
        return orig(m);
      };
      document.querySelector('#tone-btn').click();
      await new Promise(r => setTimeout(r, 900));
      st.player.port.postMessage({ type: 'stats' });
      await new Promise(r => setTimeout(r, 80));
      const mid = {
        line: calls.length ? calls[calls.length - 1].requestToSend : null,
        chip: document.querySelector('#chip-tx').textContent,
        meter: document.querySelector('#tx-meter').style.width,
        db: document.querySelector('#tx-db').textContent,
        info: window.difem.audioInfo(),
        stats: st.txStats,
        ...probe,
      };
      await new Promise(r => setTimeout(r, 1600));
      const after = {
        line: calls.length ? calls[calls.length - 1].requestToSend : null,
        calls: calls.length,
        chip: document.querySelector('#chip-tx').textContent,
        meter: document.querySelector('#tx-meter').style.width,
      };
      st.serial = null;
      st.serialOpen = false;
      return { mid, after };
    })()`);
    check('line-up tone keys PTT and sends audio', tone.mid.line === true && tone.mid.nonzero >= 10 && tone.mid.peak > 0.1,
      `line=${tone.mid.line}, chunks=${tone.mid.chunks}, nonzero=${tone.mid.nonzero}, peak=${tone.mid.peak.toFixed(3)}`);
    check('line-up tone reports TX and updates the meter',
      tone.mid.chip === 'TX tone' && parseFloat(tone.mid.meter) > 0 && tone.mid.db.endsWith('dBFS'),
      `chip=${tone.mid.chip}, meter=${tone.mid.meter}, db=${tone.mid.db}`);
    check('TX worklet renders audio into the output graph',
      tone.mid.info.ctxState === 'running' && tone.mid.info.player && tone.mid.info.txGraphPeak > 0.05,
      `ctx=${tone.mid.info.ctxState}, peak=${tone.mid.info.txGraphPeak.toFixed(3)}, sink=${tone.mid.info.ctxSink}, stats=${JSON.stringify(tone.mid.stats)}`);
    check('line-up tone drops PTT and the meter afterwards',
      tone.after.line === false && tone.after.calls === 2 && tone.after.chip === 'TX idle'
        && parseFloat(tone.after.meter) === 0,
      `line=${tone.after.line}, calls=${tone.after.calls}, chip=${tone.after.chip}, meter=${tone.after.meter}`);

    await b.waitFor(`(() => {
      const st = JSON.parse(window.difem.state.engine.status());
      return st.detected === 'DMR' && st.framesOk > 0 && window.difem.state.voiceCount > 0;
    })()`, 20000, 'AUTO sync + decoded voice');
    let st = await b.status();
    check('live RX sync and decoded DMR voice', st.detected === 'DMR' && st.framesOk > 0 && st.voice > 0,
      `detected ${st.detected}, ${st.framesOk} frames, ${st.voice} voice`);
    const mon = await b.eval(`(async () => {
      const st = window.difem.state;
      const fed = st.monStarted || st.monPending.length > 0;
      const tone = new Float32Array(960);
      for (let i = 0; i < tone.length; i++) tone[i] = 0.2 * Math.sin(2 * Math.PI * 1000 * i / 48000);
      st.monitor.port.postMessage({ type: 'pcm', pcm: tone });
      let peak = 0;
      for (let i = 0; i < 30 && peak < 0.05; i++) {
        await new Promise(r => setTimeout(r, 50));
        peak = Math.max(peak, window.difem.audioInfo().monitorPeak);
      }
      return { fed, pending: st.monPending.length, peak, state: window.difem.audioInfo().monitorState,
        voice: st.voiceCount };
    })()`);
    check('decoded RX voice is fed to the monitor worklet', mon.fed && mon.voice > 0,
      `fed=${mon.fed}, pending=${mon.pending}, voice=${mon.voice}`);
    check('monitor worklet renders audio into its output graph', mon.state === 'running' && mon.peak > 0.05,
      JSON.stringify(mon));

    await b.eval(`(() => {
      const p = window.difem.state.player;
      if (!p) return 'no player';
      window.__txProbe = { chunks: 0, nonzero: 0, peak: 0 };
      const orig = p.port.postMessage.bind(p.port);
      p.port.postMessage = (m) => {
        if (m && m.type === 'pcm' && m.pcm) {
          let pk = 0;
          for (let i = 0; i < m.pcm.length; i++) {
            const a = Math.abs(m.pcm[i]);
            if (a > pk) pk = a;
          }
          window.__txProbe.chunks++;
          if (pk > 1e-4) window.__txProbe.nonzero++;
          if (pk > window.__txProbe.peak) window.__txProbe.peak = pk;
        }
        return orig(m);
      };
      return 'installed';
    })()`);
    await b.ptt('pointerdown');
    await delay(800);
    st = await b.status();
    check('AUTO PTT uses detected mode', st.txKeyed && st.overMode === 'dmr', `overMode=${st.overMode}`);
    const tx = await b.eval('window.__txProbe');
    check('TX player receives modulated audio', tx && tx.chunks >= 10 && tx.nonzero >= 10 && tx.peak > 0.01,
      `chunks=${tx && tx.chunks}, nonzero=${tx && tx.nonzero}, peak=${tx && tx.peak.toFixed(3)}`);
    const micFrames = await b.eval('window.difem.state.micFrames');
    check('operator microphone feeds the voice encoder', micFrames > 0, `${micFrames} mic frames`);
    await b.ptt('pointerup');
    await delay(1200);
    st = await b.status();
    check('AUTO PTT releases the engine', !st.keyed && !st.txKeyed && st.txIdle,
      `keyed=${st.keyed}, txKeyed=${st.txKeyed}, txIdle=${st.txIdle}`);

    await b.eval("document.querySelector('.mode-tab[data-mode=\"dmr\"]').click()");
    const overs = [];
    for (let i = 0; i < 2; i++) {
      await b.ptt('pointerdown');
      await delay(800);
      overs.push(await b.status());
      await b.ptt('pointerup');
      await delay(1200);
      overs.push(await b.status());
    }
    check('two consecutive DMR overs key', overs[0].txKeyed && overs[2].txKeyed,
      `over1=${overs[0].txKeyed}, over2=${overs[2].txKeyed}`);
    check('every over leaves tx unkeyed and idle',
      overs.filter((_, i) => i % 2 === 1).every(s => !s.txKeyed && s.txIdle && !s.keyed),
      overs.filter((_, i) => i % 2 === 1).map(s => `keyed=${s.keyed}/txKeyed=${s.txKeyed}`).join(', '));

    await b.ptt('pointerdown');
    await delay(500);
    await b.eval(`(() => {
      if (document.activeElement) document.activeElement.blur();
      const opts = { code: 'Space', bubbles: true, cancelable: true };
      window.dispatchEvent(new KeyboardEvent('keydown', opts));
      window.dispatchEvent(new KeyboardEvent('keyup', opts));
    })()`);
    await delay(300);
    const mixed = await b.status();
    await b.ptt('pointerup');
    await delay(1200);
    check('Space does not release a mouse-held PTT', mixed.keyed && mixed.txKeyed,
      `keyed=${mixed.keyed}, txKeyed=${mixed.txKeyed}`);

    await b.ptt('pointerdown');
    await delay(40);
    await b.ptt('pointerup');
    await delay(2000);
    st = await b.status();
    check('quick tap ends fully unkeyed', !st.keyed && !st.txKeyed && st.txIdle,
      `keyed=${st.keyed}, txKeyed=${st.txKeyed}, txIdle=${st.txIdle}`);

    const space = await b.eval(`(async () => {
      const apply = document.querySelector('#apply-config');
      apply.focus();
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 350));
      const keyed = window.difem.state.keyed;
      window.dispatchEvent(new KeyboardEvent('keyup', { code: 'Space', bubbles: true, cancelable: true }));
      return { keyed, active: document.activeElement.id };
    })()`);
    check('Space on a focused button does not key PTT', space.keyed === false, `focus=${space.active}`);

    await b.eval("document.querySelector('.mode-tab[data-mode=\"p25\"]').click()");
    await b.eval(`(() => {
      const s = document.querySelector('#p25-source');
      s.value = 'silence';
      s.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await b.ptt('pointerdown');
    await delay(700);
    st = await b.status();
    const p25Keyed = st.txKeyed;
    await b.ptt('pointerup');
    await delay(1200);
    st = await b.status();
    check('P25 silence source keys without errors', p25Keyed && !st.txKeyed && st.txIdle,
      `keyed=${p25Keyed}, after: txKeyed=${st.txKeyed}, txIdle=${st.txIdle}`);

    const independent = await b.eval(`(async () => {
      const opts = id => document.getElementById(id).options;
      if (opts('radio-input').length < 4 || opts('radio-output').length < 4
          || opts('mic-input').length < 4 || opts('monitor-output').length < 3) {
        return { skipped: true };
      }
      const choose = async (id, idx) => {
        const s = document.getElementById(id);
        s.value = s.options[idx].value;
        s.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise(r => setTimeout(r, 300));
      };
      await choose('radio-input', 2);
      await choose('radio-output', 3);
      await choose('mic-input', 3);
      await choose('monitor-output', 1);
      const st = window.difem.state;
      return {
        values: {
          radioIn: document.getElementById('radio-input').value,
          radioOut: document.getElementById('radio-output').value,
          micIn: document.getElementById('mic-input').value,
          monitor: document.getElementById('monitor-output').value,
        },
        settings: {
          radioIn: st.settings.radioInput, radioOut: st.settings.radioOutput,
          micIn: st.settings.micInput, monitor: st.settings.monitorOutput,
        },
        tracks: {
          radio: st.radioAudio.stream.getAudioTracks()[0].getSettings().deviceId,
          mic: st.micAudio.stream.getAudioTracks()[0].getSettings().deviceId,
        },
        sinks: { radio: st.ctx.sinkId, monitor: st.monCtx.sinkId },
      };
    })()`);
    check('radio input/output and operator mic/speaker select independently',
      independent.skipped || (independent.values.radioIn === independent.settings.radioIn
        && independent.values.radioOut === independent.settings.radioOut
        && independent.values.micIn === independent.settings.micIn
        && independent.values.monitor === independent.settings.monitor
        && independent.values.radioIn !== independent.values.micIn
        && independent.values.radioOut !== independent.values.monitor
        && independent.tracks.radio === independent.values.radioIn
        && independent.tracks.mic === independent.values.micIn
        && independent.sinks.radio === independent.values.radioOut),
      JSON.stringify(independent));

    await b.eval(`localStorage.setItem('difem.settings.v1', JSON.stringify({ radioInput: 'no-such-device' }))`);
    await b.eval('location.reload()');
    await b.waitFor("document.body?.dataset.engine === 'ready'", 30000, 'reload');
    await b.eval("document.querySelector('#audio-start').click()");
    await b.waitFor("document.querySelector('#audio-state').textContent.includes('Audio running')", 10000, 'fallback audio');
    const fallbackLog = await b.eval("[...document.querySelectorAll('#log > div')].map(d => d.textContent).join(String.fromCharCode(10))");
    check('missing saved input falls back to default', fallbackLog.includes('using default'),
      fallbackLog.split('\n').filter(l => l.includes('using default')).join(' | '));

    check('no console errors on the live path', b.errors.length === 0, b.errors.slice(0, 3).join(' | '));
  } finally {
    await b.close();
  }
}

async function testSourcePage() {
  console.log('\n== source page over HTTP');
  const server = spawn('python3', [path.join(ROOT, 'scripts', 'serve-web.py'), '--port', '0'],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  server.stdout.on('data', (d) => { output += d.toString(); });
  server.stderr.on('data', () => {});
  try {
    let url = null;
    for (let i = 0; i < 100; i++) {
      const m = output.match(/http:\/\/[^\s]+/);
      if (m) { url = m[0]; break; }
      await delay(50);
    }
    if (!url) throw new Error('serve-web.py did not start');
    const b = await Browser.launch(url + '?mode=dmr');
    try {
      await b.waitFor("document.body?.dataset.engine === 'ready'", 30000, 'source page engine');
      const styles = await b.eval(`(() => ({
        sheets: document.styleSheets.length,
        rules: [...document.styleSheets].reduce((n, s) => { try { return n + s.cssRules.length; } catch (_) { return n; } }, 0),
        radius: getComputedStyle(document.querySelector('.panel')).borderRadius,
      }))()`);
      check('source page loads style.css', styles.rules > 40 && styles.radius === '14px',
        `${styles.sheets} sheet(s), ${styles.rules} rules`);
      check('source page loads pkg/dv8.js + wasm',
        (await b.eval("document.querySelector('#engine-state').textContent")).includes('engine loaded'));
      check('source page has no console errors', b.errors.length === 0, b.errors.slice(0, 3).join(' | '));
    } finally {
      await b.close();
    }
  } finally {
    server.kill('SIGTERM');
    await delay(200);
    server.kill('SIGKILL');
  }
}

// ---------------------------------------------------------------- main
async function main() {
  if (!fs.existsSync(DIST)) throw new Error('dist/difem.html is missing; run scripts/build-web.sh');
  // A real discriminator capture can replace the synthetic source:
  //   DIFEM_TEST_WAV=/path/to/capture.wav node scripts/test-web.mjs
  const external = process.env.DIFEM_TEST_WAV;
  const wav = external ? path.resolve(external) : path.join(TMP, 'dmr-48k.wav');
  if (!external) await generateDmrWav(wav);
  await testOfflinePage();
  await testLiveCapture(wav);
  await testSourcePage();
  console.log(`\n${failures === 0 ? 'OK' : 'FAILED'}: ${failures} failure(s)`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((e) => {
  console.error('test error:', e.message);
  process.exitCode = 1;
}).finally(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
});

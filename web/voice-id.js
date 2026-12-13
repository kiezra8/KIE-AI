/* Voice ID that runs entirely on the device (phone or PC browser), no server needed.
   Same model as the PC version (WeSpeaker ResNet34, 256-dim voice "fingerprint"), run with
   onnxruntime-web. Audio features are Kaldi-style 80-bin log-mel filterbanks, like sherpa-onnx. */
(() => {
  const ORT_VER = '1.20.1';
  const ORT_BASE = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VER}/dist/`;
  const MODEL_PARTS = ['models/speaker.onnx.part1', 'models/speaker.onnx.part2'];
  const SR = 16000, FRAME = 400, SHIFT = 160, NFFT = 512, BINS = 80;

  // ---------- Kaldi fbank ----------
  const mel = (f) => 1127 * Math.log(1 + f / 700);
  const povey = new Float32Array(FRAME).map((_, i) => Math.pow(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FRAME - 1)), 0.85));
  const bankCache = {};
  function melBanks(hiHz) {
    if (bankCache[hiHz]) return bankCache[hiHz];
    const lo = mel(20), hi = mel(hiHz), d = (hi - lo) / (BINS + 1), banks = [];
    for (let b = 0; b < BINS; b++) {
      const l = lo + b * d, c = l + d, r = c + d, w = new Float32Array(NFFT / 2);
      for (let i = 0; i < NFFT / 2; i++) {
        const m = mel((SR / NFFT) * i);
        if (m > l && m < r) w[i] = m <= c ? (m - l) / (c - l) : (r - m) / (r - c);
      }
      banks.push(w);
    }
    return (bankCache[hiHz] = banks);
  }

  function fft(re, im) {                      // in-place radix-2
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = (-2 * Math.PI) / len, wr = Math.cos(ang), wi = Math.sin(ang);
      for (let i = 0; i < n; i += len) {
        let cr = 1, ci = 0;
        for (let k = 0; k < len / 2; k++) {
          const a = i + k, b = a + len / 2;
          const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
          re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
          const ncr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = ncr;
        }
      }
    }
  }

  function fbank(samples) {                   // samples: Float32 in [-1, 1] at 16 kHz
    // Matches sherpa-onnx exactly (verified: cosine 1.000 vs the PC version): Povey window, 20–7600 Hz,
    // no edge snipping (reflected padding), per-utterance mean normalisation.
    const O = { cmn: true, scale: 32768, snip: false, dc: true, hi: 7600 };
    const N = samples.length;
    const T = O.snip ? (N < FRAME ? 0 : 1 + Math.floor((N - FRAME) / SHIFT)) : Math.floor((N + SHIFT / 2) / SHIFT);
    const banks = melBanks(O.hi);
    const at = (k) => (k < 0 ? samples[-k - 1] : k >= N ? samples[2 * N - 1 - k] : samples[k]);
    const out = new Float32Array(T * BINS);
    const re = new Float64Array(NFFT), im = new Float64Array(NFFT), frame = new Float64Array(FRAME);
    for (let t = 0; t < T; t++) {
      let mean = 0;
      for (let i = 0; i < FRAME; i++) { frame[i] = (O.snip ? samples[t * SHIFT + i] : at(t * SHIFT + SHIFT / 2 - FRAME / 2 + i)) * O.scale; mean += frame[i]; }
      mean /= FRAME;
      if (O.dc) for (let i = 0; i < FRAME; i++) frame[i] -= mean;
      for (let i = FRAME - 1; i > 0; i--) frame[i] -= 0.97 * frame[i - 1];
      frame[0] -= 0.97 * frame[0];
      re.fill(0); im.fill(0);
      for (let i = 0; i < FRAME; i++) re[i] = frame[i] * povey[i];
      fft(re, im);
      for (let b = 0; b < BINS; b++) {
        const w = banks[b]; let e = 0;
        for (let i = 0; i < NFFT / 2; i++) if (w[i]) e += w[i] * (re[i] * re[i] + im[i] * im[i]);
        out[t * BINS + b] = Math.log(Math.max(e, 1.1920929e-7));
      }
    }
    if (O.cmn) for (let b = 0; b < BINS; b++) {          // subtract the mean over time (per bin)
      let m = 0;
      for (let t = 0; t < T; t++) m += out[t * BINS + b];
      m /= T || 1;
      for (let t = 0; t < T; t++) out[t * BINS + b] -= m;
    }
    return { data: out, frames: T };
  }

  // ---------- model ----------
  let sessionP = null;
  async function cachedFetch(url) {
    const cache = 'caches' in window ? await caches.open('kie-models') : null;
    let r = cache && await cache.match(url);
    if (!r) {
      r = await fetch(url);
      if (!r.ok) throw new Error(`Couldn't download the voice model (${r.status})`);
      if (cache) await cache.put(url, r.clone());
    }
    return new Uint8Array(await r.arrayBuffer());
  }
  async function session() {
    if (!sessionP) sessionP = (async () => {
      const ort = await import(ORT_BASE + 'ort.wasm.min.mjs');
      ort.env.wasm.wasmPaths = ORT_BASE;
      ort.env.wasm.numThreads = 1;
      const parts = await Promise.all(MODEL_PARTS.map(cachedFetch));
      const model = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let off = 0; for (const p of parts) { model.set(p, off); off += p.length; }
      const s = await ort.InferenceSession.create(model, { executionProviders: ['wasm'] });
      return { ort, s };
    })().catch((e) => { sessionP = null; throw e; });
    return sessionP;
  }

  function wavToSamples(buf) {                 // 16-bit PCM WAV → Float32 mono
    const v = new DataView(buf);
    let off = 12, fmt = null, data = null;
    while (off + 8 <= v.byteLength) {
      const id = String.fromCharCode(v.getUint8(off), v.getUint8(off + 1), v.getUint8(off + 2), v.getUint8(off + 3));
      const size = v.getUint32(off + 4, true);
      if (id === 'fmt ') fmt = { ch: v.getUint16(off + 10, true), rate: v.getUint32(off + 12, true), bits: v.getUint16(off + 22, true) };
      if (id === 'data') data = { start: off + 8, size: Math.min(size, v.byteLength - off - 8) };
      off += 8 + size + (size % 2);
    }
    if (!fmt || !data || fmt.bits !== 16) throw new Error('Expected 16-bit WAV audio');
    const n = Math.floor(data.size / 2 / fmt.ch), out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let c = 0; c < fmt.ch; c++) s += v.getInt16(data.start + (i * fmt.ch + c) * 2, true);
      out[i] = s / fmt.ch / 32768;
    }
    if (fmt.rate !== SR) throw new Error('Expected 16 kHz audio');
    return out;
  }

  async function embed(wav) {
    const samples = wav instanceof Float32Array ? wav : wavToSamples(await wav.arrayBuffer());
    if (samples.length < SR * 0.8) throw new Error('Recording too short. Speak for at least 1 second.');
    const { ort, s } = await session();
    const { data, frames } = fbank(samples);
    const feeds = { [s.inputNames[0]]: new ort.Tensor('float32', data, [1, frames, BINS]) };
    const res = await s.run(feeds);
    const v = Float32Array.from(res[s.outputNames[0]].data);
    const norm = Math.hypot(...v) || 1;
    return v.map((x) => x / norm);
  }

  // ---------- enrolment & verification (stored on this device) ----------
  const KEY = 'kie_voiceprint', SKEY = 'kie_voice_settings';
  const samples = () => JSON.parse(localStorage.getItem(KEY) || '[]');
  const settings = () => ({ lock: false, threshold: 0.5, ...JSON.parse(localStorage.getItem(SKEY) || '{}') });
  function saveSettings(lock, threshold) {
    const s = settings();
    if (lock != null) s.lock = !!lock;
    if (threshold != null) s.threshold = Math.min(0.95, Math.max(0.1, +threshold));
    localStorage.setItem(SKEY, JSON.stringify(s));
    return s;
  }
  async function enroll(wav) {
    const list = samples();
    list.push(Array.from(await embed(wav), (x) => +x.toFixed(5)));
    localStorage.setItem(KEY, JSON.stringify(list.slice(-10)));
    return Math.min(list.length, 10);
  }
  async function verify(wav) {
    const list = samples();
    if (!list.length) throw new Error('No voice enrolled yet');
    const ref = new Float32Array(list[0].length);
    for (const e of list) e.forEach((x, i) => (ref[i] += x));
    const n = Math.hypot(...ref) || 1;
    const e = await embed(wav);
    return e.reduce((s, x, i) => s + x * (ref[i] / n), 0);
  }
  function reset() { localStorage.removeItem(KEY); saveSettings(false, null); }

  window.KIEVoiceID = { fbank, embed, enroll, verify, samples, settings, saveSettings, reset, preload: () => session() };
})();

/* Audio helpers: microphone capture → 16 kHz WAV, voice-activity detection, text-to-speech. */
(() => {
  const TARGET_RATE = 16000;

  function downsample(chunks, rate) {
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const input = new Float32Array(total);
    let off = 0;
    for (const c of chunks) { input.set(c, off); off += c.length; }
    if (rate === TARGET_RATE) return input;
    const ratio = rate / TARGET_RATE;
    const out = new Float32Array(Math.floor(total / ratio));
    for (let i = 0; i < out.length; i++) {
      const start = Math.floor(i * ratio), end = Math.min(total, Math.floor((i + 1) * ratio));
      let sum = 0;
      for (let j = start; j < end; j++) sum += input[j];
      out[i] = sum / Math.max(1, end - start);
    }
    return out;
  }

  function encodeWav(samples) {
    const buf = new ArrayBuffer(44 + samples.length * 2);
    const v = new DataView(buf);
    const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); str(8, 'WAVE');
    str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, TARGET_RATE, true); v.setUint32(28, TARGET_RATE * 2, true);
    v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    str(36, 'data'); v.setUint32(40, samples.length * 2, true);
    for (let i = 0; i < samples.length; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return new Blob([buf], { type: 'audio/wav' });
  }

  const rms = (a) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * a[i]; return Math.sqrt(s / a.length); };

  class Mic {
    async open(onChunk) {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error(window.isSecureContext ? 'This browser has no microphone support'
          : 'Microphone needs HTTPS. Open KIE with the https:// address.');
      }
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
      this.ctx = new (window.AudioContext || window.webkitAudioContext)();
      if (this.ctx.state === 'suspended') await this.ctx.resume();
      this.rate = this.ctx.sampleRate;
      this.src = this.ctx.createMediaStreamSource(this.stream);
      this.proc = this.ctx.createScriptProcessor(4096, 1, 1);
      this.proc.onaudioprocess = (e) => onChunk(new Float32Array(e.inputBuffer.getChannelData(0)));
      this.src.connect(this.proc);
      this.proc.connect(this.ctx.destination); // outputs silence; needed for processing to run
    }
    close() {
      try { this.proc && (this.proc.onaudioprocess = null, this.proc.disconnect()); } catch {}
      try { this.src && this.src.disconnect(); } catch {}
      this.stream?.getTracks().forEach((t) => t.stop());
      this.ctx?.close().catch(() => {});
      this.proc = this.src = this.stream = this.ctx = null;
    }
  }

  /* Push-to-talk / fixed-length recorder. */
  class Recorder {
    async start(maxSeconds = 30, onLevel) {
      this.chunks = [];
      this.mic = new Mic();
      await this.mic.open((c) => { this.chunks.push(c); onLevel && onLevel(rms(c)); });
      this.timer = setTimeout(() => this.onAutoStop && this.onAutoStop(), maxSeconds * 1000);
    }
    stop() {
      clearTimeout(this.timer);
      const rate = this.mic?.rate || 48000;
      this.mic?.close();
      const wav = encodeWav(downsample(this.chunks || [], rate));
      this.chunks = [];
      return wav;
    }
    cancel() { clearTimeout(this.timer); this.mic?.close(); this.chunks = []; }
  }

  /* Hands-free: keeps the mic open and emits one WAV per spoken utterance. */
  class Listener {
    constructor({ onUtterance, onState }) {
      this.onUtterance = onUtterance; this.onState = onState || (() => {});
      this.paused = false;
    }
    async start() {
      this.mic = new Mic();
      this.floor = 0.004; this.speaking = false; this.buf = []; this.pre = []; this.silent = 0; this.voiced = 0;
      await this.mic.open((c) => this.feed(c));
      this.chunkSec = 4096 / this.mic.rate;
      this.onState('idle');
    }
    feed(c) {
      if (this.paused) { if (this.speaking) this.reset(); return; }
      const level = rms(c);
      const thresh = Math.max(0.012, this.floor * 3.2);
      if (!this.speaking) {
        this.floor = this.floor * 0.95 + level * 0.05;
        this.pre.push(c); if (this.pre.length > 4) this.pre.shift();
        if (level > thresh) {
          this.speaking = true; this.buf = [...this.pre]; this.silent = 0; this.voiced = 1;
          this.onState('hearing');
        }
        return;
      }
      this.buf.push(c);
      if (level > thresh * 0.7) { this.silent = 0; this.voiced++; } else this.silent++;
      const dur = this.buf.length * this.chunkSec;
      if (this.silent * this.chunkSec > 0.9 || dur > 20) {
        const enough = this.voiced * this.chunkSec > 0.35;
        const wav = enough ? encodeWav(downsample(this.buf, this.mic.rate)) : null;
        this.reset();
        if (wav) this.onUtterance(wav);
      }
    }
    reset() { this.speaking = false; this.buf = []; this.pre = []; this.silent = 0; this.voiced = 0; this.onState('idle'); }
    stop() { this.mic?.close(); this.mic = null; }
  }

  /* Text-to-speech using the browser's free built-in voices. */
  const TTS = {
    speaking: false,
    onchange: null,
    voices() { return window.speechSynthesis ? speechSynthesis.getVoices() : []; },
    clean(text) {
      return text.replace(/```[\s\S]*?```/g, ' (code omitted) ').replace(/`([^`]+)`/g, '$1')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/^#+\s*/gm, '').replace(/[*_~>|]/g, '').replace(/^\s*[-•]\s+/gm, '')
        .replace(/https?:\/\/\S+/g, 'link').replace(/\s+/g, ' ').trim();
    },
    speak(text, { voice, rate } = {}) {
      if (window.KIEAndroid) {               // KIE Android app: use the phone's own text-to-speech
        this.stop();
        const clean = this.clean(text);
        if (!clean) return Promise.resolve();
        this.set(true);
        return new Promise((resolve) => {
          window.KIEAndroidEvents = Object.assign(window.KIEAndroidEvents || {}, { ttsDone: () => { this.set(false); resolve(); } });
          window.KIEAndroid.speak(clean, rate || 1);
        });
      }
      if (!window.speechSynthesis) return Promise.resolve();
      this.stop();
      const parts = this.clean(text).match(/[^.!?\n]+[.!?]*/g) || [];
      if (!parts.length) return Promise.resolve();
      const v = this.voices().find((x) => x.voiceURI === voice);
      this.set(true);
      return new Promise((resolve) => {
        parts.forEach((p, i) => {
          const u = new SpeechSynthesisUtterance(p.trim());
          if (v) u.voice = v;
          u.rate = rate || 1;
          if (i === parts.length - 1) u.onend = u.onerror = () => { this.set(false); resolve(); };
          speechSynthesis.speak(u);
        });
      });
    },
    stop() { if (window.KIEAndroid) window.KIEAndroid.stopSpeaking(); else if (window.speechSynthesis) speechSynthesis.cancel(); this.set(false); },
    set(on) { this.speaking = on; this.onchange && this.onchange(on); },
  };

  window.KIEAudio = { Recorder, Listener, TTS };
})();

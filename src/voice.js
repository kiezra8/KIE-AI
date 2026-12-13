// Voice: microphone recording with speech detection, and speaking answers out loud.
import { speech } from './api.js';

/* ---------------- microphone ---------------- */

const MIME = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus']
  .find((t) => window.MediaRecorder?.isTypeSupported?.(t)) || '';

export function micError(e) {
  if (e?.name === 'NotAllowedError') return 'Microphone blocked. Allow it in your browser settings (🔒 next to the address) and try again.';
  if (e?.name === 'NotFoundError') return 'No microphone found.';
  if (!window.isSecureContext) return 'The microphone only works on https:// addresses.';
  return 'Could not start the microphone: ' + (e?.message || e);
}

/** An open microphone with a live loudness level (0..1). */
export class Mic {
  async open() {
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    const src = this.ctx.createMediaStreamSource(this.stream);
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 1024;
    src.connect(this.analyser);
    this.buf = new Float32Array(this.analyser.fftSize);
    return this;
  }
  level() {
    this.analyser.getFloatTimeDomainData(this.buf);
    let s = 0; for (const x of this.buf) s += x * x;
    return Math.sqrt(s / this.buf.length);
  }
  record() {
    const rec = new MediaRecorder(this.stream, MIME ? { mimeType: MIME } : undefined);
    const parts = [];
    rec.ondataavailable = (e) => e.data.size && parts.push(e.data);
    const done = new Promise((r) => { rec.onstop = () => r(new Blob(parts, { type: rec.mimeType || MIME || 'audio/webm' })); });
    rec.start(250);
    return { stop: () => { if (rec.state !== 'inactive') rec.stop(); return done; } };
  }
  close() {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.ctx?.close().catch(() => {});
  }
}

/**
 * Listens for one spoken turn: waits for speech, then for a pause, and returns the recording
 * (or null if cancelled). onLevel(0..1) drives the animation; onSpeech() fires when you start talking.
 */
export function listenOnce(mic, { onLevel, onSpeech, signal, silenceMs = 1000 }) {
  return new Promise((resolve) => {
    const rec = mic.record();
    const t0 = Date.now();
    let floor = 0.01, samples = 0, speaking = false, speechStart = 0, loudFor = 0, lastLoud = 0;
    const finish = async (keep) => {
      clearInterval(timer); signal?.removeEventListener('abort', onAbort);
      const blob = await rec.stop();
      resolve(keep ? blob : null);
    };
    const onAbort = () => finish(false);
    signal?.addEventListener('abort', onAbort);
    const timer = setInterval(() => {
      const lvl = mic.level();
      onLevel?.(Math.min(1, lvl * 12));
      const now = Date.now();
      if (now - t0 < 400) { floor = (floor * samples + lvl) / ++samples; return; } // measure background noise
      const threshold = Math.max(0.012, floor * 2.5);
      if (lvl > threshold) {
        loudFor += 50; lastLoud = now;
        if (!speaking && loudFor >= 150) { speaking = true; speechStart = now; onSpeech?.(); }
      } else {
        loudFor = Math.max(0, loudFor - 50);
        if (!speaking) floor = floor * 0.98 + lvl * 0.02; // keep adapting to the room
      }
      if (speaking && now - lastLoud > silenceMs) finish(now - speechStart > 400);
      if (speaking && now - speechStart > 60000) finish(true);
    }, 50);
  });
}

/* ---------------- speaking ---------------- */

// Turn Markdown into something pleasant to hear.
export function speakable(t) {
  return t
    .replace(/```[\s\S]*?(```|$)/g, ' (code is shown in the chat) ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/[*_~#>|]+/g, '')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

let deviceVoice;
function pickDeviceVoice() {
  if (deviceVoice !== undefined) return deviceVoice;
  const voices = speechSynthesis.getVoices();
  const lang = navigator.language || 'en-US';
  deviceVoice = voices.find((v) => v.lang === lang && /natural|neural|google/i.test(v.name))
    || voices.find((v) => v.lang.startsWith(lang.slice(0, 2)) && /natural|neural|google/i.test(v.name))
    || voices.find((v) => v.lang.startsWith(lang.slice(0, 2))) || null;
  if (!voices.length) deviceVoice = undefined; // not loaded yet: try again next time
  return deviceVoice || null;
}
if (window.speechSynthesis) speechSynthesis.onvoiceschanged = () => { deviceVoice = undefined; };

function speakOnDevice(text, signal) {
  return new Promise((resolve) => {
    if (!window.speechSynthesis || signal?.aborted) return resolve();
    const u = new SpeechSynthesisUtterance(text);
    const v = pickDeviceVoice(); if (v) u.voice = v;
    u.rate = 1.05;
    u.onend = u.onerror = () => resolve();
    signal?.addEventListener('abort', () => { speechSynthesis.cancel(); resolve(); });
    speechSynthesis.speak(u);
  });
}

let cloudVoiceOff = 0; // after a quota error, use the device voice for a while

/**
 * Speaks a streaming answer: call feed(textSoFar) as it arrives and end() when complete.
 * It starts talking after the first sentence and prepares the next parts while speaking.
 */
export class Speaker {
  constructor({ style = 'natural', voice = 'Kore', onStart, onDone } = {}) {
    this.natural = style === 'natural';
    this.voice = voice;
    this.onStart = onStart; this.onDone = onDone;
    this.ctrl = new AbortController();
    this.queue = []; this.taken = 0; this.ended = false; this.playing = false; this.started = false;
    this.audio = Speaker.audio ||= new Audio();
  }

  // Call during a tap, so phones allow playing sound later.
  static unlock() {
    const a = (Speaker.audio ||= new Audio());
    a.src = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=';
    a.play().catch(() => {});
    if (window.speechSynthesis) speechSynthesis.speak(new SpeechSynthesisUtterance(''));
  }

  feed(text) {
    if (this.ctrl.signal.aborted) return;
    let rest = text.slice(this.taken);
    // Wait for whole sentences. The first part is short so speaking starts quickly.
    const min = this.queue.length === 0 && !this.started ? 12 : this.natural ? 160 : 1;
    for (;;) {
      const m = rest.match(/^[\s\S]*?([.!?…:;](?=\s)|\n)/);
      if (!m) break;
      let cut = m[0].length;
      // grow the chunk with more complete sentences up to the size we want
      while (cut < min) {
        const more = rest.slice(cut).match(/^[\s\S]*?([.!?…:;](?=\s)|\n)/);
        if (!more) break;
        cut += more[0].length;
      }
      if (cut < min && !this.ended) break;
      this.push(rest.slice(0, cut));
      this.taken += cut; rest = rest.slice(cut);
    }
  }

  end(text) {
    this.ended = true;
    if (text != null) this.feed(text);
    const rest = (text ?? '').slice(this.taken);
    if (rest.trim()) this.push(rest);
    this.taken = (text ?? '').length;
    this.queue.push(null); // end marker
    this.pump();
  }

  push(raw) {
    const text = speakable(raw);
    if (!text) return;
    const item = { text };
    if (this.natural && Date.now() > cloudVoiceOff) {
      item.audio = speech(text, this.voice, this.ctrl.signal).catch((e) => {
        if (/429|quota|limit|exhaust/i.test(e.message)) cloudVoiceOff = Date.now() + 10 * 60 * 1000;
        return null;
      });
    }
    this.queue.push(item);
    this.pump();
  }

  async pump() {
    if (this.playing) return;
    this.playing = true;
    const signal = this.ctrl.signal;
    while (this.queue.length && !signal.aborted) {
      const item = this.queue.shift();
      if (item === null) { this.finish(); break; }
      const blob = item.audio ? await item.audio : null;
      if (signal.aborted) break;
      if (!this.started) { this.started = true; this.onStart?.(); }
      if (blob && blob.size > 100) await this.playBlob(blob, signal);
      else await speakOnDevice(item.text, signal);
    }
    this.playing = false;
  }

  playBlob(blob, signal) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(blob);
      const a = this.audio;
      const done = () => { a.onended = a.onerror = null; URL.revokeObjectURL(url); resolve(); };
      a.onended = a.onerror = done;
      signal.addEventListener('abort', () => { a.pause(); done(); }, { once: true });
      a.src = url;
      a.play().catch(done);
    });
  }

  finish() { if (!this.finished) { this.finished = true; this.onDone?.(); } }

  stop() {
    this.ctrl.abort();
    this.audio.pause();
    if (window.speechSynthesis) speechSynthesis.cancel();
    this.queue = [];
    this.finish();
  }
}

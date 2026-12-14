// Builds each frame of an edited video: filters → background replacement → captions (even *behind* the
// person) → stickers & text. Also makes the little caption sounds. Everything runs on the device.
import { FxRenderer } from './videoFx.js';
import { timeline, drawCamera, drawBars, drawFinish } from './videoLook.js';

/* ---------------- person cut-out (for backgrounds and "behind" captions) ---------------- */

const MP = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';
const MODEL = 'https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite';
let segP;
/** Loads the small "find the person" AI model (about 250 KB, downloaded once and cached). */
export function loadSegmenter() {
  segP ??= (async () => {
    const { FilesetResolver, ImageSegmenter } = await import(/* @vite-ignore */ `${MP}/vision_bundle.mjs`);
    const files = await FilesetResolver.forVisionTasks(`${MP}/wasm`);
    const make = (delegate) => ImageSegmenter.createFromOptions(files, {
      baseOptions: { modelAssetPath: MODEL, delegate }, runningMode: 'VIDEO', outputConfidenceMasks: true, outputCategoryMask: false,
    });
    try { return await make('GPU'); } catch { return make('CPU'); }
  })().catch((e) => { segP = null; throw new Error("Couldn't load the background tool. Check your internet and try again."); });
  return segP;
}

/* ---------------- captions ---------------- */

export const CAPTION_STYLES = [
  { id: 'classic', name: 'Classic' },
  { id: 'pop', name: 'Pop' },
  { id: 'karaoke', name: 'Karaoke' },
  { id: 'behind', name: 'Behind me' },
];

/** Groups timed words into short caption chunks (up to 3 words, TikTok style). */
export function chunkWords(words, max = 3) {
  const out = [];
  let cur = null;
  for (const w of words) {
    if (!w.w) continue;
    if (!cur || cur.words.length >= max || w.s - cur.e > 0.6 || /[.!?]$/.test(cur.words[cur.words.length - 1].w)) {
      cur = { s: w.s, e: w.e, words: [] }; out.push(cur);
    }
    cur.words.push(w); cur.e = w.e;
  }
  return out.map((c) => ({ ...c, text: c.words.map((w) => w.w).join(' ') }));
}

const easeBack = (x) => { const c = 1.7; return 1 + (c + 1) * Math.pow(x - 1, 3) + c * Math.pow(x - 1, 2); };

function drawCaption(ctx, W, H, chunk, t, style) {
  const text = style === 'pop' || style === 'behind' ? chunk.text.toUpperCase() : chunk.text;
  const age = t - chunk.s;
  const scale = style === 'pop' || style === 'behind' ? 0.6 + 0.4 * easeBack(Math.min(1, age / 0.18)) : 1;
  const base = Math.min(W, H);
  const size = { classic: base * 0.06, pop: base * 0.09, karaoke: base * 0.07, behind: base * 0.2 }[style];
  const y = { classic: H * 0.86, pop: H * 0.72, karaoke: H * 0.84, behind: H * 0.36 }[style];
  ctx.save();
  ctx.translate(W / 2, y); ctx.scale(scale, scale);
  ctx.font = `900 ${size}px system-ui, -apple-system, "Segoe UI", Arial, sans-serif`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.lineJoin = 'round';
  // shrink to fit the width
  const maxW = W * 0.9, w = ctx.measureText(text).width;
  if (w > maxW) { const k = maxW / w; ctx.scale(k, k); }
  if (style === 'karaoke') {
    const parts = chunk.words.map((x) => x.w);
    const widths = parts.map((p) => ctx.measureText(p + ' ').width);
    let x = -widths.reduce((a, b) => a + b, 0) / 2;
    parts.forEach((p, i) => {
      const wd = widths[i], on = t >= chunk.words[i].s && t <= chunk.words[i].e + 0.05;
      if (on) { ctx.fillStyle = '#16a34a'; roundRect(ctx, x - size * 0.12, -size * 0.62, wd - size * 0.1, size * 1.24, size * 0.2); ctx.fill(); }
      ctx.lineWidth = size * 0.16; ctx.strokeStyle = 'rgba(0,0,0,.85)'; ctx.textAlign = 'left';
      ctx.strokeText(p, x, 0); ctx.fillStyle = '#fff'; ctx.fillText(p, x, 0);
      x += wd;
    });
  } else {
    ctx.lineWidth = size * (style === 'behind' ? 0.05 : 0.16);
    ctx.strokeStyle = style === 'behind' ? 'rgba(0,0,0,.25)' : 'rgba(0,0,0,.9)';
    ctx.fillStyle = style === 'pop' ? '#facc15' : '#ffffff';
    if (style === 'behind') { ctx.shadowColor = 'rgba(0,0,0,.35)'; ctx.shadowBlur = size * 0.15; }
    ctx.strokeText(text, 0, 0); ctx.fillText(text, 0, 0);
  }
  ctx.restore();
}
function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}

/* ---------------- stickers & text overlays ---------------- */

export const STICKERS = ['😂', '🔥', '❤️', '😍', '👍', '✨', '🎉', '💯', '😎', '🙏', '😭', '👀', '💚', '⭐', '🤯', '👑'];

export function drawOverlay(ctx, W, H, o) {
  const size = Math.min(W, H) * o.size;
  ctx.save();
  ctx.translate(o.x * W, o.y * H);
  ctx.font = `${o.type === 'text' ? '800 ' : ''}${size}px system-ui, -apple-system, "Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", Arial, sans-serif`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  if (o.type === 'text') {
    ctx.lineJoin = 'round'; ctx.lineWidth = size * 0.14; ctx.strokeStyle = 'rgba(0,0,0,.85)';
    ctx.strokeText(o.text, 0, 0); ctx.fillStyle = o.color || '#fff'; ctx.fillText(o.text, 0, 0);
  } else ctx.fillText(o.text, 0, 0);
  ctx.restore();
}

/** Finds the overlay under a point (0..1 coordinates), for dragging. */
export function hitOverlay(overlays, x, y, W, H) {
  for (let i = overlays.length - 1; i >= 0; i--) {
    const o = overlays[i], r = (Math.min(W, H) * o.size) / Math.min(W, H);
    const dx = (x - o.x) * W / Math.min(W, H), dy = (y - o.y) * H / Math.min(W, H);
    const halfW = o.type === 'text' ? r * Math.max(1, o.text.length * 0.3) : r * 0.6;
    if (Math.abs(dx) < halfW && Math.abs(dy) < r * 0.6) return o;
  }
  return null;
}

/* ---------------- sounds ---------------- */

export const SOUNDS = [{ id: 'none', name: 'None' }, { id: 'pop', name: 'Pop' }, { id: 'whoosh', name: 'Whoosh' }, { id: 'ding', name: 'Ding' }];

/** Plays a short sound effect (made on the fly, no files needed) into `dest`. */
export function playSfx(ac, dest, kind, at) {
  const t = at ?? ac.currentTime, g = ac.createGain();
  g.connect(dest);
  if (kind === 'pop') {
    const o = ac.createOscillator(); o.type = 'sine';
    o.frequency.setValueAtTime(950, t); o.frequency.exponentialRampToValueAtTime(260, t + 0.09);
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.6, t + 0.005); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.12);
    o.connect(g); o.start(t); o.stop(t + 0.13);
  } else if (kind === 'ding') {
    for (const [f, v] of [[1318, 0.35], [2637, 0.12]]) {
      const o = ac.createOscillator(); o.frequency.value = f; const gg = ac.createGain();
      gg.gain.setValueAtTime(v, t); gg.gain.exponentialRampToValueAtTime(0.0001, t + 0.7);
      o.connect(gg); gg.connect(g); o.start(t); o.stop(t + 0.72);
    }
    g.gain.value = 1;
  } else if (kind === 'whoosh') {
    const len = Math.floor(ac.sampleRate * 0.35), buf = ac.createBuffer(1, len, ac.sampleRate), d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.sin((Math.PI * i) / len);
    const src = ac.createBufferSource(); src.buffer = buf;
    const bp = ac.createBiquadFilter(); bp.type = 'bandpass'; bp.Q.value = 1.2;
    bp.frequency.setValueAtTime(400, t); bp.frequency.exponentialRampToValueAtTime(3500, t + 0.3);
    g.gain.value = 0.5; src.connect(bp); bp.connect(g); src.start(t);
  }
}

/* ---------------- the compositor ---------------- */

export const needsPerson = (p) => (p.bg && p.bg.type !== 'none') || (p.captions?.chunks?.length && p.captions.style === 'behind');

export class Compositor {
  constructor(W, H) {
    this.W = W; this.H = H;
    this.out = Object.assign(document.createElement('canvas'), { width: W, height: H });
    this.ctx = this.out.getContext('2d');
    this.ctx.imageSmoothingQuality = 'high';
    this.fxCanvas = Object.assign(document.createElement('canvas'), { width: W, height: H });
    this.fx = new FxRenderer(this.fxCanvas);
    this.person = Object.assign(document.createElement('canvas'), { width: W, height: H });
    this.pctx = this.person.getContext('2d');
    this.mask = document.createElement('canvas');
    this.mctx = this.mask.getContext('2d');
    this.tmp = Object.assign(document.createElement('canvas'), { width: W, height: H });
    this.tctx = this.tmp.getContext('2d');
    this.lastTs = 0;
  }

  async prepare(project) {
    if (needsPerson(project)) this.seg = await loadSegmenter();
    if (project.bg?.type === 'image' && project.bg.image && project.bg.image !== this.bgBlob) {
      this.bgBlob = project.bg.image;
      try { this.bgImg = await createImageBitmap(project.bg.image); }
      catch { this.bgImg = null; } // can't read it: the background is blurred instead (see draw)
    }
  }

  /** Draws one finished frame for source time `t` (seconds). */
  draw(video, t, project) {
    const { W, H, ctx } = this;
    this.fx.draw(video, project.fx);
    const frame = this.fxCanvas;
    const person = this.seg && needsPerson(project) ? this.cutOut(frame) : null;
    const bg = project.bg || { type: 'none' };
    const caps = project.captions?.chunks?.length ? project.captions : null;
    const chunk = caps?.chunks.find((c) => t >= c.s - 0.02 && t <= c.e + 0.25);

    ctx.save();
    ctx.globalCompositeOperation = 'source-over';
    if (person && (bg.type === 'blur' || (bg.type === 'image' && !this.bgImg))) { ctx.filter = 'blur(14px)'; ctx.drawImage(frame, -20, -20, W + 40, H + 40); ctx.filter = 'none'; }
    else if (person && bg.type === 'color') { ctx.fillStyle = bg.color || '#16a34a'; ctx.fillRect(0, 0, W, H); }
    else if (person && bg.type === 'image' && this.bgImg) { cover(ctx, this.bgImg, W, H); }
    else ctx.drawImage(frame, 0, 0, W, H);
    ctx.restore();

    if (chunk && caps.style === 'behind') drawCaption(ctx, W, H, chunk, t, 'behind');
    if (person && (bg.type !== 'none' || caps?.style === 'behind')) ctx.drawImage(person, 0, 0);
    const tl = project.end ? timeline(project) : null;
    if (tl) drawCamera(this, t, project, tl);
    drawBars(this, project);
    if (chunk && caps.style !== 'behind') drawCaption(ctx, W, H, chunk, t, caps.style);
    for (const o of project.overlays || []) drawOverlay(ctx, W, H, o);
    if (tl) drawFinish(this, t, project, tl);
    return chunk;
  }

  cutOut(frame) {
    let res;
    const ts = Math.max(this.lastTs + 1, performance.now()); this.lastTs = ts;
    try { this.seg.segmentForVideo(frame, ts, (r) => { res = r.confidenceMasks?.[0]; if (res) this.toMask(res); }); }
    catch { return null; }
    if (!this.maskReady) return null;
    const p = this.pctx;
    p.globalCompositeOperation = 'source-over';
    p.clearRect(0, 0, this.W, this.H);
    p.drawImage(frame, 0, 0);
    p.globalCompositeOperation = 'destination-in';
    p.drawImage(this.mask, 0, 0, this.W, this.H);
    return this.person;
  }

  toMask(m) {
    const w = m.width, h = m.height, data = m.getAsFloat32Array();
    if (this.mask.width !== w || this.mask.height !== h) { this.mask.width = w; this.mask.height = h; this.mimg = this.mctx.createImageData(w, h); }
    const px = this.mimg.data;
    for (let i = 0; i < data.length; i++) {
      const a = Math.min(1, Math.max(0, (data[i] - 0.25) / 0.5)); // soften the edge a little
      px[i * 4] = px[i * 4 + 1] = px[i * 4 + 2] = 255; px[i * 4 + 3] = a * 255;
    }
    this.mctx.putImageData(this.mimg, 0, 0);
    this.maskReady = true;
  }
}

function cover(ctx, img, W, H) {
  const k = Math.max(W / img.width, H / img.height), w = img.width * k, h = img.height * k;
  ctx.drawImage(img, (W - w) / 2, (H - h) / 2, w, h);
}

/* ---------------- getting the words for captions ---------------- */

/** Takes the sound out of a video as a small 16 kHz WAV (for speech recognition). */
export async function extractSpeech(file, maxSeconds = 600) {
  const buf = await file.arrayBuffer();
  const ac = new (window.AudioContext || window.webkitAudioContext)();
  let audio;
  try { audio = await ac.decodeAudioData(buf); } catch { throw new Error("This video has no sound I can read, so I can't make captions."); }
  finally { ac.close(); }
  const secs = Math.min(audio.duration, maxSeconds);
  const off = new OfflineAudioContext(1, Math.ceil(secs * 16000), 16000);
  const src = off.createBufferSource(); src.buffer = audio; src.connect(off.destination); src.start();
  const pcm = (await off.startRendering()).getChannelData(0);
  const out = new DataView(new ArrayBuffer(44 + pcm.length * 2));
  const str = (o, s) => [...s].forEach((ch, i) => out.setUint8(o + i, ch.charCodeAt(0)));
  str(0, 'RIFF'); out.setUint32(4, 36 + pcm.length * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
  out.setUint32(16, 16, true); out.setUint16(20, 1, true); out.setUint16(22, 1, true); out.setUint32(24, 16000, true);
  out.setUint32(28, 32000, true); out.setUint16(32, 2, true); out.setUint16(34, 16, true); str(36, 'data'); out.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) out.setInt16(44 + i * 2, Math.max(-1, Math.min(1, pcm[i])) * 0x7fff, true);
  return new Blob([out], { type: 'audio/wav' });
}

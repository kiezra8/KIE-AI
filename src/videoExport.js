// High-quality, lag-free saving. Every frame is drawn and handed to the phone's
// own H.264 encoder with its real timestamp, so a slow phone just takes longer;
// it never drops frames. Sound is mixed offline (exact timing) and saved as AAC.
import { Muxer, ArrayBufferTarget } from 'mp4-muxer';
import { fitSize } from './videoFx.js';
import { timeline, locate } from './videoLook.js';

const RATE = 48000;

export const canExport = () =>
  typeof VideoEncoder !== 'undefined' && typeof AudioEncoder !== 'undefined' &&
  typeof VideoFrame !== 'undefined' && typeof OfflineAudioContext !== 'undefined' &&
  'requestVideoFrameCallback' in HTMLVideoElement.prototype;

async function pickVideo(W, H) {
  const bitrate = Math.round(Math.min(10e6, Math.max(3e6, W * H * 30 * 0.17)));
  for (const codec of ['avc1.640033', 'avc1.4d0033', 'avc1.42e033', 'avc1.640028', 'avc1.42e01f']) {
    for (const hardwareAcceleration of ['prefer-hardware', 'no-preference']) {
      const cfg = { codec, width: W, height: H, bitrate, framerate: 30, hardwareAcceleration, avc: { format: 'avc' } };
      try { if ((await VideoEncoder.isConfigSupported(cfg)).supported) return cfg; } catch { /* try next */ }
    }
  }
  return null;
}

async function pickAudio() {
  for (const [codec, kind] of [['mp4a.40.2', 'aac'], ['opus', 'opus']]) {
    const cfg = { codec, sampleRate: RATE, numberOfChannels: 2, bitrate: 192000 };
    try { if ((await AudioEncoder.isConfigSupported(cfg)).supported) return { cfg, kind }; } catch { /* next */ }
  }
  return null;
}

/** Speeds sound up/down without the chipmunk effect (overlap-add). */
function stretch(buf, start, end, speed) {
  const sr = buf.sampleRate, N = 2048, Hs = 512, Ha = Hs * speed;
  const s0 = Math.floor(start * sr), s1 = Math.min(buf.length, Math.floor(end * sr));
  const len = Math.ceil((s1 - s0) / speed) + N;
  const out = new AudioBuffer({ numberOfChannels: buf.numberOfChannels, length: len, sampleRate: sr });
  const win = new Float32Array(N).map((_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
  const norm = new Float32Array(len);
  for (let k = 0; s0 + Math.round(k * Ha) < s1; k++) for (let i = 0; i < N; i++) norm[k * Hs + i] += win[i];
  for (let ch = 0; ch < buf.numberOfChannels; ch++) {
    const inp = buf.getChannelData(ch), o = out.getChannelData(ch);
    for (let k = 0; ; k++) {
      const a = s0 + Math.round(k * Ha), b = k * Hs;
      if (a >= s1) break;
      for (let i = 0; i < N && a + i < s1; i++) o[b + i] += inp[a + i] * win[i];
    }
    for (let i = 0; i < len; i++) if (norm[i] > 1e-3) o[i] /= norm[i];
  }
  return out;
}

/** Original sound (kept parts, sped, volume) + music + caption sounds, mixed exactly. */
async function mixAudio(file, plan, tl) {
  const oc = new OfflineAudioContext(2, Math.max(1, Math.ceil(tl.total * RATE)), RATE);
  let any = false;
  if (!plan.mute && (plan.origVol ?? 1) > 0) {
    try {
      const buf = await oc.decodeAudioData(await file.arrayBuffer());
      for (const g of tl.segs) {
        const src = oc.createBufferSource(), gain = oc.createGain(), len = (g.e - g.s) / plan.speed, v = plan.origVol ?? 1;
        // tiny fades at each join so cuts don't click
        gain.gain.setValueAtTime(0, g.o); gain.gain.linearRampToValueAtTime(v, g.o + 0.015);
        gain.gain.setValueAtTime(v, Math.max(g.o + 0.015, g.o + len - 0.015)); gain.gain.linearRampToValueAtTime(0, g.o + len);
        src.connect(gain); gain.connect(oc.destination);
        if (plan.speed === 1) { src.buffer = buf; src.start(g.o, g.s, g.e - g.s); }
        else { src.buffer = stretch(buf, g.s, g.e, plan.speed); src.start(g.o, 0, len); }
      }
      any = true;
    } catch { /* video has no sound */ }
  }
  if (plan.music) {
    try {
      const mb = await oc.decodeAudioData(await plan.music.arrayBuffer());
      const src = oc.createBufferSource(), g = oc.createGain();
      src.buffer = mb; src.loop = true; g.gain.value = plan.musicVol ?? 0.6;
      src.connect(g); g.connect(oc.destination); src.start(0);
      any = true;
    } catch { /* unreadable music */ }
  }
  const sound = plan.captions?.sound;
  if (plan.captions?.chunks?.length && sound && sound !== 'none') {
    const { playSfx } = await import('./videoCompose.js');
    for (const c of plan.captions.chunks) {
      const at = locate(Math.max(c.s, plan.start), tl);
      if (at && c.s < plan.end) { playSfx(oc, oc.destination, sound, at.out); any = true; }
    }
  }
  return any ? oc.startRendering() : null;
}

export async function exportFrames(v, file, plan, fancy, onProgress) {
  const [W, H] = fitSize(v.videoWidth, v.videoHeight, 1920);
  const vcfg = await pickVideo(W, H);
  if (!vcfg) throw new Error('no encoder');
  const tl = timeline(plan);
  const audio = await mixAudio(file, plan, tl);
  const acfg = audio ? await pickAudio() : null;
  if (audio && !acfg) throw new Error('no audio encoder');

  const target = new ArrayBufferTarget();
  const muxer = new Muxer({
    target, fastStart: 'in-memory', firstTimestampBehavior: 'offset',
    video: { codec: 'avc', width: W, height: H, frameRate: 30 },
    audio: acfg ? { codec: acfg.kind, numberOfChannels: 2, sampleRate: RATE } : undefined,
  });
  let failed = null;

  // Sound first (it's quick).
  if (acfg) {
    const ae = new AudioEncoder({ output: (c, m) => muxer.addAudioChunk(c, m), error: (e) => (failed = e) });
    ae.configure(acfg.cfg);
    const L = audio.getChannelData(0), R = audio.getChannelData(1), STEP = 4800;
    for (let i = 0; i < audio.length; i += STEP) {
      const n = Math.min(STEP, audio.length - i), data = new Float32Array(n * 2);
      data.set(L.subarray(i, i + n), 0); data.set(R.subarray(i, i + n), n);
      const ad = new AudioData({ format: 'f32-planar', sampleRate: RATE, numberOfFrames: n, numberOfChannels: 2, timestamp: Math.round((i / RATE) * 1e6), data });
      ae.encode(ad); ad.close();
    }
    await ae.flush(); ae.close();
  }

  // Picture.
  let comp, canvas, ctx;
  if (fancy) {
    const { Compositor } = await import('./videoCompose.js');
    comp = new Compositor(W, H); await comp.prepare(plan); canvas = comp.out;
  } else {
    canvas = document.createElement('canvas'); canvas.width = W; canvas.height = H; ctx = canvas.getContext('2d');
  }
  const ve = new VideoEncoder({ output: (c, m) => muxer.addVideoChunk(c, m), error: (e) => (failed = e) });
  ve.configure(vcfg);

  v.muted = true;
  let rate = 1; // capture at normal speed; output timing comes from the timestamps
  let lastTs = -1, lastKey = -1e9, frames = 0;

  // Each kept part is played through once; frames get their exact place in the finished video.
  for (const g of tl.segs) {
    if (failed) break;
    await new Promise((res) => { v.onseeked = res; v.currentTime = g.s; });
    v.playbackRate = rate;
    let presented = null, done, on = true, lastFrameAt = performance.now();
    const finished = new Promise((r) => (done = () => { on = false; r(); }));
    const onFrame = (now, md) => on && step(md).catch((e) => { failed = e; done(); });
    const step = async (md) => {
      if (failed) return done();
      lastFrameAt = performance.now();
      const t = md.mediaTime;
      if (t >= g.e - 0.001) return done();
      // A frame was skipped: the phone is busy, so play slower (output timing is unaffected).
      if (presented != null && md.presentedFrames - presented > 1 && frames > 3) { rate = Math.max(0.2, rate * 0.8); v.playbackRate = rate; }
      presented = md.presentedFrames;
      const ts = Math.round((g.o + Math.max(0, t - g.s) / plan.speed) * 1e6);
      if (t >= g.s - 0.02 && ts - lastTs >= 30000) { // at most ~30 frames a second
        if (fancy) comp.draw(v, t, plan); else ctx.drawImage(v, 0, 0, W, H);
        const frame = new VideoFrame(canvas, { timestamp: ts, duration: 33333 });
        const key = ts - lastKey >= 2e6 || lastTs < g.o * 1e6;
        if (key) lastKey = ts;
        ve.encode(frame, { keyFrame: key }); frame.close();
        lastTs = ts; frames++;
        onProgress?.(Math.min(1, ts / 1e6 / tl.total));
        if (ve.encodeQueueSize > 6) { // let the encoder catch up
          v.pause();
          while (ve.encodeQueueSize > 1 && !failed) await new Promise((r) => setTimeout(r, 15));
          if (on) v.play().catch(() => {});
        }
      }
      if (on) v.requestVideoFrameCallback(onFrame);
    };
    v.requestVideoFrameCallback(onFrame);
    v.onended = () => done();
    const watchdog = setInterval(() => { if (performance.now() - lastFrameAt > 20000) done(); }, 2000);
    await v.play();
    await finished;
    clearInterval(watchdog);
    v.pause();
  }
  if (failed) throw failed;
  if (!frames) throw new Error('no frames');
  await ve.flush(); ve.close();
  muxer.finalize();
  return new Blob([target.buffer], { type: 'video/mp4' });
}

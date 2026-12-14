// AI video editing, done entirely on your phone/PC: KIE turns your request ("trim from 0:05 to 0:20,
// make it brighter with a vintage filter") into an edit plan, then re-records the video with those changes.
import { NO_FX, hasFx, fitSize, describeFx } from './videoFx.js';
import { timeline, hasLook, describeLook } from './videoLook.js';

export const EDIT_WORDS = /\b(trim|cut|crop|clip|shorten|speed|faster|slower|slow[- ]?mo|slow motion|mute|silent|no sound|remove (the )?(sound|audio|music)|without (sound|audio)|first \d+|last \d+|from \d|between \d|edit|brighter|brightness|bright|darker|dark|contrast|saturat\w*|sharp\w*|blur|filter|vintage|retro|black and white|b ?& ?w|grayscale|greyscale|sepia|warm\w*|cool\w*|vivid|colou?rs?|vignette|fade|faded|dramatic|glow|noir|golden|style|look|effects?|transitions?|captions?|subtitles?|zoom|glitch|shake|grain|cinematic|sticker|emoji|background|aesthetic|vibe|tiktok|reel|vlog|like my)\b/i;

/** A short description of a plan (for the chat). */
export function describePlan(plan, duration) {
  const out = [];
  if (plan.start > 0.05 || plan.end < duration - 0.05) out.push(`trimmed to ${plan.start.toFixed(1)}s–${plan.end.toFixed(1)}s`);
  if (plan.speed !== 1) out.push(`${plan.speed}x speed`);
  if (plan.mute) out.push('no sound');
  const fx = describeFx(plan.fx || NO_FX);
  if (fx) out.push(fx);
  if (plan.bg?.type && plan.bg.type !== 'none') out.push(plan.bg.type === 'blur' ? 'blurred background' : 'new background');
  if (plan.captions?.chunks?.length) out.push(`${plan.captions.style === 'behind' ? '"behind me"' : plan.captions.style} captions${plan.captions.sound && plan.captions.sound !== 'none' ? ' with ' + plan.captions.sound + ' sound' : ''}`);
  if (plan.overlays?.length) out.push(`${plan.overlays.length} sticker${plan.overlays.length > 1 ? 's' : ''}/text`);
  if (plan.music) out.push('music added');
  const look = describeLook(plan);
  if (look) out.push(look);
  return out.length ? out.join(', ') : 'no changes';
}

/** Plays the chosen part at the chosen speed, applies every effect, and records it. onProgress(0..1).
 *  plan: { start, end, speed, mute, fx, bg, captions: { style, chunks, sound }, overlays, music, musicVol, origVol } */
export async function renderEdit(file, plan, onProgress) {
  const url = URL.createObjectURL(file);
  const v = document.createElement('video');
  v.src = url; v.playsInline = true; v.preload = 'auto';
  v.style.cssText = 'position:fixed;left:-9999px;width:2px;height:2px'; // must be in the page for some phones
  document.body.appendChild(v);
  let ac, stopDrawing = () => {}, music, wake;
  // Keep the screen on while saving (if the phone sleeps, the recording stops).
  try { wake = await navigator.wakeLock?.request('screen'); } catch { /* not supported */ }
  try {
    await new Promise((res, rej) => { v.onloadeddata = res; v.onerror = () => rej(new Error("Couldn't open the video")); });
    const fancy = hasFx(plan.fx) || hasLook(plan) || plan.bg?.type && plan.bg.type !== 'none' || plan.captions?.chunks?.length || plan.overlays?.length;

    // Best way: frame by frame with the phone's encoder (full quality, never laggy).
    const ex = await import('./videoExport.js');
    if (ex.canExport()) {
      try { return await ex.exportFrames(v, file, plan, fancy, onProgress); }
      catch (e) { console.log('frame export failed, using recorder', e); v.muted = false; v.pause(); }
    }

    // Sound: original (unless muted) + music + caption sounds, mixed for the recording only.
    ac = new (window.AudioContext || window.webkitAudioContext)();
    const dest = ac.createMediaStreamDestination();
    const orig = ac.createGain(); orig.gain.value = plan.mute ? 0 : plan.origVol ?? 1;
    ac.createMediaElementSource(v).connect(orig); orig.connect(dest);
    if (plan.music) {
      music = new Audio(URL.createObjectURL(plan.music)); music.loop = true;
      const mg = ac.createGain(); mg.gain.value = plan.musicVol ?? 0.6;
      ac.createMediaElementSource(music).connect(mg); mg.connect(dest);
    }

    // Picture: straight from the video, or built frame by frame (filters, background, captions, stickers).
    let videoTracks, comp;
    if (fancy) {
      const { Compositor, playSfx } = await import('./videoCompose.js');
      const [W, H] = fitSize(v.videoWidth, v.videoHeight, 1920);
      comp = new Compositor(W, H);
      await comp.prepare(plan);
      let on = true, lastChunk = null;
      const paint = () => {
        if (!on) return;
        const chunk = comp.draw(v, v.currentTime, plan);
        if (chunk && chunk !== lastChunk && plan.captions?.sound && plan.captions.sound !== 'none') playSfx(ac, dest, plan.captions.sound);
        lastChunk = chunk || lastChunk;
        v.requestVideoFrameCallback ? v.requestVideoFrameCallback(paint) : requestAnimationFrame(paint);
      };
      comp.draw(v, plan.start, plan);
      paint();
      stopDrawing = () => { on = false; };
      videoTracks = comp.out.captureStream(30).getVideoTracks();
    } else {
      const capture = v.captureStream || v.mozCaptureStream;
      if (!capture) throw new Error('Video editing needs Chrome, Edge or Firefox.');
      videoTracks = capture.call(v).getVideoTracks();
    }

    const mime = ['video/mp4;codecs=avc1,mp4a', 'video/mp4;codecs=avc1', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
      .find((t) => MediaRecorder.isTypeSupported(t)) || '';
    const rec = new MediaRecorder(new MediaStream([...videoTracks, ...dest.stream.getAudioTracks()]), { mimeType: mime || undefined, videoBitsPerSecond: 10_000_000 });
    const parts = [];
    rec.ondataavailable = (e) => e.data.size && parts.push(e.data);
    const stopped = new Promise((r) => (rec.onstop = r));

    const tl = timeline(plan);
    v.playbackRate = plan.speed;
    let started = false;
    for (const g of tl.segs) {
      await new Promise((res) => { v.onseeked = res; v.currentTime = g.s; });
      if (!started) { rec.start(500); started = true; } else rec.resume();
      await v.play();
      music?.play().catch(() => {});
      await new Promise((res) => {
        const tick = () => {
          onProgress?.(Math.min(1, (g.o + (v.currentTime - g.s) / plan.speed) / tl.total));
          if (v.currentTime >= g.e || v.ended) return res();
          requestAnimationFrame(tick);
        };
        tick();
        v.onended = res;
      });
      v.pause(); music?.pause();
      if (g !== tl.segs[tl.segs.length - 1]) rec.pause();
    }
    v.pause(); music?.pause(); rec.stop(); await stopped;
    const type = rec.mimeType || mime || 'video/webm';
    return new Blob(parts, { type: type.split(';')[0] });
  } finally {
    stopDrawing(); ac?.close(); wake?.release().catch(() => {});
    if (music) URL.revokeObjectURL(music.src);
    v.remove(); URL.revokeObjectURL(url);
  }
}

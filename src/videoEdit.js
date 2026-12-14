// AI video editing, done entirely on your phone/PC: KIE turns your request ("trim from 0:05 to 0:20,
// make it brighter with a vintage filter") into an edit plan, then re-records the video with those changes.
import { complete } from './api.js';
import { FILTERS, NO_FX, FxRenderer, hasFx, fitSize, describeFx } from './videoFx.js';

export const EDIT_WORDS = /\b(trim|cut|crop|clip|shorten|speed|faster|slower|slow[- ]?mo|slow motion|mute|silent|no sound|remove (the )?(sound|audio|music)|without (sound|audio)|first \d+|last \d+|from \d|between \d|edit|brighter|brightness|bright|darker|dark|contrast|saturat\w*|sharp\w*|blur|filter|vintage|retro|black and white|b ?& ?w|grayscale|greyscale|sepia|warm\w*|cool\w*|vivid|colou?rs?|vignette|fade|faded|dramatic|glow|noir|golden)\b/i;

/** Asks the AI to turn your words into an edit plan. */
export async function planEdit(request, duration) {
  const out = await complete([{ role: 'user', content: `A user wants to edit a video that is ${duration.toFixed(1)} seconds long.
Their request: "${request}"
Turn it into an edit plan. Reply with ONLY JSON like:
{"start": 0, "end": ${duration.toFixed(1)}, "speed": 1, "mute": false, "filter": "none", "brightness": 0, "contrast": 0, "saturation": 0, "warmth": 0, "sharpness": 0, "vignette": 0, "summary": "short description of the edit"}
- start/end in seconds within 0..${duration.toFixed(1)} (keep the whole video if no trimming is asked)
- speed between 0.25 and 4 (2 = twice as fast, 0.5 = slow motion)
- mute true to remove the sound
- filter: one of ${FILTERS.map((f) => `"${f.id}" (${f.name})`).join(', ')}
- brightness, contrast, saturation, warmth: -1 to 1 (0 = unchanged; "a bit brighter" = 0.25, "much brighter" = 0.6)
- sharpness, vignette: 0 to 1
If the request isn't something these options can do, reply {"error": "what you can't do, in one friendly sentence"}.` }]);
  const m = out.match(/\{[\s\S]*\}/);
  if (!m) throw new Error("I couldn't understand that edit. Try: \"trim from 0:05 to 0:20\", \"make it brighter\" or \"add a vintage filter\".");
  const p = JSON.parse(m[0]);
  if (p.error) throw new Error(p.error);
  const num = (v, lo, hi) => Math.min(hi, Math.max(lo, +v || 0));
  const start = num(p.start, 0, duration);
  const end = Math.max(start + 0.2, Math.min(duration, +p.end || duration));
  const fx = {
    filter: FILTERS.some((f) => f.id === p.filter) ? p.filter : 'none',
    brightness: num(p.brightness, -1, 1), contrast: num(p.contrast, -1, 1), saturation: num(p.saturation, -1, 1),
    warmth: num(p.warmth, -1, 1), sharpness: num(p.sharpness, 0, 1), vignette: num(p.vignette, 0, 1),
  };
  return { start, end, speed: Math.min(4, Math.max(0.25, +p.speed || 1)), mute: !!p.mute, fx, summary: String(p.summary || 'Edited video') };
}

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
    const fancy = hasFx(plan.fx) || plan.bg?.type && plan.bg.type !== 'none' || plan.captions?.chunks?.length || plan.overlays?.length;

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
      const [W, H] = fitSize(v.videoWidth, v.videoHeight);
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
    const rec = new MediaRecorder(new MediaStream([...videoTracks, ...dest.stream.getAudioTracks()]), { mimeType: mime || undefined, videoBitsPerSecond: 5_000_000 });
    const parts = [];
    rec.ondataavailable = (e) => e.data.size && parts.push(e.data);
    const stopped = new Promise((r) => (rec.onstop = r));

    await new Promise((res) => { v.onseeked = res; v.currentTime = plan.start; });
    v.playbackRate = plan.speed;
    rec.start(500);
    await v.play();
    music?.play().catch(() => {});
    await new Promise((res) => {
      const tick = () => {
        onProgress?.(Math.min(1, (v.currentTime - plan.start) / (plan.end - plan.start)));
        if (v.currentTime >= plan.end || v.ended) return res();
        requestAnimationFrame(tick);
      };
      tick();
      v.onended = res;
    });
    v.pause(); music?.pause(); rec.stop(); await stopped;
    const type = rec.mimeType || mime || 'video/webm';
    return new Blob(parts, { type: type.split(';')[0] });
  } finally {
    stopDrawing(); ac?.close(); wake?.release().catch(() => {});
    if (music) URL.revokeObjectURL(music.src);
    v.remove(); URL.revokeObjectURL(url);
  }
}

// AI video editing, done entirely on your phone/PC: KIE turns your request ("trim from 0:05 to 0:20,
// make it 2x faster, remove the sound") into an edit plan, then re-records the video with those changes.
import { complete } from './api.js';

export const EDIT_WORDS = /\b(trim|cut|crop|clip|shorten|speed|faster|slower|slow[- ]?mo|slow motion|mute|silent|no sound|remove (the )?(sound|audio|music)|without (sound|audio)|first \d+|last \d+|from \d|between \d|edit|reverse)\b/i;

/** Asks the AI to turn your words into an edit plan. */
export async function planEdit(request, duration) {
  const out = await complete([{ role: 'user', content: `A user wants to edit a video that is ${duration.toFixed(1)} seconds long.
Their request: "${request}"
Turn it into an edit plan. Reply with ONLY JSON like:
{"start": 0, "end": ${duration.toFixed(1)}, "speed": 1, "mute": false, "summary": "short description of the edit"}
- start/end in seconds within 0..${duration.toFixed(1)} (keep the whole video if no trimming is asked)
- speed between 0.25 and 4 (2 = twice as fast, 0.5 = slow motion)
- mute true to remove the sound
If the request isn't a video edit that these options can do, reply {"error": "what you can't do, in one friendly sentence"}.` }]);
  const m = out.match(/\{[\s\S]*\}/);
  if (!m) throw new Error("I couldn't understand that edit. Try: \"trim from 0:05 to 0:20\" or \"make it 2x faster\".");
  const p = JSON.parse(m[0]);
  if (p.error) throw new Error(p.error);
  const start = Math.max(0, Math.min(duration, +p.start || 0));
  const end = Math.max(start + 0.2, Math.min(duration, +p.end || duration));
  return { start, end, speed: Math.min(4, Math.max(0.25, +p.speed || 1)), mute: !!p.mute, summary: String(p.summary || 'Edited video') };
}

/** Plays the chosen part of the video at the chosen speed and records it. onProgress(0..1). */
export async function renderEdit(file, plan, onProgress) {
  const url = URL.createObjectURL(file);
  const v = document.createElement('video');
  v.src = url; v.playsInline = true; v.preload = 'auto';
  v.style.cssText = 'position:fixed;left:-9999px;width:2px;height:2px'; // must be in the page for some phones
  document.body.appendChild(v);
  try {
    await new Promise((res, rej) => { v.onloadeddata = res; v.onerror = () => rej(new Error("Couldn't open the video")); });
    const capture = v.captureStream || v.mozCaptureStream;
    if (!capture) throw new Error('Video editing needs Chrome, Edge or Firefox.');
    const videoTracks = capture.call(v).getVideoTracks();

    // Sound goes to the recording only (not your speakers), unless you asked to mute it.
    const tracks = [...videoTracks];
    let ctx;
    if (!plan.mute) {
      ctx = new (window.AudioContext || window.webkitAudioContext)();
      const dest = ctx.createMediaStreamDestination();
      ctx.createMediaElementSource(v).connect(dest);
      tracks.push(...dest.stream.getAudioTracks());
    } else v.muted = true;

    const mime = ['video/mp4;codecs=avc1', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
      .find((t) => MediaRecorder.isTypeSupported(t)) || '';
    const rec = new MediaRecorder(new MediaStream(tracks), { mimeType: mime || undefined, videoBitsPerSecond: 4_000_000 });
    const parts = [];
    rec.ondataavailable = (e) => e.data.size && parts.push(e.data);
    const stopped = new Promise((r) => (rec.onstop = r));

    await new Promise((res) => { v.onseeked = res; v.currentTime = plan.start; });
    v.playbackRate = plan.speed;
    rec.start(500);
    await v.play();
    await new Promise((res) => {
      const tick = () => {
        onProgress?.(Math.min(1, (v.currentTime - plan.start) / (plan.end - plan.start)));
        if (v.currentTime >= plan.end || v.ended) return res();
        requestAnimationFrame(tick);
      };
      tick();
      v.onended = res;
    });
    v.pause(); rec.stop(); await stopped;
    ctx?.close();
    const type = rec.mimeType || mime || 'video/webm';
    return new Blob(parts, { type: type.split(';')[0] });
  } finally {
    v.remove(); URL.revokeObjectURL(url);
  }
}

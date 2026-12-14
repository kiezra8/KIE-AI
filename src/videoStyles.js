// "Describe it and it happens": turns words, reference videos and your saved styles into editor settings.
// Saved styles live on this device (IndexedDB). Reference videos are studied once (a few frames + how often
// the scene changes); only what was learned and a small thumbnail are kept, not the whole video.
import { complete, transcribeWords } from './api.js';
import { getItem, setItem } from './db.js';
import { FILTERS, NO_FX, ADJUSTMENTS } from './videoFx.js';
import { EFFECTS, TRANSITIONS } from './videoLook.js';
import { CAPTION_STYLES, SOUNDS, chunkWords, extractSpeech } from './videoCompose.js';
import { videoLength } from './attachments.js';

/* ---------------- saved styles ---------------- */

export const loadStyles = () => getItem('videoStyles', []);
export const saveStyles = (list) => setItem('videoStyles', list);
export const newStyleId = () => 's' + Math.random().toString(36).slice(2, 9);

/* ---------------- studying reference videos ---------------- */

function grab(v, max) {
  const k = Math.min(1, max / Math.max(v.videoWidth, v.videoHeight));
  const c = Object.assign(document.createElement('canvas'), { width: Math.round(v.videoWidth * k), height: Math.round(v.videoHeight * k) });
  c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
  return c;
}

/** Looks through one video: a few frames for the AI, plus how fast it cuts between scenes. */
async function study(file, frameCount) {
  const url = URL.createObjectURL(file);
  const v = Object.assign(document.createElement('video'), { muted: true, playsInline: true, preload: 'auto', src: url });
  try {
    await new Promise((res, rej) => { v.onloadeddata = res; v.onerror = () => rej(new Error("Couldn't open that reference video.")); });
    const duration = await videoLength(v);
    const seek = (t) => new Promise((res) => { v.onseeked = res; v.currentTime = t; });
    const frames = [];
    for (let i = 0; i < frameCount; i++) {
      await seek((duration * (i + 0.5)) / frameCount);
      frames.push(grab(v, 512).toDataURL('image/jpeg', 0.8));
    }
    // Scene changes: compare tiny grey thumbnails twice a second over (up to) the first 30 seconds.
    const span = Math.min(duration, 30), steps = Math.max(2, Math.floor(span * 2));
    let prev = null, cuts = 0;
    const tiny = Object.assign(document.createElement('canvas'), { width: 24, height: 24 }), tx = tiny.getContext('2d', { willReadFrequently: true });
    for (let i = 0; i < steps; i++) {
      await seek((span * i) / steps);
      tx.drawImage(v, 0, 0, 24, 24);
      const d = tx.getImageData(0, 0, 24, 24).data, g = new Float32Array(576);
      for (let j = 0; j < 576; j++) g[j] = (d[j * 4] + d[j * 4 + 1] + d[j * 4 + 2]) / 3;
      if (prev) { let diff = 0; for (let j = 0; j < 576; j++) diff += Math.abs(g[j] - prev[j]); if (diff / 576 > 38) cuts++; }
      prev = g;
    }
    await seek(Math.min(duration / 2, 1));
    const poster = grab(v, 160).toDataURL('image/jpeg', 0.7);
    return { duration, frames, poster, pace: cuts ? `about ${cuts} scene change${cuts > 1 ? 's' : ''} in ${Math.round(span)} seconds` : `no scene changes in ${Math.round(span)} seconds` };
  } finally { URL.revokeObjectURL(url); }
}

/** Studies 1–3 reference videos and describes their editing style. Returns { description, posters }. */
export async function analyzeReference(files, onStep) {
  files = files.slice(0, 3);
  const per = files.length === 1 ? 6 : 4, studied = [];
  for (let i = 0; i < files.length; i++) { onStep?.(`Watching reference video ${files.length > 1 ? `${i + 1} of ${files.length}` : ''}…`); studied.push(await study(files[i], per)); }
  onStep?.('Learning the style…');
  const parts = [{ type: 'text', text: `These are frames from ${files.length > 1 ? `${files.length} reference videos` : 'a reference video'} whose editing style the user wants to copy. ${studied.map((s, i) => `Video ${i + 1}: ${s.duration.toFixed(0)} s long, ${s.pace}.`).join(' ')}
Describe the editing style in 3–5 short sentences so it can be recreated: colour look (warm/cool/faded/contrasty/B&W…), captions (position, size, case, colour, animation, one word or a few at a time), text or stickers on screen, background, effects (zoom, shake, glitch, film grain, black bars…), transitions and pace. Describe only the style, not the content or people. Reply with just the description.` }];
  for (const s of studied) for (const f of s.frames) parts.push({ type: 'image_url', image_url: { url: f } });
  const description = (await complete([{ role: 'user', content: parts }])).trim();
  if (!description) throw new Error("I couldn't study that video. Please try again.");
  return { description, posters: studied.map((s) => s.poster) };
}

/* ---------------- describe → settings ---------------- */

const ids = (list) => list.map((x) => `"${x.id}" (${x.name})`).join(', ');

/** Current editor settings in the same shape the AI answers with. */
export function planToLook(p) {
  return {
    start: +(p.start || 0).toFixed(1), end: +(p.end || 0).toFixed(1), cuts: p.cuts || [], speed: p.speed || 1, mute: !!p.mute,
    filter: p.fx?.filter || 'none', ...Object.fromEntries(ADJUSTMENTS.map((a) => [a.id, +(p.fx?.[a.id] || 0).toFixed(2)])),
    effects: p.effects || [], transition: p.transition || 'none',
    background: p.bg?.type === 'color' ? p.bg.color : p.bg?.type === 'image' ? 'photo' : p.bg?.type || 'none',
    captions: p.captions?.chunks?.length ? p.captions.style : 'none', captionSound: p.captions?.sound || 'none',
    overlays: (p.overlays || []).map((o) => (o.type === 'text' ? { text: o.text, x: o.x, y: o.y, size: o.size, color: o.color } : { emoji: o.text, x: o.x, y: o.y, size: o.size })),
  };
}

/**
 * Turns a request (and/or saved styles, and/or a reference video's description) into full settings.
 * request: the user's words. current: current plan. styles: saved styles. reference: { description }.
 * transcript: caption chunks (so "cut the part where I say…" works).
 */
export async function planLook({ request, duration, current, styles = [], reference, transcript }) {
  const D = duration.toFixed(1);
  const styleText = styles.length ? `\nThe user's saved styles (use one when they name it, say "my style", or ask for an edit without saying how${styles.some((s) => s.isDefault) ? '; the one marked DEFAULT is their usual style' : ''}):\n${styles.map((s) => `- "${s.name}"${s.isDefault ? ' (DEFAULT)' : ''}: ${[s.notes && `user's notes (follow these first): ${s.notes}`, s.description && `learned from their reference videos: ${s.description}`].filter(Boolean).join(' | ')}`).join('\n')}\n` : '';
  const refText = reference ? `\nThe user wants to copy the style of a reference video, described as: ${reference.description}\n` : '';
  // A vague request ("edit this for me") means: use their usual (starred) style.
  const usual = styles.find((s) => s.isDefault);
  const SPECIFIC = /\b(trim|cut|remove|speed|fast|slow|mute|sound|filter|bright|dark|contrast|warm|cool|colou?r|caption|subtitle|text|sticker|emoji|background|zoom|shake|glitch|grain|bars|pulse|transition|fade|flash|whip|blur|vintage|noir|b&w|black and white|look|style|like|moody|cinematic)/i;
  if (usual && request && !SPECIFIC.test(request.replace(/\bmy (way|style)\b/i, ''))) request += ` (They didn't say how: use their DEFAULT style "${usual.name}".)`;
  if (usual && /\bmy (way|style)\b/i.test(request || '')) request += ` (Their usual style is "${usual.name}".)`;
  const words = transcript?.length ? `\nWhat is said in the video (seconds: words): ${transcript.map((c) => `${c.s.toFixed(1)}-${c.e.toFixed(1)}: ${c.text}`).join(' | ').slice(0, 3000)}\n` : '';
  const out = await complete([{ role: 'user', content: `You are a video editor. The video is ${D} seconds long.
Current settings: ${JSON.stringify(current ? planToLook(current) : { start: 0, end: +D })}
${styleText}${refText}${words}
The user's request: "${request || 'Edit it in this style.'}"

Reply with ONLY the COMPLETE new settings as JSON (copy current values for anything not asked to change):
{"start":0,"end":${D},"cuts":[[from,to]],"speed":1,"mute":false,"filter":"none","brightness":0,"contrast":0,"saturation":0,"warmth":0,"sharpness":0,"vignette":0,"effects":[],"transition":"none","background":"none","captions":"none","captionSound":"none","overlays":[{"emoji":"🔥","x":0.5,"y":0.3,"size":0.16},{"text":"Hello","x":0.5,"y":0.15,"size":0.08,"color":"#ffffff"}],"summary":"short description of the edit"}
- start/end: seconds within 0..${D}. cuts: parts to REMOVE from the middle, in seconds (empty if none).
- speed 0.25–4. mute: true removes the original sound.
- filter: one of ${ids(FILTERS)}.
- brightness, contrast, saturation, warmth: -1..1 (0 = unchanged; "a bit" = 0.25, "much" = 0.6). sharpness, vignette: 0..1.
- effects: any of ${ids(EFFECTS)}.
- transition (used at the start, end and between cut parts): one of ${ids(TRANSITIONS)}.
- background (needs a person in the video): "none", "blur", or a colour like "#16a34a". Keep "photo" if it is "photo".
- captions (made from the speech): "none" or one of ${ids(CAPTION_STYLES)}. captionSound: one of ${ids(SOUNDS)}.
- overlays: emoji stickers or short text; x, y from 0 to 1 (0.5, 0.5 = centre), size 0.04–0.4.
- Music can't be chosen by you; the user adds it in the Sound tab.
When following a style or reference, turn EVERY part of it into settings (e.g. "warm" → warmth 0.35 or the Golden filter, "fast" → speed 1.25 and/or beat pulse, "moody" → dramatic/noir, "cinematic" → cinema bars + vignette, "yellow captions" → pop captions).
If the request is impossible with these options, still do the closest thing and say so briefly in "summary".` }]);
  const m = out.match(/\{[\s\S]*\}/);
  if (!m) throw new Error("I couldn't work out that edit. Try something like \"warm cinematic look with pop captions\".");
  let p;
  try { p = JSON.parse(m[0]); } catch { throw new Error("I couldn't work out that edit. Please try saying it another way."); }
  if (p.error) throw new Error(p.error);
  return normalize(p, duration, current);
}

function normalize(p, duration, current) {
  const num = (v, lo, hi, d = 0) => (Number.isFinite(+v) ? Math.min(hi, Math.max(lo, +v)) : d);
  const start = num(p.start, 0, duration, 0);
  const end = Math.max(start + 0.3, num(p.end, 0, duration, duration) || duration);
  const fx = { ...NO_FX, filter: FILTERS.some((f) => f.id === p.filter) ? p.filter : 'none' };
  for (const a of ADJUSTMENTS) fx[a.id] = num(p[a.id], a.min ?? -1, 1);
  const bgv = String(p.background || 'none');
  const bg = bgv === 'blur' ? { type: 'blur' } : /^#[0-9a-f]{3,8}$/i.test(bgv) ? { type: 'color', color: bgv }
    : bgv === 'photo' && current?.bg?.type === 'image' ? current.bg : { type: 'none' };
  const capStyle = CAPTION_STYLES.some((c) => c.id === p.captions) ? p.captions : null;
  const overlays = (Array.isArray(p.overlays) ? p.overlays : []).slice(0, 12).map((o) => ({
    id: Math.random().toString(36).slice(2, 9),
    type: o.text ? 'text' : 'emoji', text: String(o.text || o.emoji || '✨').slice(0, 60),
    x: num(o.x, 0.05, 0.95, 0.5), y: num(o.y, 0.05, 0.95, 0.4), size: num(o.size, 0.04, 0.4, o.text ? 0.08 : 0.16),
    ...(o.text ? { color: /^#[0-9a-f]{3,8}$/i.test(o.color) ? o.color : '#ffffff' } : {}),
  }));
  return {
    start, end,
    cuts: (Array.isArray(p.cuts) ? p.cuts : []).filter((c) => Array.isArray(c) && c.length === 2).map(([a, b]) => [num(a, 0, duration), num(b, 0, duration)]).filter(([a, b]) => b - a > 0.1),
    speed: num(p.speed, 0.25, 4, 1) || 1, mute: !!p.mute, fx,
    effects: (Array.isArray(p.effects) ? p.effects : []).filter((e) => EFFECTS.some((x) => x.id === e)),
    transition: TRANSITIONS.some((t) => t.id === p.transition) ? p.transition : 'none',
    bg, captionStyle: capStyle, captionSound: SOUNDS.some((s) => s.id === p.captionSound) ? p.captionSound : 'none',
    overlays, summary: String(p.summary || 'Edited video'),
  };
}

/** Makes timed caption chunks from the speech in a video. */
export async function makeCaptions(file, duration) {
  const r = await transcribeWords(await extractSpeech(file));
  let words = r.words || [];
  if (!words.length && r.text) {
    const list = r.text.split(/\s+/).filter(Boolean), step = duration / Math.max(1, list.length);
    words = list.map((w, i) => ({ w, s: i * step, e: (i + 1) * step }));
  }
  if (!words.length) throw new Error("I couldn't hear any speech in this video.");
  return chunkWords(words);
}

/** A finished plan (for saving) from the AI's settings. */
export function lookToPlan(look, chunks = []) {
  return {
    start: look.start, end: look.end, cuts: look.cuts, speed: look.speed, mute: look.mute, origVol: 1, fx: look.fx,
    effects: look.effects, transition: look.transition, bg: look.bg,
    captions: { style: look.captionStyle || 'pop', sound: look.captionSound, chunks: look.captionStyle ? chunks : [] },
    overlays: look.overlays, musicVol: 0.6,
  };
}

/** Words that mean "make it look like that video". */
export const REF_WORDS = /\b(like (the|this|that) (other|second|reference|first)|same (style|look|edit)|copy|reference|style of|in the style|like the other)\b/i;

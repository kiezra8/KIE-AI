// Turning photos, documents and videos into something the AI can read. Everything is prepared on the
// device first (photos are shrunk, videos are sampled into frames) so uploads are small and fast.
import { getItem, setItem } from './db.js';

const TEXT_EXT = /\.(txt|md|csv|json|js|jsx|ts|tsx|py|java|kt|c|h|cpp|cs|go|rs|rb|php|html|css|scss|xml|yml|yaml|sql|sh|bat|ps1|log|ini|toml|dart|swift|vue|svelte)$/i;
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

const readAs = (file, how) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(r.result); r.onerror = () => reject(r.error);
  r[how](file);
});

const loadImage = (src) => new Promise((resolve, reject) => {
  const img = new Image(); img.onload = () => resolve(img); img.onerror = () => reject(new Error("Couldn't open that picture"));
  img.src = src;
});

function toJpeg(source, w, h, max) {
  const scale = Math.min(1, max / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.round(w * scale); c.height = Math.round(h * scale);
  c.getContext('2d').drawImage(source, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", 0.85);
}

/** Reads a picked/captured file. Returns an attachment object, or throws a friendly error. */
export async function readFile(file) {
  const name = file.name || 'file';
  if (file.type.startsWith('image/')) {
    const url = URL.createObjectURL(file);
    try {
      const img = await loadImage(url), id = uid();
      // Keep the full-quality original on this device so it can be edited later.
      if (file.size < 40 * 1024 * 1024) await setItem('file:' + id, file).catch(() => {});
      return { id, kind: 'image', name, w: img.naturalWidth, h: img.naturalHeight, data: toJpeg(img, img.naturalWidth, img.naturalHeight, 1536) };
    }
    finally { URL.revokeObjectURL(url); }
  }
  if (file.type === 'application/pdf' || /\.pdf$/i.test(name)) {
    if (file.size > 15 * 1024 * 1024) throw new Error('That PDF is too big (max 15 MB).');
    return { id: uid(), kind: 'pdf', name, data: await readAs(file, 'readAsDataURL') };
  }
  if (file.type.startsWith('video/')) return readVideo(file);
  if (file.type.startsWith('text/') || TEXT_EXT.test(name) || file.type === 'application/json') {
    if (file.size > 400 * 1024) throw new Error('That file is too big to read (max 400 KB of text).');
    return { id: uid(), kind: 'text', name, text: await readAs(file, 'readAsText') };
  }
  if (/\.docx?$/i.test(name)) throw new Error('Word files: please save as PDF first (File → Save as → PDF), then attach the PDF.');
  throw new Error(`I can't read "${name}" yet. Try a photo, PDF, video, or a text/code file.`);
}

/* Videos: keep the original (on this device) for editing, and take a few frames so the AI can "watch" it. */
async function readVideo(file) {
  if (file.size > 300 * 1024 * 1024) throw new Error('That video is too big (max 300 MB).');
  const id = uid();
  await setItem('file:' + id, file); // saved on this device so you can still edit it later
  const url = URL.createObjectURL(file);
  const v = document.createElement('video');
  v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = url;
  try {
    await new Promise((res, rej) => { v.onloadeddata = res; v.onerror = () => rej(new Error("Couldn't open that video")); });
    const duration = await videoLength(v);
    const count = duration > 0 ? Math.min(8, Math.max(3, Math.ceil(duration / 5))) : 1;
    const frames = [];
    for (let i = 0; i < count; i++) {
      const t = duration ? (duration * (i + 0.5)) / count : 0;
      if (duration) await new Promise((res) => { v.onseeked = res; v.currentTime = t; });
      frames.push({ t, data: toJpeg(v, v.videoWidth, v.videoHeight, 640) });
    }
    return { id, kind: 'video', name: file.name || 'video', duration, frames, poster: frames[0]?.data, type: file.type };
  } finally { URL.revokeObjectURL(url); }
}

/* Some videos (screen recordings, some WhatsApp videos) don't store their length: jump to the end to measure it. */
export async function videoLength(v) {
  if (v.duration && isFinite(v.duration)) return v.duration;
  await new Promise((res) => {
    const done = () => { if (isFinite(v.duration)) { v.removeEventListener('durationchange', done); v.removeEventListener('timeupdate', done); res(); } };
    v.addEventListener('durationchange', done); v.addEventListener('timeupdate', done);
    v.currentTime = 1e7;
    setTimeout(res, 4000);
  });
  const d = isFinite(v.duration) ? v.duration : 0;
  v.currentTime = 0;
  return d;
}

/** Converts any picture the phone can show into a plain JPEG Blob (used for video backgrounds). */
export async function toJpegBlob(file, max = 1920) {
  if (/hei[cf]/i.test(file.type) || /\.hei[cf]$/i.test(file.name || '')) {
    throw new Error("That photo is in HEIC format, which can't be used here. Pick another photo, or take a screenshot of it and use the screenshot.");
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await loadImage(url).catch(() => { throw new Error("That photo can't be opened. Please pick a different one (JPG or PNG works best)."); });
    const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * scale); c.height = Math.round(img.naturalHeight * scale);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.9));
  } finally { URL.revokeObjectURL(url); }
}

/** Re-saves a picture as a lighter JPEG (keeps chats small and fast on the phone). */
export async function shrinkImage(blob, max = 1024) {
  const url = URL.createObjectURL(blob);
  try { const img = await loadImage(url); return toJpeg(img, img.naturalWidth, img.naturalHeight, max); }
  finally { URL.revokeObjectURL(url); }
}

export const getVideoFile = (id) => getItem('file:' + id, null);
export const saveBlob = (id, blob) => setItem('file:' + id, blob);

const fmt = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

/** A message as the AI sees it: text plus pictures/documents. `full` = include the actual files. */
export function toApiContent(m, full) {
  const atts = m.attachments || [];
  if (!atts.length) return m.content;
  let text = m.content || '';
  const parts = [];
  for (const a of atts) {
    if (!full) { text += `\n[Attached earlier: ${a.name}]`; continue; }
    if (a.kind === 'image') parts.push({ type: 'image_url', image_url: { url: a.data } });
    else if (a.kind === 'pdf') parts.push({ type: 'image_url', image_url: { url: a.data } });
    else if (a.kind === 'text') text += `\n\n--- File: ${a.name} ---\n${a.text.slice(0, 60000)}\n--- end of file ---`;
    else if (a.kind === 'video') {
      text += `\n\n[Video "${a.name}", ${fmt(a.duration)} long. Below are ${a.frames.length} frames taken at ${a.frames.map((f) => fmt(f.t)).join(', ')}.]`;
      for (const f of a.frames) parts.push({ type: 'image_url', image_url: { url: f.data } });
    }
  }
  if (!parts.length) return text;
  return [{ type: 'text', text: text || 'Please look at this.' }, ...parts];
}

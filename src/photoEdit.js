// AI photo editing ("change the background to a beach", "make it anime", "remove the people behind me").
// The photo is sent at up to 2048 px and comes back at the same size and shape.
import { editImage } from './api.js';

/** Words that mean "change this photo" (not a question about it). */
export const PHOTO_EDIT = /\b(edit|change|make (it|me|this|the|her|him|them|my)|remove|erase|delete|add|replace|turn (it|me|this|the|her|him)|put|convert|restyle|enhance|retouch|swap|fix|restore|colou?rize|blur|brighten|darken|background|anime|cartoon|sketch|painting|ghibli|pixar|sunset|night|winter|snow|beach|studio|portrait mode|wear|wearing|outfit|hair|smile|older|younger)\b/i;
export const isQuestion = (t) => /^\s*(what|who|whom|whose|where|when|why|how|which|is|are|was|were|do|does|did|can you (tell|see|read|explain|describe)|could you (tell|explain|describe)|describe|explain|tell me|read|translate|identify|analy[sz]e)\b/i.test(t) || /\?\s*$/.test(t) && !/^\s*(can|could|would|will) you (please )?(edit|change|make|remove|add|replace|turn|put|convert|fix|restore|blur)/i.test(t);
export const wantsPhotoEdit = (t) => PHOTO_EDIT.test(t) && !isQuestion(t);

/** One-tap AI edits for the photo editor. */
export const AI_QUICK = [
  ['Remove background', 'Remove the background and replace it with clean plain white. Keep the subject exactly the same.'],
  ['Blur background', 'Blur the background like a professional portrait photo with a fast lens. Keep the subject sharp and exactly the same.'],
  ['Studio portrait', 'Make it look like a professional studio portrait with soft flattering light and a smooth grey backdrop. Keep the person exactly the same.'],
  ['Fix & sharpen', 'Restore this photo: make it sharp and clear, fix the lighting and colours, remove noise and blur. Keep everything else the same.'],
  ['Golden hour', 'Make the lighting warm golden-hour sunset light. Keep everything else the same.'],
  ['Night', 'Turn the scene into night time with city lights. Keep the subject the same.'],
  ['Anime', 'Turn this photo into a high quality anime illustration, keeping the same pose, composition and colours.'],
  ['Cartoon 3D', 'Turn this photo into a 3D animated movie style character render, keeping the same pose and composition.'],
];

const loadImg = (blob) => new Promise((res, rej) => {
  const u = URL.createObjectURL(blob), i = new Image();
  i.onload = () => { URL.revokeObjectURL(u); res(i); };
  i.onerror = () => { URL.revokeObjectURL(u); rej(new Error("That photo can't be opened. Please pick a different one (JPG or PNG works best).")); };
  i.src = u;
});

/** Sends the photo with the instruction and returns the edited photo (JPEG blob). */
export async function aiEditPhoto(blob, prompt, signal) {
  const img = await loadImg(blob);
  const long = Math.min(2048, Math.max(1024, Math.max(img.naturalWidth, img.naturalHeight)));
  const k = long / Math.max(img.naturalWidth, img.naturalHeight);
  const w = Math.round((img.naturalWidth * k) / 16) * 16, h = Math.round((img.naturalHeight * k) / 16) * 16;
  const c = Object.assign(document.createElement('canvas'), { width: w, height: h });
  const ctx = c.getContext('2d'); ctx.imageSmoothingQuality = 'high'; ctx.drawImage(img, 0, 0, w, h);
  const input = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.92));
  return editImage(input, prompt, w, h, signal);
}

/** A data URL back into a blob (for photos only kept as a preview). */
export const dataUrlToBlob = async (url) => (await fetch(url)).blob();

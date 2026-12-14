// Talks to the Cloudflare backend (functions/api/[[path]].js), which holds the API keys.

export class NeedsCode extends Error {}

const headers = (json = true) => ({
  ...(json ? { 'Content-Type': 'application/json' } : {}),
  'X-App-Token': localStorage.getItem('kie_code') || '',
});

async function check(res) {
  if (res.status === 401) throw new NeedsCode('Access code needed');
  if (!res.ok) {
    let detail = `Error ${res.status}`;
    try { detail = (await res.json()).detail || detail; } catch { /* not JSON */ }
    throw new Error(detail);
  }
  return res;
}

/** Streams a reply. Calls onText(fullTextSoFar) as it arrives; resolves with { text }.
 *  messages[].content can be text or a list of parts (text + images/documents). task 'code' = coding help. */
export async function streamChat(messages, { system, onText = () => {}, signal, task } = {}) {
  const res = await check(await fetch('/api/chat', {
    method: 'POST', signal, headers: headers(),
    body: JSON.stringify({
      messages: [...(system ? [{ role: 'system', content: system }] : []), ...messages.map(({ role, content }) => ({ role, content }))],
      task,
    }),
  }));

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '', text = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
      if (!chunk.startsWith('data:')) continue;
      const ev = JSON.parse(chunk.slice(5));
      if (ev.type === 'delta') { text += ev.text; onText(cleanup(text)); }
      else if (ev.type === 'error') {
        if (!text) throw new Error(ev.text);
        text += ev.text; onText(cleanup(text));
      }
    }
  }
  return { text: cleanup(text) };
}

/** Creates an image from a description. Returns an image Blob. */
export async function generateImage(prompt, signal) {
  const res = await check(await fetch('/api/image', { method: 'POST', headers: headers(), body: JSON.stringify({ prompt }), signal }));
  return res.blob();
}

/** AI photo edit: photo + instruction → edited photo. */
export async function editImage(blob, prompt, width, height, signal) {
  const f = new FormData();
  f.append('image', blob, 'photo.jpg'); f.append('prompt', prompt); f.append('width', width); f.append('height', height);
  const res = await check(await fetch('/api/image-edit', { method: 'POST', headers: headers(false), body: f, signal }));
  return res.blob();
}

// Questions about programming get a stronger coding model.
const CODE_RE = /```|\b(code|coding|programm?(ing|er)?|function|bug|debug|error|exception|stack ?trace|script|python|javascript|typescript|java|kotlin|swift|html|css|tailwind|react|vue|next\.?js|node\.?js|express|django|flask|sql|database|api|regex|c\+\+|c#|php|laravel|flutter|dart|golang|rust|compile|syntax|algorithm|git|github|npm|docker|linux|terminal|website)\b/i;
export const looksLikeCode = (t) => CODE_RE.test(t);

/** A whole answer at once (used in the background, e.g. for memory). */
export const complete = async (messages) => (await streamChat(messages)).text;

/** Speech → text (Groq Whisper, Gemini as backup). */
export async function transcribe(blob, signal) {
  const fd = new FormData();
  fd.append('audio', blob, 'speech.' + (blob.type.includes('mp4') ? 'mp4' : blob.type.includes('ogg') ? 'ogg' : 'webm'));
  const res = await check(await fetch('/api/transcribe', { method: 'POST', body: fd, headers: headers(false), signal }));
  return (await res.json()).text || '';
}

/** Speech → text with the time of every word (for video captions). */
export async function transcribeWords(wav) {
  const fd = new FormData();
  fd.append('audio', wav, 'speech.wav'); fd.append('words', '1');
  const res = await check(await fetch('/api/transcribe', { method: 'POST', body: fd, headers: headers(false) }));
  return res.json(); // { text, words: [{ w, s, e }] }
}

/** Text → natural-sounding speech (an audio Blob). */
export async function speech(text, voice, signal) {
  const res = await check(await fetch('/api/speech', { method: 'POST', headers: headers(), body: JSON.stringify({ text, voice }), signal }));
  return res.blob();
}

// Some models "think out loud" inside <think> tags: hide that part.
const cleanup = (t) => t.replace(/<think>[\s\S]*?(<\/think>|$)/g, '').trimStart();

/* KIE AI backend: a Cloudflare Pages Function for /api/chat, /api/transcribe (speech → text),
 * /api/speech (text → natural voice) and /api/image (image generation).
 *
 * It holds the secret API keys and tries the AI providers in order (Groq → Gemini → OpenRouter → Mistral),
 * moving to the next one automatically when a free limit runs out. Chats themselves are never stored here:
 * they're saved on each user's device.
 *
 * Secrets (set by deploy.bat from .env, or in Cloudflare → your Pages project → Settings → Variables and Secrets):
 *   GEMINI_API_KEY, GROQ_API_KEY, OPENROUTER_API_KEY, MISTRAL_API_KEY  (any you have)
 *   ACCESS_CODE  (optional password)
 *   GEMINI_MODEL, GROQ_MODEL, OPENROUTER_MODEL, MISTRAL_MODEL  (optional model overrides)
 *   GEMINI_TTS_MODEL, GROQ_STT_MODEL, GROQ_CODE_MODEL  (optional model overrides)
 * Binding: AI (Cloudflare Workers AI, set in wrangler.toml) for free image generation.
 */

const PROVIDERS = [
  { id: 'groq', name: 'Groq', vision: true, docs: false, base: 'https://api.groq.com/openai/v1',
    key: 'GROQ_API_KEY', modelVar: 'GROQ_MODEL', model: 'qwen/qwen3.8-27b', extra: {} },
  { id: 'gemini', name: 'Gemini', vision: true, docs: true, base: 'https://generativelanguage.googleapis.com/v1beta/openai',
    key: 'GEMINI_API_KEY', modelVar: 'GEMINI_MODEL', model: 'gemini-3.5-flash-lite', extra: {} },
  { id: 'openrouter', name: 'OpenRouter', vision: false, base: 'https://openrouter.ai/api/v1',
    key: 'OPENROUTER_API_KEY', modelVar: 'OPENROUTER_MODEL', model: 'meta-llama/llama-3.3-70b-instruct:free', extra: {} },
  { id: 'mistral', name: 'Mistral', vision: false, base: 'https://api.mistral.ai/v1',
    key: 'MISTRAL_API_KEY', modelVar: 'MISTRAL_MODEL', model: 'mistral-small-latest', extra: {} },
];

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const fail = (detail, status = 400) => json({ detail }, status);

function userKeys(request) {
  const out = {};
  for (const p of PROVIDERS) {
    const k = (request.headers.get('x-key-' + p.id) || '').trim();
    if (k) out[p.id] = k;
  }
  return out;
}

function candidates(env, keys, { prefer, vision, docs, code }) {
  let list = [...PROVIDERS];
  if (prefer) list.sort((a, b) => (a.id === prefer ? -1 : 0) - (b.id === prefer ? -1 : 0));
  return list.filter((p) => (!vision || p.vision) && (!docs || p.docs))
    .map((p) => {
      const c = { p, key: keys[p.id] || env[p.key], model: env[p.modelVar] || p.model, extra: p.extra };
      // Coding questions and KIE Pilot (using the PC): a stronger model on Groq (still fast).
      if (code && p.id === 'groq') { c.model = env.GROQ_CODE_MODEL || 'openai/gpt-oss-120b'; c.extra = { reasoning_effort: 'low' }; }
      return c;
    })
    .filter((c) => c.key);
}
const BUSY = 'KIE is very busy right now. Please try again in a minute.';

function shortError(text) {
  try {
    const o = JSON.parse(text); const e = Array.isArray(o) ? o[0] : o;
    return String((e.error && (e.error.message || e.error)) || e.message || text).slice(0, 160);
  } catch { return String(text).slice(0, 160); }
}

/* Stream chat as server-sent events: {type: provider|delta|error|done}. */
async function chat(request, env) {
  let body;
  try { body = await request.json(); } catch { return fail('Bad request'); }
  const messages = Array.isArray(body.messages) ? body.messages.slice(-40) : null;
  if (!messages || !messages.length) return fail('No messages');
  const vision = messages.some((m) => Array.isArray(m.content));
  const docs = vision && messages.some((m) => Array.isArray(m.content) && m.content.some((p) => /^data:application\/pdf/.test(p.image_url?.url || '')));
  const cands = candidates(env, userKeys(request), { prefer: body.prefer, vision, docs, code: body.task === 'code' || body.task === 'pilot' });
  if (!cands.length) return fail("KIE isn't set up yet: no AI key configured.", 503);

  // KIE Pilot asks many small questions quickly. Each model has its own free per-minute limit, so line up several.
  if (body.task === 'pilot') {
    const g = cands.findIndex((c) => c.p.id === 'groq');
    if (g >= 0) cands.splice(g + 1, 0, { ...cands[g], model: 'openai/gpt-oss-20b' }, { ...cands[g], model: env.GROQ_MODEL || cands[g].p.model, extra: {} });
  }

  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const enc = new TextEncoder();
  const emit = (o) => writer.write(enc.encode(`data: ${JSON.stringify(o)}\n\n`));

  (async () => {
    const errors = [];
    let answered = false;
    for (const { p, key, model, extra } of cands) {
      let started = false;
      try {
        const r = await fetch(p.base + '/chat/completions', {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...(p.id === 'openrouter' ? { 'X-Title': 'KIE AI' } : {}) },
          body: JSON.stringify({ model, messages, stream: true, temperature: body.task === 'pilot' ? 0.1 : 0.7, ...extra }),
        });
        if (!r.ok) { errors.push(`${p.name}: HTTP ${r.status} ${shortError(await r.text())}`); continue; }
        const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (data === '[DONE]') continue;
            let o; try { o = JSON.parse(data); } catch { continue; }
            if (o.error) throw new Error(shortError(JSON.stringify(o)));
            const piece = o.choices && o.choices[0] && o.choices[0].delta && o.choices[0].delta.content;
            if (piece) {
              if (!started) { started = true; await emit({ type: 'start' }); }
              await emit({ type: 'delta', text: piece });
            }
          }
        }
        if (started) { answered = true; break; }
        errors.push(`${p.name}: empty response`);
      } catch (e) {
        if (started) { answered = true; await emit({ type: 'error', text: '\n\n[connection dropped]' }); break; }
        errors.push(`${p.name}: ${e.message || e}`);
      }
    }
    try {
      if (!answered) { console.log('all providers failed:', errors.join(' | ')); await emit({ type: 'error', unavailable: true, text: BUSY }); }
      await emit({ type: 'done' });
      await writer.close();
    } catch { /* the browser went away */ }
  })();

  return new Response(readable, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' } });
}

/* Speech → text: Groq Whisper (fast), then Gemini. Audio is not stored anywhere. */
async function transcribe(request, env) {
  let form; try { form = await request.formData(); } catch { return fail('Bad request'); }
  const audio = form.get('audio');
  if (!audio || typeof audio === 'string') return fail('No audio');
  if (audio.size > 20 * 1024 * 1024) return fail('Recording too long', 413);
  const keys = userKeys(request);
  const errors = [];
  const wantWords = form.get('words') === '1'; // word timings, for video captions
  const groq = keys.groq || env.GROQ_API_KEY;
  if (groq) {
    const f = new FormData();
    f.append('file', audio, audio.name || 'speech.webm');
    f.append('model', env.GROQ_STT_MODEL || 'whisper-large-v3-turbo');
    f.append('response_format', wantWords ? 'verbose_json' : 'json');
    if (wantWords) f.append('timestamp_granularities[]', 'word');
    f.append('temperature', '0');
    const r = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: `Bearer ${groq}` }, body: f });
    if (r.ok) {
      const o = await r.json();
      return json({ text: (o.text || '').trim(), ...(wantWords ? { words: (o.words || []).map((w) => ({ w: w.word.trim(), s: w.start, e: w.end })) } : {}) });
    }
    errors.push(`Groq: HTTP ${r.status} ${shortError(await r.text())}`);
  }
  const gem = keys.gemini || env.GEMINI_API_KEY;
  if (gem) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${env.GEMINI_MODEL || 'gemini-3.5-flash-lite'}:generateContent`, {
      method: 'POST', headers: { 'x-goog-api-key': gem, 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [
        { text: 'Transcribe this audio exactly as spoken, in the language spoken. Output only the transcript, or nothing if there is no speech.' },
        { inline_data: { mime_type: (audio.type || 'audio/webm').split(';')[0], data: toBase64(new Uint8Array(await audio.arrayBuffer())) } }] }] }),
    });
    if (r.ok) {
      const parts = (await r.json()).candidates?.[0]?.content?.parts || [];
      return json({ text: parts.map((x) => x.text || '').join('').trim() });
    }
    errors.push(`Gemini: HTTP ${r.status} ${shortError(await r.text())}`);
  }
  console.log('stt failed:', errors.join('; ')); return fail("Couldn't understand the recording. Please try again.", 502);
}

/* Text → speech: Groq PlayAI/Orpheus if enabled on your Groq account, otherwise Gemini's voices.
 * Returns audio/wav. The app falls back to the phone's own voice if this fails. */
const GROQ_VOICE = { Kore: 'autumn', Aoede: 'diana', Leda: 'hannah', Puck: 'austin', Charon: 'daniel', Orus: 'troy' };
let groqVoiceOffUntil = 0; // Groq's voice needs terms accepted on the Groq account; skip it for a while if refused
async function speech(request, env) {
  let body; try { body = await request.json(); } catch { return fail('Bad request'); }
  const text = String(body.text || '').trim().slice(0, 1200);
  if (!text) return fail('No text');
  const voice = GROQ_VOICE[body.voice] ? body.voice : 'Kore';
  const keys = userKeys(request);
  const errors = [];
  const groq = keys.groq || env.GROQ_API_KEY;
  if (groq && env.GROQ_TTS !== 'off' && Date.now() > groqVoiceOffUntil) {
    const r = await fetch('https://api.groq.com/openai/v1/audio/speech', {
      method: 'POST', headers: { Authorization: `Bearer ${groq}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: env.GROQ_TTS_MODEL || 'canopylabs/orpheus-v1-english', voice: GROQ_VOICE[voice], input: text, response_format: 'wav' }),
    });
    if (r.ok) return new Response(r.body, { headers: { 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store' } });
    errors.push(`Groq: HTTP ${r.status}`);
    groqVoiceOffUntil = Date.now() + 30 * 60 * 1000;
  }
  const gem = keys.gemini || env.GEMINI_API_KEY;
  if (gem) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-lite-tts'}:generateContent`, {
      method: 'POST', headers: { 'x-goog-api-key': gem, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text }] }],
        generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } },
      }),
    });
    if (r.ok) {
      const part = ((await r.json()).candidates?.[0]?.content?.parts || []).find((p) => p.inlineData || p.inline_data);
      const data = part && (part.inlineData || part.inline_data);
      if (data?.data) {
        let bytes = fromBase64(data.data);
        const mime = data.mimeType || data.mime_type || '';
        if (!/wav/i.test(mime)) bytes = pcmToWav(bytes, +(mime.match(/rate=(\d+)/) || [0, 24000])[1]);
        return new Response(bytes, { headers: { 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store' } });
      }
      errors.push('Gemini: no audio');
    } else errors.push(`Gemini: HTTP ${r.status} ${shortError(await r.text())}`);
  }
  console.log('tts failed:', errors.join('; ')); return fail('Voice unavailable', 502);
}

/* Image generation: Cloudflare Workers AI (FLUX, free daily allowance), backup: Pollinations. Returns a JPEG/PNG. */
async function image(request, env) {
  let body; try { body = await request.json(); } catch { return fail('Bad request'); }
  const prompt = String(body.prompt || '').trim().slice(0, 1500);
  if (!prompt) return fail('Describe the image you want');
  const errors = [];
  if (env.AI) {
    try {
      const out = await env.AI.run(env.IMAGE_MODEL || '@cf/black-forest-labs/flux-1-schnell', { prompt, steps: 6 });
      const b64 = out?.image;
      if (b64) return new Response(fromBase64(b64), { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' } });
      errors.push('workers-ai: no image');
    } catch (e) { errors.push('workers-ai: ' + (e.message || e)); }
  } else errors.push('workers-ai: no AI binding');
  try {
    const seed = Math.floor(Math.random() * 1e9);
    const r = await fetch(`https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=1024&height=1024&nologo=true&seed=${seed}`);
    if (r.ok && (r.headers.get('content-type') || '').startsWith('image/')) {
      return new Response(r.body, { headers: { 'Content-Type': r.headers.get('content-type'), 'Cache-Control': 'no-store' } });
    }
    errors.push('pollinations: HTTP ' + r.status);
  } catch (e) { errors.push('pollinations: ' + (e.message || e)); }
  console.log('image failed:', errors.join(' | '));
  return fail("Couldn't create the image right now. Please try again in a minute.", 502);
}

/** AI photo editing: { image (JPEG/PNG file), prompt } → edited JPEG. Uses FLUX.2 [klein] on Workers AI. */
async function imageEdit(request, env) {
  let form; try { form = await request.formData(); } catch { return fail('Bad request'); }
  const img = form.get('image'), prompt = String(form.get('prompt') || '').trim().slice(0, 1500);
  if (!img || typeof img === 'string') return fail('Attach a photo to edit');
  if (!prompt) return fail('Say how to change the photo');
  if (!env.AI) return fail('Photo editing is not set up', 500);
  const w = Math.min(2048, Math.max(256, Math.round((+form.get("width") || 1024) / 16) * 16));
  const h = Math.min(2048, Math.max(256, Math.round((+form.get("height") || 1024) / 16) * 16));
  const errors = [];
  for (const model of [env.EDIT_MODEL || '@cf/black-forest-labs/flux-2-klein-9b', '@cf/black-forest-labs/flux-2-klein-4b']) {
    for (const field of ['input_image_0', 'input_image']) {
      try {
        const f = new FormData();
        f.append('prompt', prompt);
        f.append(field, new Blob([await img.arrayBuffer()], { type: img.type || 'image/jpeg' }), 'photo.jpg');
        f.append('width', String(w)); f.append('height', String(h));
        const r = new Response(f);
        const out = await env.AI.run(model, { multipart: { body: r.body, contentType: r.headers.get('content-type') } });
        const b64 = out?.image;
        if (b64) return new Response(fromBase64(b64.replace(/^data:[^,]+,/, '')), { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store', 'X-Edit': field } });
        errors.push(`${model} ${field}: no image`);
      } catch (e) { errors.push(`${model} ${field}: ${e.message || e}`); }
    }
  }
  console.log('image edit failed:', errors.join(' | '));
  return fail("Couldn't edit the photo right now. Please try again in a minute.", 502);
}

function toBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function fromBase64(b64) {
  const bin = atob(b64); const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function pcmToWav(pcm, rate) { // 16-bit mono PCM → WAV
  const h = new DataView(new ArrayBuffer(44));
  const str = (o, t) => [...t].forEach((c, i) => h.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF'); h.setUint32(4, 36 + pcm.length, true); str(8, 'WAVE'); str(12, 'fmt ');
  h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, 1, true); h.setUint32(24, rate, true);
  h.setUint32(28, rate * 2, true); h.setUint16(32, 2, true); h.setUint16(34, 16, true); str(36, 'data'); h.setUint32(40, pcm.length, true);
  const out = new Uint8Array(44 + pcm.length); out.set(new Uint8Array(h.buffer)); out.set(pcm, 44);
  return out;
}

export async function onRequest(context) {
  const { request, env, params } = context;
  const path = '/' + [].concat(params.path || []).join('/');

  if (path === '/health') return json({ ok: true });

  if (env.ACCESS_CODE) {
    const tok = request.headers.get('x-app-token') || '';
    if (tok !== env.ACCESS_CODE) return fail('unauthorized', 401);
  }

  if (path === '/chat' && request.method === 'POST') return chat(request, env);
  if (path === '/transcribe' && request.method === 'POST') return transcribe(request, env);
  if (path === '/speech' && request.method === 'POST') return speech(request, env);
  if (path === '/image' && request.method === 'POST') return image(request, env);
  if (path === '/image-edit' && request.method === 'POST') return imageEdit(request, env);
  return fail('Not found', 404);
}

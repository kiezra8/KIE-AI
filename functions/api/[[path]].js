/* KIE AI cloud backend: a Cloudflare Pages Function, so the app works straight away with no PC.
 *
 * It does the parts that need secret API keys: chat (Gemini → Groq → OpenRouter → Mistral, with
 * automatic fallback) and speech-to-text. Everything else (your AIs, chats, knowledge files) is
 * stored in the browser on your device. Phone control and voice ID need the KIE PC app.
 *
 * Secrets (Cloudflare dashboard → your Pages project → Settings → Variables and Secrets):
 *   GEMINI_API_KEY, GROQ_API_KEY, OPENROUTER_API_KEY, MISTRAL_API_KEY  (any you have)
 *   ACCESS_CODE  (optional: a password; strongly recommended so strangers can't use your quota)
 *   GEMINI_MODEL, GROQ_MODEL, OPENROUTER_MODEL, MISTRAL_MODEL  (optional model overrides)
 */

const PROVIDERS = [
  { id: 'groq', name: 'Groq', vision: false, base: 'https://api.groq.com/openai/v1',
    key: 'GROQ_API_KEY', modelVar: 'GROQ_MODEL', model: 'qwen/qwen3.8-27b', extra: {} },
  { id: 'gemini', name: 'Gemini', vision: true, base: 'https://generativelanguage.googleapis.com/v1beta/openai',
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

function candidates(env, keys, prefer, vision) {
  let list = [...PROVIDERS];
  if (prefer) list.sort((a, b) => (a.id === prefer ? -1 : 0) - (b.id === prefer ? -1 : 0));
  return list.filter((p) => !vision || p.vision)
    .map((p) => ({ p, key: keys[p.id] || env[p.key], model: env[p.modelVar] || p.model }))
    .filter((c) => c.key);
}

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
  const cands = candidates(env, userKeys(request), body.prefer, vision);
  if (!cands.length) {
    return fail(vision ? 'Images need a Gemini key.' : 'No AI key configured. Add GEMINI_API_KEY or GROQ_API_KEY in Cloudflare, or your own key in Settings → API keys.', 503);
  }

  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const enc = new TextEncoder();
  const emit = (o) => writer.write(enc.encode(`data: ${JSON.stringify(o)}\n\n`));

  (async () => {
    const errors = [];
    let answered = false;
    for (const { p, key, model } of cands) {
      let started = false;
      try {
        const r = await fetch(p.base + '/chat/completions', {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...(p.id === 'openrouter' ? { 'X-Title': 'KIE AI' } : {}) },
          body: JSON.stringify({ model, messages, stream: true, temperature: 0.7, ...p.extra }),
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
              if (!started) { started = true; await emit({ type: 'provider', id: p.id, name: p.name, model }); }
              await emit({ type: 'delta', text: piece });
            }
          }
        }
        if (started) { answered = true; break; }
        errors.push(`${p.name}: empty response`);
      } catch (e) {
        if (started) { answered = true; await emit({ type: 'error', text: `\n\n[${p.name} connection dropped]` }); break; }
        errors.push(`${p.name}: ${e.message || e}`);
      }
    }
    try {
      if (!answered) await emit({ type: 'error', unavailable: true, text: 'All AI providers are unavailable right now:\n- ' + errors.join('\n- ') });
      await emit({ type: 'done' });
      await writer.close();
    } catch { /* the browser went away */ }
  })();

  return new Response(readable, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' } });
}

/* Speech-to-text: Groq Whisper, then Gemini. */
async function transcribe(request, env) {
  const form = await request.formData();
  const audio = form.get('audio');
  if (!audio) return fail('No audio');
  const keys = userKeys(request);
  const lang = (form.get('language') || '').toString();
  const errors = [];
  const groq = keys.groq || env.GROQ_API_KEY;
  if (groq) {
    const f = new FormData();
    f.append('file', audio, 'speech.wav');
    f.append('model', env.GROQ_STT_MODEL || 'whisper-large-v3-turbo');
    f.append('response_format', 'json');
    f.append('temperature', '0');
    if (lang) f.append('language', lang);
    const r = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: `Bearer ${groq}` }, body: f });
    if (r.ok) return json({ text: ((await r.json()).text || '').trim(), rejected: false, score: null, provider: 'Groq Whisper' });
    errors.push(`Groq: HTTP ${r.status}`);
  }
  const gem = keys.gemini || env.GEMINI_API_KEY;
  if (gem) {
    const bytes = new Uint8Array(await audio.arrayBuffer());
    let bin = ''; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    const model = env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST', headers: { 'x-goog-api-key': gem, 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [
        { text: 'Transcribe this audio exactly as spoken. Output only the transcript, or nothing if there is no speech.' },
        { inline_data: { mime_type: 'audio/wav', data: btoa(bin) } }] }] }),
    });
    if (r.ok) {
      const parts = ((await r.json()).candidates?.[0]?.content?.parts) || [];
      return json({ text: parts.map((x) => x.text || '').join('').trim(), rejected: false, score: null, provider: 'Gemini' });
    }
    errors.push(`Gemini: HTTP ${r.status}`);
  }
  return fail(errors.join('; ') || 'No speech-to-text key (Groq or Gemini) configured.', 502);
}

export async function onRequest(context) {
  const { request, env, params } = context;
  const path = '/' + [].concat(params.path || []).join('/');

  if (path === '/health') return json({ ok: true, mode: 'cloud' });

  if (env.ACCESS_CODE) {
    const tok = request.headers.get('x-app-token') || '';
    if (tok !== env.ACCESS_CODE) return fail('unauthorized', 401);
  }

  if (path === '/config' && request.method === 'GET') {
    const keys = userKeys(request);
    return json({
      mode: 'cloud', needs_code: !!env.ACCESS_CODE,
      providers: PROVIDERS.map((p) => ({ id: p.id, name: p.name, model: env[p.modelVar] || p.model, vision: p.vision,
        server_key: !!env[p.key], user_key: !!keys[p.id] })),
      stt: !!(keys.groq || keys.gemini || env.GROQ_API_KEY || env.GEMINI_API_KEY), voice_id: false, adb: false,
    });
  }
  if (path === '/chat' && request.method === 'POST') return chat(request, env);
  if (path === '/transcribe' && request.method === 'POST') return transcribe(request, env);
  return fail('This needs the KIE PC app. Run start.bat on your PC and connect it in Settings → Connection.', 501);
}

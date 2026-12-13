/* KIE AI backend: a Cloudflare Pages Function that answers /api/chat.
 *
 * It holds the secret API keys and tries the AI providers in order (Groq → Gemini → OpenRouter → Mistral),
 * moving to the next one automatically when a free limit runs out. Chats themselves are never stored here:
 * they're saved on each user's device.
 *
 * Secrets (set by deploy.bat from .env, or in Cloudflare → your Pages project → Settings → Variables and Secrets):
 *   GEMINI_API_KEY, GROQ_API_KEY, OPENROUTER_API_KEY, MISTRAL_API_KEY  (any you have)
 *   ACCESS_CODE  (optional password)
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
    return fail(vision ? 'Images need a Gemini key.' : 'No AI key configured. Add GEMINI_API_KEY or GROQ_API_KEY to .env and run deploy.bat again.', 503);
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

export async function onRequest(context) {
  const { request, env, params } = context;
  const path = '/' + [].concat(params.path || []).join('/');

  if (path === '/health') return json({ ok: true });

  if (env.ACCESS_CODE) {
    const tok = request.headers.get('x-app-token') || '';
    if (tok !== env.ACCESS_CODE) return fail('unauthorized', 401);
  }

  if (path === '/chat' && request.method === 'POST') return chat(request, env);
  return fail('Not found', 404);
}

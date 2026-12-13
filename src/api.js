// Talks to the Cloudflare backend (functions/api/[[path]].js), which holds the API keys.

export class NeedsCode extends Error {}

const SYSTEM = 'You are KIE, a friendly and helpful AI assistant. Answer clearly. Use Markdown when it helps.';

/** Streams a reply. Calls onText(fullTextSoFar) as it arrives; resolves with { text, provider }. */
export async function streamChat(messages, { onText, signal }) {
  const res = await fetch('/api/chat', {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json', 'X-App-Token': localStorage.getItem('kie_code') || '' },
    body: JSON.stringify({
      messages: [{ role: 'system', content: SYSTEM }, ...messages.map(({ role, content }) => ({ role, content }))],
    }),
  });
  if (res.status === 401) throw new NeedsCode('Access code needed');
  if (!res.ok) {
    let detail = `Error ${res.status}`;
    try { detail = (await res.json()).detail || detail; } catch { /* not JSON */ }
    throw new Error(detail);
  }

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '', text = '', provider = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
      if (!chunk.startsWith('data:')) continue;
      const ev = JSON.parse(chunk.slice(5));
      if (ev.type === 'provider') provider = ev.name;
      else if (ev.type === 'delta') { text += ev.text; onText(cleanup(text)); }
      else if (ev.type === 'error') {
        if (!text) throw new Error(ev.text);
        text += ev.text; onText(cleanup(text));
      }
    }
  }
  return { text: cleanup(text), provider };
}

// Some models "think out loud" inside <think> tags: hide that part.
const cleanup = (t) => t.replace(/<think>[\s\S]*?(<\/think>|$)/g, '').trimStart();

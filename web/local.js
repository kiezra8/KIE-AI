/* Cloud mode storage: when KIE runs from Cloudflare (no PC server), your AIs, chats and knowledge
   files are kept in this browser (IndexedDB). Only the AI request itself goes to the cloud function. */
(() => {
  let dbp;
  const idb = () => dbp || (dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open('kie-local', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }));
  async function get(key, dflt) {
    const db = await idb();
    return new Promise((res) => {
      const r = db.transaction('kv').objectStore('kv').get(key);
      r.onsuccess = () => res(r.result ?? dflt); r.onerror = () => res(dflt);
    });
  }
  async function set(key, val) {
    const db = await idb();
    return new Promise((res, rej) => {
      const tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').put(val, key);
      tx.oncomplete = res; tx.onerror = () => rej(tx.error);
    });
  }
  async function del(key) {
    const db = await idb();
    return new Promise((res) => { const tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').delete(key); tx.oncomplete = res; tx.onerror = res; });
  }

  const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
  const now = () => Date.now() / 1000;
  const DEFAULT_PROMPT = "You are KIE, a friendly, capable personal assistant. Answer clearly and concisely, use Markdown when it helps (lists, code blocks), and ask a short follow-up question when a request is ambiguous. If you don't know something, say so.";

  async function personas() {
    let list = await get('personas', null);
    if (!list) {
      list = [{ id: 'default', name: 'KIE', avatar: '🤖', system_prompt: DEFAULT_PROMPT, provider: 'auto', speak: 0, created: now() }];
      await set('personas', list);
    }
    return list;
  }
  const convs = () => get('convs', []);

  // ---------- knowledge files ----------
  function chunkText(text, size = 900, overlap = 150) {
    text = text.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    const out = []; let i = 0;
    while (i < text.length) {
      let end = Math.min(text.length, i + size);
      if (end < text.length) {
        let cut = text.lastIndexOf('\n', end); if (cut < i + size / 2) cut = text.lastIndexOf('. ', end);
        if (cut >= i + size / 2) end = cut + 1;
      }
      const piece = text.slice(i, end).trim(); if (piece) out.push(piece);
      if (end >= text.length) break;
      i = Math.max(end - overlap, i + 1);
    }
    return out;
  }
  async function extractText(file) {
    if (/\.pdf$/i.test(file.name)) {
      const pdfjs = await import('https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs');
      pdfjs.GlobalWorkerOptions.workerSrc = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs';
      const doc = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
      let text = '';
      for (let p = 1; p <= doc.numPages; p++) {
        const c = await (await doc.getPage(p)).getTextContent();
        text += c.items.map((x) => x.str).join(' ') + '\n';
      }
      return text;
    }
    return file.text();
  }

  // ---------- chat helpers ----------
  async function prepareChat({ convId, personaId, text, images }) {
    const ps = await personas();
    const p = ps.find((x) => x.id === personaId) || ps[0];
    let list = await convs(); let isNew = false;
    if (!convId || !list.some((c) => c.id === convId)) {
      convId = uid(); isNew = true;
      list.unshift({ id: convId, persona_id: p.id, title: (text || 'Image').replace(/\n/g, ' ').slice(0, 60), created: now(), updated: now() });
      await set('convs', list);
    }
    const history = (await get('msgs:' + convId, [])).slice(-20);
    const parts = [p.system_prompt || DEFAULT_PROMPT, `Your name is ${p.name}.`, `Current date and time: ${new Date().toLocaleString()}.`];
    const kn = (await get('kn:' + p.id, [])).map((k) => ({ ...k }));
    const hits = text ? window.KIEOffline.search(kn, text, 4) : [];
    if (hits.length) parts.push("Relevant excerpts from the user's knowledge files. Use them when they help answer, and mention the file name when you rely on one:\n---\n" +
      hits.map((h) => `[${h.filename}]\n${h.text}`).join('\n\n') + '\n---');
    const messages = [{ role: 'system', content: parts.join('\n\n') }, ...history.map((m) => ({ role: m.role, content: m.content }))];
    messages.push(images && images.length
      ? { role: 'user', content: [{ type: 'text', text: text || "What's in this image?" }, ...images.slice(0, 4).map((u) => ({ type: 'image_url', image_url: { url: u } }))] }
      : { role: 'user', content: text });
    await addMessage(convId, 'user', text + (images && images.length ? `\n\n[${images.length} image(s) attached]` : ''));
    return { convId, isNew, messages, prefer: p.provider !== 'auto' ? p.provider : '' };
  }
  async function addMessage(convId, role, content, provider = null) {
    const msgs = await get('msgs:' + convId, []);
    msgs.push({ role, content, provider, created: now() });
    await set('msgs:' + convId, msgs);
    const list = await convs(); const c = list.find((x) => x.id === convId);
    if (c) { c.updated = now(); list.sort((a, b) => b.updated - a.updated); await set('convs', list); }
  }

  async function snapshot() {
    const ps = await personas();
    const knowledge = [];
    for (const p of ps) for (const k of await get('kn:' + p.id, [])) knowledge.push({ persona_id: p.id, filename: k.filename, text: k.text });
    const list = (await convs()).slice(0, 30); const qa = [];
    for (const c of list) {
      c.messages = (await get('msgs:' + c.id, [])).slice(-60);
      c.messages.forEach((m, i) => {
        const n = c.messages[i + 1];
        if (m.role === 'user' && n && n.role === 'assistant' && !n.content.startsWith('📴')) qa.push({ q: m.content.slice(0, 1000), a: n.content.slice(0, 4000) });
      });
    }
    return { personas: ps, knowledge, qa, conversations: list };
  }

  const PC_ONLY = 'This needs the KIE PC app. Run start.bat on your PC and connect it in Settings → Connection.';
  const err = (m) => { throw new Error(m); };

  /* Handles the app's /api/... calls locally. */
  async function handle(path, opts = {}) {
    const method = (opts.method || 'GET').toUpperCase();
    const body = typeof opts.body === 'string' ? JSON.parse(opts.body) : opts.body;
    const url = new URL(path, location.origin); const pth = url.pathname;
    let m;

    if (pth === '/api/personas' && method === 'GET') return personas();
    if (pth === '/api/personas' && method === 'POST') {
      const list = await personas();
      const p = { id: uid(), name: (body.name || 'My AI').slice(0, 40), avatar: body.avatar || '🤖', system_prompt: body.system_prompt || '', provider: body.provider || 'auto', speak: body.speak ? 1 : 0, created: now() };
      list.push(p); await set('personas', list); return p;
    }
    if ((m = pth.match(/^\/api\/personas\/([^/]+)$/))) {
      const list = await personas(); const i = list.findIndex((x) => x.id === m[1]);
      if (i < 0) err('AI not found');
      if (method === 'PUT') { list[i] = { ...list[i], ...body, name: (body.name || 'My AI').slice(0, 40), speak: body.speak ? 1 : 0 }; await set('personas', list); return list[i]; }
      if (method === 'DELETE') { if (m[1] === 'default') err('The default assistant can be edited but not deleted'); list.splice(i, 1); await set('personas', list); await del('kn:' + m[1]); return { ok: true }; }
    }
    if ((m = pth.match(/^\/api\/personas\/([^/]+)\/knowledge$/))) {
      const key = 'kn:' + m[1]; const kn = await get(key, []);
      if (method === 'GET') {
        const counts = {}; kn.forEach((k) => (counts[k.filename] = (counts[k.filename] || 0) + 1));
        return Object.entries(counts).map(([filename, chunks]) => ({ filename, chunks }));
      }
      if (method === 'POST') {
        const file = body.get('file');
        const chunks = chunkText(await extractText(file));
        if (!chunks.length) err('No text found in that file');
        await set(key, [...kn.filter((k) => k.filename !== file.name), ...chunks.map((text) => ({ filename: file.name, text }))]);
        return { filename: file.name, chunks: chunks.length };
      }
      if (method === 'DELETE') { const f = url.searchParams.get('filename'); await set(key, kn.filter((k) => k.filename !== f)); return { ok: true }; }
    }

    if (pth === '/api/conversations' && method === 'GET') return convs();
    if (pth === '/api/conversations' && method === 'POST') {
      const list = await convs(); const c = { id: uid(), persona_id: body.persona_id, title: (body.title || 'New chat').slice(0, 80), created: now(), updated: now() };
      list.unshift(c); await set('convs', list); return { id: c.id };
    }
    if ((m = pth.match(/^\/api\/conversations\/([^/]+)$/))) {
      const list = await convs(); const c = list.find((x) => x.id === m[1]);
      if (method === 'GET') { if (!c) err('Chat not found'); return { ...c, messages: await get('msgs:' + c.id, []) }; }
      if (method === 'PATCH') { if (c) c.title = (body.title || 'Untitled').slice(0, 80); await set('convs', list); return { ok: true }; }
      if (method === 'DELETE') { await set('convs', list.filter((x) => x.id !== m[1])); await del('msgs:' + m[1]); return { ok: true }; }
    }
    if ((m = pth.match(/^\/api\/conversations\/([^/]+)\/messages$/)) && method === 'POST') {
      await addMessage(m[1], body.role, body.content); return { ok: true };
    }

    if (pth === '/api/sync') return snapshot();
    const V = window.KIEVoiceID;
    if (pth === '/api/settings') return { phone_confirm: 'risky', phone_vision: false, voice: V ? V.settings() : { lock: false, threshold: 0.5 } };
    // Voice ID runs entirely on this device (voice-id.js); voiceprints stay in this browser/app.
    if (pth === '/api/voice' && method === 'GET') return V ? { available: true, cloud: true, onDevice: true, samples: V.samples().length, ...V.settings() } : { available: false, cloud: true, samples: 0, lock: false, threshold: 0.5 };
    if (pth.startsWith('/api/voice')) {
      if (!V) err('Voice ID could not load on this device');
      if (pth === '/api/voice' && method === 'DELETE') { V.reset(); return { ok: true }; }
      if (pth === '/api/voice/settings') return V.saveSettings(body.lock, body.threshold);
      if (pth === '/api/voice/enroll') return { samples: await V.enroll(body.get('audio')) };
      if (pth === '/api/voice/test') {
        if (!V.samples().length) err('Record a few voice samples first');
        const score = await V.verify(body.get('audio'));
        return { score: +score.toFixed(3), match: score >= V.settings().threshold };
      }
    }
    if (pth === '/api/phone/status') return { adb: null, cloud: true, devices: [], selected: null };
    err(PC_ONLY);
  }

  window.KIELocal = { handle, prepareChat, addMessage, isLocalRoute: (p) => /^\/api\/(personas|conversations|settings|sync|voice|phone)/.test(p) };
})();

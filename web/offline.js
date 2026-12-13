/* Offline mode: keeps a copy of your AIs, knowledge files and past chats on this device
   (IndexedDB) and answers from them with on-device keyword search when the server or the
   internet can't be reached. Offline chats are queued and uploaded when you're back online. */
(() => {
  // ---------- tiny IndexedDB key-value store ----------
  let dbp;
  function idb() {
    if (!dbp) dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open('kie-offline', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('kv');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbp;
  }
  async function get(key, dflt = null) {
    const db = await idb();
    return new Promise((resolve) => {
      const r = db.transaction('kv').objectStore('kv').get(key);
      r.onsuccess = () => resolve(r.result ?? dflt);
      r.onerror = () => resolve(dflt);
    });
  }
  async function set(key, val) {
    const db = await idb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').put(val, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  // ---------- on-device search (BM25, same as the server) ----------
  const STOP = new Set(`a an the and or but if of to in on at for with by from is are was were be been being it its this that
    these those as i you he she we they me my your our their what which who whom how when where why do does did not no yes
    can could should would will just so than then there here about into over under up down out also very please tell`.split(/\s+/));
  const tokens = (t) => (t.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).filter((w) => w.length > 1 && !STOP.has(w));

  function search(docs, query, k = 3) {
    const q = [...new Set(tokens(query))];
    if (!q.length || !docs.length) return [];
    const tfs = docs.map((d) => {
      const m = new Map();
      for (const w of tokens(d.text)) m.set(w, (m.get(w) || 0) + 1);
      return m;
    });
    const lens = tfs.map((m) => [...m.values()].reduce((a, b) => a + b, 0) || 1);
    const avg = lens.reduce((a, b) => a + b, 0) / docs.length || 1;
    const df = new Map(q.map((w) => [w, tfs.filter((m) => m.has(w)).length]));
    const k1 = 1.5, b = 0.75, N = docs.length;
    return docs.map((d, i) => {
      let s = 0;
      for (const w of q) {
        const tf = tfs[i].get(w) || 0;
        if (!tf) continue;
        const idf = Math.log(1 + (N - df.get(w) + 0.5) / (df.get(w) + 0.5));
        s += idf * tf * (k1 + 1) / (tf + k1 * (1 - b + b * lens[i] / avg));
      }
      return { d, s };
    }).filter((x) => x.s > 0).sort((a, b) => b.s - a.s).slice(0, k).map((x) => x.d);
  }

  const clip = (t, n) => (t.length > n ? t.slice(0, n).replace(/\s+\S*$/, '') + '…' : t);

  async function answer(personaId, query) {
    const snap = await get('snapshot', {});
    const docs = [
      ...(snap.knowledge || []).filter((k) => k.persona_id === personaId)
        .map((k) => ({ source: '📄 ' + k.filename, text: k.text })),
      ...(snap.qa || []).map((x) => ({ source: '💬 Past chat: “' + clip(x.q, 60) + '”', text: x.q + '\n' + x.a, show: x.a })),
      ...((await get('pending', [])).map((x) => ({ source: '💬 Offline chat: “' + clip(x.q, 60) + '”', text: x.q + '\n' + x.a, show: x.a }))
        .filter((x) => !x.show.startsWith('📴'))),
    ];
    const hits = search(docs, query, 3);
    if (!hits.length) {
      return '📴 **Offline.** I can\'t reach the AI right now, and I found nothing about that in your saved files or past chats on this device.\n\n' +
        'Try different keywords, or ask again when you\'re back online.';
    }
    return '📴 **Offline answer.** I can\'t reach the AI right now, so here\'s the most relevant information saved on this device:\n\n' +
      hits.map((h) => `> ${clip((h.show || h.text).replace(/\n+/g, ' '), 700)}\n\n*${h.source}*`).join('\n\n');
  }

  // ---------- sync with the server ----------
  async function sync(api) {
    const snap = await api('/api/sync');
    snap.synced = Date.now();
    await set('snapshot', snap);
    return snap;
  }
  const snapshot = () => get('snapshot', null);

  async function queue(item) {
    const p = await get('pending', []);
    p.push({ ...item, t: Date.now() });
    await set('pending', p);
  }
  /* Upload chats made while offline. Returns the number of messages uploaded. */
  async function flush(api) {
    const p = await get('pending', []);
    if (!p.length) return 0;
    const byPersona = {};
    for (const m of p) (byPersona[m.persona_id] = byPersona[m.persona_id] || []).push(m);
    for (const [persona_id, msgs] of Object.entries(byPersona)) {
      const title = '📴 Offline chat ' + new Date(msgs[0].t).toLocaleDateString();
      const { id } = await api('/api/conversations', { method: 'POST', body: { persona_id, title } });
      for (const m of msgs) {
        await api(`/api/conversations/${id}/messages`, { method: 'POST', body: { role: 'user', content: m.q } });
        await api(`/api/conversations/${id}/messages`, { method: 'POST', body: { role: 'assistant', content: m.a } });
      }
    }
    await set('pending', []);
    return p.length;
  }

  window.KIEOffline = { answer, sync, snapshot, queue, flush, search };
})();

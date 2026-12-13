/* KIE AI web app */
(() => {
  const { Recorder, Listener, TTS } = window.KIEAudio;
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const PROVIDERS = [
    { id: 'gemini', name: 'Gemini', url: 'https://aistudio.google.com/apikey', note: 'also does voice & images' },
    { id: 'groq', name: 'Groq', url: 'https://console.groq.com/keys', note: 'fast; also does voice' },
    { id: 'openrouter', name: 'OpenRouter', url: 'https://openrouter.ai/keys', note: 'free models' },
    { id: 'mistral', name: 'Mistral', url: 'https://console.mistral.ai/api-keys', note: 'free tier' },
  ];
  const LS = window.localStorage;
  const pref = (k, d) => (LS.getItem('kie_' + k) ?? d);
  const setPref = (k, v) => LS.setItem('kie_' + k, v);

  const state = {
    token: pref('token', ''), server: pref('server', ''), personas: [], convs: [], convId: null,
    personaId: pref('persona', 'default'), mode: pref('mode', 'chat'),
    images: [], busy: false, abort: null, editingPersona: null,
    handsFree: false, listener: null, followUntil: 0, pendingVoice: null,
  };

  // "" = the KIE server that served this page. When the page is hosted elsewhere
  // (e.g. Cloudflare Pages) this is the server's public address, e.g. a tunnel URL.
  const normServer = (s) => {
    s = (s || '').trim().replace(/\/+$/, '');
    if (s && !/^https?:\/\//i.test(s)) s = 'https://' + s;
    return s.replace(/\/#.*$/, '');
  };

  // Token (and optionally the server address) can arrive in the URL hash: #token=...&server=...
  if (location.hash.includes('token=') || location.hash.includes('server=')) {
    const h = new URLSearchParams(location.hash.slice(1));
    if (h.get('token')) { state.token = h.get('token'); setPref('token', state.token); }
    if (h.get('server')) { state.server = normServer(h.get('server')); setPref('server', state.server); }
    history.replaceState(null, '', location.pathname);
  }

  // ======================= utilities =======================
  function toast(msg, bad = false) {
    const t = $('#toast');
    t.textContent = msg; t.classList.toggle('bad', bad); t.classList.add('show');
    clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('show'), 3500);
  }
  const status = (s) => { $('#status').textContent = s || ''; };
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function keyHeaders() {
    const h = {};
    for (const p of PROVIDERS) { const k = pref('key_' + p.id, ''); if (k) h['X-Key-' + p.id] = k; }
    return h;
  }

  async function api(path, opts = {}) {
    // Cloud mode (Cloudflare, no PC): your AIs and chats live in this browser.
    if (state.cloud && KIELocal.isLocalRoute(path)) return KIELocal.handle(path, opts);
    const headers = { 'X-App-Token': state.token, ...keyHeaders(), ...(opts.headers || {}) };
    let body = opts.body;
    if (body && !(body instanceof FormData) && typeof body !== 'string') {
      body = JSON.stringify(body); headers['Content-Type'] = 'application/json';
    }
    let r;
    try {
      r = await fetch(state.server + path, { method: opts.method || 'GET', headers, body, signal: opts.signal });
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      goOffline();
      const err = new Error(`Can't reach the KIE server${state.server ? ' at ' + state.server : ''}. Is it running?`);
      err.offline = true;
      throw err;
    }
    if (state.offline && path !== '/api/health') goOnline();
    if (r.status === 401) { showLogin(); throw new Error('Access token needed'); }
    if (!r.ok) {
      let m = r.statusText;
      try { const j = await r.json(); m = typeof j.detail === 'string' ? j.detail : JSON.stringify(j.detail); } catch {}
      throw new Error(m || 'HTTP ' + r.status);
    }
    return opts.raw ? r : r.json();
  }

  // ---------- tiny, safe markdown ----------
  function inline(s) {
    return s
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\w)/g, '$1<em>$2</em>')
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
      .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank" rel="noopener">$2</a>');
  }
  function md(src) {
    const blocks = [];
    src = src.replace(/```[\w+-]*\n?([\s\S]*?)(```|$)/g, (m, code) => {
      blocks.push(`<pre><code>${esc(code.replace(/\n$/, ''))}</code><button class="copy">Copy</button></pre>`);
      return `\n\u0000${blocks.length - 1}\u0000\n`;
    });
    const lines = esc(src).split('\n');
    const out = []; let list = null, table = null;
    const closeList = () => { if (list) { out.push(`</${list}>`); list = null; } };
    const closeTable = () => {
      if (!table) return;
      const rows = table.filter((r) => !/^\|?\s*:?-{2,}/.test(r));
      const cells = (r) => r.replace(/^\||\|$/g, '').split('|').map((c) => inline(c.trim()));
      out.push('<table>' + rows.map((r, i) => '<tr>' + cells(r).map((c) => i ? `<td>${c}</td>` : `<th>${c}</th>`).join('') + '</tr>').join('') + '</table>');
      table = null;
    };
    for (const line of lines) {
      let m;
      const t = line.trim();
      if (t.startsWith('|')) { closeList(); (table = table || []).push(t); continue; }
      closeTable();
      if (/^\u0000\d+\u0000$/.test(t)) { closeList(); out.push(t); }
      else if ((m = line.match(/^(#{1,4})\s+(.*)/))) { closeList(); const n = m[1].length + 2; out.push(`<h${n}>${inline(m[2])}</h${n}>`); }
      else if ((m = line.match(/^\s*[-*•]\s+(.*)/))) { if (list !== 'ul') { closeList(); out.push('<ul>'); list = 'ul'; } out.push(`<li>${inline(m[1])}</li>`); }
      else if ((m = line.match(/^\s*\d+[.)]\s+(.*)/))) { if (list !== 'ol') { closeList(); out.push('<ol>'); list = 'ol'; } out.push(`<li>${inline(m[1])}</li>`); }
      else if ((m = line.match(/^&gt;\s?(.*)/))) { closeList(); out.push(`<blockquote>${inline(m[1])}</blockquote>`); }
      else if (!t) closeList();
      else { closeList(); out.push(`<p>${inline(line)}</p>`); }
    }
    closeList(); closeTable();
    return out.join('').replace(/\u0000(\d+)\u0000/g, (m, i) => blocks[+i]);
  }

  // ======================= messages UI =======================
  const msgBox = $('#messages');
  const persona = () => state.personas.find((p) => p.id === state.personaId) || state.personas[0] || { name: 'KIE', avatar: '🤖' };

  function scrollDown(force) {
    const near = msgBox.scrollHeight - msgBox.scrollTop - msgBox.clientHeight < 160;
    if (force || near) msgBox.scrollTop = msgBox.scrollHeight;
  }

  function addMessage(role, text, { images = [], provider = '', avatar } = {}) {
    $('#empty').hidden = true;
    const el = document.createElement('div');
    el.className = 'msg ' + role;
    const av = avatar || persona().avatar || '🤖';
    const avHtml = av === '🤖' ? '<img src="icons/favicon-64.png" alt="KIE">' : esc(av);   // default AI uses the KIE logo
    el.innerHTML = `<div class="av">${avHtml}</div><div class="body"></div>`;
    const body = $('.body', el);
    if (role === 'user') {
      images.forEach((src) => { const i = new Image(); i.src = src; i.className = 'attached'; body.appendChild(i); });
      body.appendChild(document.createTextNode(text));
    } else {
      body.innerHTML = `<div class="md">${text ? md(text) : '<div class="typing"><span></span><span></span><span></span></div>'}</div>`;
      if (text) addMeta(el, text, provider);
    }
    msgBox.appendChild(el);
    scrollDown(true);
    return el;
  }

  function addMeta(el, text, provider) {
    $('.meta', el)?.remove();
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.innerHTML = `${provider ? `<span>${esc(provider)}</span>` : ''}<button data-act="copy">Copy</button><button data-act="speak">🔊 Read</button>`;
    meta.querySelector('[data-act=copy]').onclick = () => navigator.clipboard?.writeText(text).then(() => toast('Copied'));
    meta.querySelector('[data-act=speak]').onclick = () => speak(text, true);
    $('.body', el).appendChild(meta);
  }

  msgBox.addEventListener('click', (e) => {
    if (e.target.classList.contains('copy')) {
      navigator.clipboard?.writeText(e.target.previousSibling.textContent).then(() => toast('Code copied'));
    }
  });

  function clearMessages() {
    $$('.msg', msgBox).forEach((m) => m.remove());
    $('#empty').hidden = false;
  }

  // ======================= conversations =======================
  /* Online: ask the server. Offline: use the copy saved on this device. */
  async function onlineOrCached(path, pick) {
    if (state.cloud) return api(path);            // stored in this browser: always available
    if (!state.offline) {
      try { return await api(path); } catch (e) { if (!e.offline) throw e; }
    }
    const snap = await KIEOffline.snapshot();
    if (!snap) throw new Error("You're offline and nothing has been saved on this device yet.");
    return pick(snap);
  }

  async function loadConvs() {
    state.convs = await onlineOrCached('/api/conversations', (s) => s.conversations || []);
    const nav = $('#convList');
    nav.innerHTML = '';
    for (const c of state.convs) {
      const d = document.createElement('div');
      d.className = 'conv' + (c.id === state.convId ? ' active' : '');
      d.innerHTML = `<span>${esc(c.title || 'Untitled')}</span><button title="Rename">✎</button><button title="Delete">🗑</button>`;
      d.onclick = () => openConv(c.id);
      const [ren, del] = $$('button', d);
      ren.onclick = async (e) => {
        e.stopPropagation();
        const t = prompt('Rename chat', c.title);
        if (t) { await api(`/api/conversations/${c.id}`, { method: 'PATCH', body: { title: t } }); loadConvs(); }
      };
      del.onclick = async (e) => {
        e.stopPropagation();
        if (!confirm('Delete this chat?')) return;
        await api(`/api/conversations/${c.id}`, { method: 'DELETE' });
        if (c.id === state.convId) newChat();
        loadConvs();
      };
      nav.appendChild(d);
    }
  }

  async function openConv(id) {
    if (state.busy) return;
    closeSidebar();
    const c = await onlineOrCached(`/api/conversations/${id}`, (s) => (s.conversations || []).find((x) => x.id === id) || { messages: [] });
    state.convId = id;
    if (c.persona_id && state.personas.some((p) => p.id === c.persona_id)) selectPersona(c.persona_id, false);
    clearMessages();
    for (const m of c.messages) addMessage(m.role, m.content, { provider: m.provider });
    loadConvs();
  }

  function newChat() {
    state.convId = null;
    clearMessages();
    closeSidebar();
    loadConvs().catch(() => {});
    $('#input').focus();
  }

  async function ensureConv(title) {
    if (!state.convId) {
      const c = await api('/api/conversations', { method: 'POST', body: { persona_id: state.personaId, title: title.slice(0, 60) } });
      state.convId = c.id;
    }
    return state.convId;
  }

  // ======================= personas =======================
  async function loadPersonas() {
    state.personas = await onlineOrCached('/api/personas', (s) => s.personas || []);
    if (!state.personas.some((p) => p.id === state.personaId)) state.personaId = 'default';
    const sel = $('#personaSelect');
    sel.innerHTML = state.personas.map((p) => `<option value="${esc(p.id)}">${esc(p.avatar)} ${esc(p.name)}</option>`).join('');
    sel.value = state.personaId;
    $('#input').placeholder = `Message ${persona().name}…`;
  }

  function selectPersona(id, startNew = true) {
    state.personaId = id; setPref('persona', id);
    $('#personaSelect').value = id;
    $('#input').placeholder = `Message ${persona().name}…`;
    if (startNew) newChat();
  }

  // ======================= sending chat =======================
  const PHONE_RE = /^(please\s+)?(open|launch|start|close|call|dial|text|message|send|whatsapp|turn|switch|toggle|set (an? )?(alarm|timer|reminder)|play|pause|skip|scroll|tap|swipe|go (back|home)|take a (photo|picture|screenshot)|search (for )?.+ on|navigate|show me my|read my|check my|reply to|increase|decrease|mute|unmute)\b|\b(on|in) my phone\b/i;
  const looksLikePhone = (t) => PHONE_RE.test(t.trim());

  async function send(text, { fromVoice = false } = {}) {
    text = (text ?? $('#input').value).trim();
    if (state.busy || (!text && !state.images.length)) return;
    $('#input').value = ''; autosize();
    const mode = state.mode;
    const phoneCmd = mode === 'phone' || (mode === 'auto' && !state.images.length && looksLikePhone(text));
    if (state.offline) return offlineSend(text, fromVoice, phoneCmd);
    if (phoneCmd) return runPhone(text, fromVoice);
    const images = state.images.splice(0); renderAttachments();
    addMessage('user', text, { images });
    const bubble = addMessage('assistant', '');
    const mdEl = $('.md', bubble);
    setBusy(true);
    const ctrl = new AbortController(); state.abort = ctrl;
    let full = '', provider = '', errored = false, frame = 0;
    const render = () => { frame = 0; mdEl.innerHTML = md(full); scrollDown(); };
    try {
      let body = { conversation_id: state.convId, persona_id: state.personaId, message: text, images };
      if (state.cloud) {        // the cloud function is stateless: send the whole prepared conversation
        const prep = await KIELocal.prepareChat({ convId: state.convId, personaId: state.personaId, text, images });
        state.convId = prep.convId; if (prep.isNew) loadConvs();
        body = { messages: prep.messages, prefer: prep.prefer };
      }
      const r = await api('/api/chat', { method: 'POST', raw: true, signal: ctrl.signal, body });
      const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
          if (!chunk.startsWith('data: ')) continue;
          const ev = JSON.parse(chunk.slice(6));
          if (ev.type === 'meta') { const isNew = !state.convId; state.convId = ev.conversation_id; if (isNew) loadConvs(); }
          else if (ev.type === 'provider') { provider = `${ev.name} · ${ev.model}`; status('Answering with ' + ev.name); }
          else if (ev.type === 'delta') { full += ev.text; if (!frame) frame = requestAnimationFrame(render); }
          else if (ev.type === 'error' && ev.unavailable && !full) {   // no AI reachable: answer from saved data
            full = await KIEOffline.answer(state.personaId, text);
            provider = 'Offline · your files & past chats';
          }
          else if (ev.type === 'error') {
            errored = true;
            if (full) full += ev.text; else mdEl.innerHTML = `<div class="err">${esc(ev.text)}</div>`;
          }
        }
      }
    } catch (e) {
      if (e.offline && !full) {                       // server unreachable: answer from this device
        full = await KIEOffline.answer(state.personaId, text);
        provider = 'Offline · saved on this device';
        if (!state.cloud) KIEOffline.queue({ persona_id: state.personaId, q: text, a: full }).catch(() => {});
      } else if (e.name !== 'AbortError') { errored = true; mdEl.innerHTML = `<div class="err">${esc(e.message)}</div>`; }
    } finally {
      if (frame) cancelAnimationFrame(frame);
      if (full) { mdEl.innerHTML = md(full); addMeta(bubble, full, provider); }
      else if (!errored) mdEl.innerHTML = '<div class="muted">(stopped)</div>';
      if (full && state.cloud && state.convId) await KIELocal.addMessage(state.convId, 'assistant', full, provider).catch(() => {});
      setBusy(false); status(''); scrollDown();
      loadConvs().catch(() => {});
      if (full && !errored && (persona().speak || (fromVoice && state.handsFree && pref('speakHF', '1') === '1'))) speak(full);
      if (!state.offline) syncSoon();
    }
  }

  // ======================= offline mode =======================
  async function offlineSend(text, fromVoice, phoneCmd) {
    state.images = []; renderAttachments();
    addMessage('user', (phoneCmd ? '📱 ' : '') + text);
    const answer = phoneCmd
      ? (window.KIEAndroid ? "📴 **Offline.** Phone control needs internet for the AI. I'll be able to do this once you're connected again." : "📴 **Offline.** Phone control needs your KIE server (your PC) to be reachable. I'll be able to do this once you're connected again.")
      : await KIEOffline.answer(state.personaId, text);
    const el = addMessage('assistant', answer, { provider: 'Offline · saved on this device' });
    if (state.cloud && !phoneCmd) {          // cloud mode: chats live on this device, save directly
      const prep = await KIELocal.prepareChat({ convId: state.convId, personaId: state.personaId, text, images: [] });
      state.convId = prep.convId;
      await KIELocal.addMessage(prep.convId, 'assistant', answer, 'Offline');
      loadConvs().catch(() => {});
    } else if (!phoneCmd) KIEOffline.queue({ persona_id: state.personaId, q: text, a: answer }).catch(() => {});
    if (fromVoice || persona().speak) speak(answer);
    return el;
  }

  function goOffline() {
    if (state.offline) return;
    state.offline = true;
    document.body.classList.add('offline');
    $('#netBadge').hidden = false;
    toast("📴 Offline: I'll answer from your files and chats saved on this phone");
    clearInterval(state.retryTimer);
    state.retryTimer = setInterval(tryReconnect, 20000);
  }

  async function goOnline() {
    if (!state.offline) return;
    state.offline = false;
    document.body.classList.remove('offline');
    $('#netBadge').hidden = true;
    clearInterval(state.retryTimer);
    toast('✅ Back online');
    try {
      const n = await KIEOffline.flush(api);
      if (n) toast(`Uploaded ${n} offline message${n > 1 ? 's' : ''}`);
    } catch {}
    syncSoon(0);
    loadPersonas().catch(() => {}); loadConvs().catch(() => {});
  }

  async function tryReconnect() {
    try {
      const r = await fetch(state.server + '/api/health', { cache: 'no-store' });
      if (r.ok) goOnline();
    } catch {}
  }
  window.addEventListener('online', tryReconnect);
  window.addEventListener('offline', goOffline);

  /* Keep the on-device copy fresh (debounced). */
  function syncSoon(delay = 4000) {
    clearTimeout(state.syncTimer);
    state.syncTimer = setTimeout(() => KIEOffline.sync(api).catch(() => {}), delay);
  }

  /* Offline voice input: the phone's own speech recognition (Android can do this without internet
     if the language pack is downloaded in Google settings). */
  function deviceDictation() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) { toast('Voice needs internet on this browser', true); return; }
    const rec = new SR();
    rec.lang = pref('sttLang', '') || navigator.language || 'en-US';
    rec.interimResults = false;
    $('#micBtn').classList.add('rec'); $('#voiceBar').hidden = false; $('#voiceText').textContent = 'Listening (on-device)…';
    rec.onresult = (e) => { const t = e.results[0][0].transcript; if (t) send(t, { fromVoice: true }); };
    rec.onerror = (e) => toast('Voice: ' + e.error, true);
    rec.onend = () => { $('#micBtn').classList.remove('rec'); $('#voiceBar').hidden = true; };
    rec.start();
  }

  function setBusy(b) {
    state.busy = b;
    const s = $('#sendBtn');
    s.classList.toggle('stop', b); s.textContent = b ? '■' : '➤'; s.title = b ? 'Stop' : 'Send';
  }

  // ======================= phone tasks =======================
  async function runPhone(goal, fromVoice) {
    addMessage('user', '📱 ' + goal);
    const el = document.createElement('div');
    el.className = 'msg assistant';
    el.innerHTML = `<div class="av">📱</div><div class="body"><div class="task">
      <div class="t-head">Phone task <span class="st running">starting</span></div>
      <ol></ol><div class="slot"></div><div class="t-actions"><button class="ghost small stopBtn">■ Stop</button></div></div></div>`;
    msgBox.appendChild(el); scrollDown(true);
    const st = $('.st', el), ol = $('ol', el), slot = $('.slot', el), stopBtn = $('.stopBtn', el);
    setBusy(true);
    // Inside the KIE Android app the phone controls itself; otherwise the PC server does it over ADB.
    const onPhone = window.KIEPhoneAgent?.available();
    let run, getStatus, reply;
    try {
      await ensureConv(goal);
      api(`/api/conversations/${state.convId}/messages`, { method: 'POST', body: { role: 'user', content: '📱 ' + goal } }).then(loadConvs).catch(() => {});
      if (onPhone) {
        const local = KIEPhoneAgent.start(goal, llmComplete);
        run = { id: 'local' };
        state.localRun = local;
        getStatus = async () => local.public();
        reply = async (body) => local.reply(body);
        stopBtn.onclick = () => local.stop();
      } else {
        run = await api('/api/phone/run', { method: 'POST', body: { goal } });
        getStatus = () => api(`/api/phone/runs/${run.id}`);
        reply = (body) => api(`/api/phone/runs/${run.id}/reply`, { method: 'POST', body }).catch((e) => toast(e.message, true));
        stopBtn.onclick = () => api(`/api/phone/runs/${run.id}/stop`, { method: 'POST' }).catch(() => {});
      }
    } catch (e) {
      st.className = 'st failed'; st.textContent = 'failed';
      slot.innerHTML = `<div class="err result">${esc(e.message)}</div>`; stopBtn.remove(); setBusy(false);
      return;
    }
    state.phoneRun = run.id;
    let shownPending = '';
    const labels = { running: 'working…', confirm: 'needs approval', question: 'has a question', done: 'done', failed: 'failed', stopped: 'stopped' };

    for (;;) {
      let s;
      try { s = await getStatus(); } catch (e) { await sleep(2000); continue; }
      st.className = 'st ' + s.status; st.textContent = labels[s.status] || s.status;
      ol.innerHTML = s.steps.map((x) => `<li class="${x.kind}">${esc(x.text)}</li>`).join('');
      ol.scrollTop = ol.scrollHeight;
      const key = s.status + JSON.stringify(s.pending);
      if (key !== shownPending) {
        shownPending = key;
        slot.innerHTML = '';
        state.pendingVoice = null;
        if (s.status === 'confirm') {
          slot.innerHTML = `<div class="ask"><b>Approve this step?</b><div>${esc(s.pending.action)}</div>
            <div class="muted">${esc(s.pending.reason || '')}</div>
            <div class="row2"><button class="primary yes">✓ Approve</button><button class="danger no">✕ Deny</button></div></div>`;
          $('.yes', slot).onclick = () => reply({ approve: true });
          $('.no', slot).onclick = () => reply({ approve: false });
          if (state.handsFree) { state.pendingVoice = { type: 'confirm', reply }; speak(`Should I ${s.pending.action}? Say yes or no.`); }
        } else if (s.status === 'question') {
          slot.innerHTML = `<div class="ask"><b>${esc(s.pending.question)}</b>
            <div class="row2"><input class="grow ans" placeholder="Your answer"><button class="primary send-ans">Send</button></div></div>`;
          const go = () => { const v = $('.ans', slot).value.trim(); if (v) reply({ answer: v }); };
          $('.send-ans', slot).onclick = go;
          $('.ans', slot).onkeydown = (e) => { if (e.key === 'Enter') go(); };
          $('.ans', slot).focus();
          if (state.handsFree) { state.pendingVoice = { type: 'answer', reply }; speak(s.pending.question); }
        }
        scrollDown();
      }
      if (['done', 'failed', 'stopped'].includes(s.status)) {
        stopBtn.remove();
        const msg = s.result || labels[s.status];
        slot.innerHTML = `<div class="result ${s.status === 'done' ? '' : 'err'}">${md(msg)}</div>`;
        api(`/api/conversations/${state.convId}/messages`, { method: 'POST', body: { role: 'assistant', content: `📱 ${msg}` } }).catch(() => {});
        if (fromVoice || persona().speak) speak(msg);
        break;
      }
      await sleep(900);
    }
    state.phoneRun = null; state.localRun = null; state.pendingVoice = null;
    setBusy(false); scrollDown();
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  function stopPhoneTask() {
    if (state.localRun) state.localRun.stop();
    else if (state.phoneRun) api(`/api/phone/runs/${state.phoneRun}/stop`, { method: 'POST' }).catch(() => {});
  }

  /* One full AI answer (no streaming UI), with the same provider fallback. Used by the on-phone agent. */
  async function llmComplete(messages) {
    const r = await api('/api/chat', { method: 'POST', raw: true, body: { messages } });
    const reader = r.body.getReader(); const dec = new TextDecoder();
    let buf = '', out = '', err = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
        if (!chunk.startsWith('data: ')) continue;
        const ev = JSON.parse(chunk.slice(6));
        if (ev.type === 'delta') out += ev.text; else if (ev.type === 'error') err = ev.text;
      }
    }
    if (!out) throw new Error(err || 'The AI gave no answer');
    return out;
  }

  // ======================= voice =======================
  const recorder = new Recorder();
  let recording = false;

  function speak(text, force = false) {
    if (!force && !text) return;
    return TTS.speak(text, { voice: pref('ttsVoice', ''), rate: +pref('ttsRate', '1') });
  }
  TTS.onchange = (on) => { if (state.listener) state.listener.paused = on || state.processing; };

  async function transcribe(wav, verify = true) {
    // No PC: check the voice lock here on the device before the audio goes anywhere.
    const V = window.KIEVoiceID;
    if (state.cloud && verify && V && V.settings().lock && V.samples().length) {
      const score = await V.verify(wav);
      if (score < V.settings().threshold) return { rejected: true, score: +score.toFixed(2) };
    }
    const fd = new FormData();
    fd.append('audio', wav, 'speech.wav');
    fd.append('verify', verify ? 'true' : 'false');
    fd.append('language', pref('sttLang', ''));
    return api('/api/transcribe', { method: 'POST', body: fd });
  }

  async function toggleMic() {
    if (state.handsFree) { toast('Hands-free mode is on: just talk.'); return; }
    if (state.offline && !recording) return deviceDictation();
    if (!recording) {
      TTS.stop();
      try {
        recorder.onAutoStop = () => toggleMic();
        await recorder.start(30);
      } catch (e) { toast(micError(e), true); return; }
      recording = true;
      $('#micBtn').classList.add('rec');
      $('#voiceBar').hidden = false; $('#voiceText').textContent = 'Listening… tap 🎤 again to send';
      return;
    }
    recording = false;
    $('#micBtn').classList.remove('rec');
    const wav = recorder.stop();
    $('#voiceText').textContent = 'Transcribing…';
    try {
      const r = await transcribe(wav);
      if (r.rejected) { toast(`That didn't sound like you (match ${r.score}). Voice lock is on.`, true); return; }
      if (!r.text) { toast("I didn't catch that"); return; }
      send(r.text, { fromVoice: true });
    } catch (e) { toast(e.message, true); }
    finally { $('#voiceBar').hidden = true; }
  }

  function micError(e) {
    if (e.name === 'NotAllowedError') return 'Microphone permission denied. Allow it in your browser settings.';
    return e.message || String(e);
  }

  // ---- hands-free ----
  const HALLUCINATIONS = /^(thank you\.?|thanks for watching!?|you|bye\.?|\.+|subtitles by.*|okay\.?)$/i;
  const norm = (s) => s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  function lev(a, b) {
    const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
    for (let j = 1; j <= b.length; j++) d[0][j] = j;
    for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    return d[a.length][b.length];
  }
  /* Returns the command after the wake word, '' if only the wake word, or null if absent. */
  function stripWake(text) {
    const wake = norm(pref('wake', 'hey kie') || 'hey kie');
    const words = norm(text).split(' ');
    const n = wake.split(' ').length;
    for (let k = Math.max(1, n - 1); k <= n + 1; k++) {
      const head = words.slice(0, k).join('');
      const target = wake.replace(/ /g, '');
      const aliases = [target, ...(/kie$/.test(target) ? ['key', 'kai', 'kay', 'ki', 'kye', 'khy'].map((a) => target.replace(/kie$/, a)) : [])];
      if (aliases.some((t) => lev(head, t) <= Math.max(1, Math.floor(t.length / 4)))) {
        // drop the same number of words from the original text
        return text.trim().split(/\s+/).slice(k).join(' ').replace(/^[,.!?\s]+/, '');
      }
    }
    return null;
  }

  async function toggleHandsFree() {
    if (state.handsFree) {
      state.listener?.stop(); state.listener = null; state.handsFree = false;
      $('#handsFreeBtn').classList.remove('on'); $('#voiceBar').hidden = true;
      toast('Hands-free off');
      return;
    }
    const listener = new Listener({
      onState: (s) => {
        $('.pulse').classList.toggle('idle', s === 'idle');
        if (!state.processing) $('#voiceText').textContent = s === 'hearing' ? 'Hearing you…' : idleText();
      },
      onUtterance: handleUtterance,
    });
    try { await listener.start(); } catch (e) { toast(micError(e), true); return; }
    state.listener = listener; state.handsFree = true;
    $('#handsFreeBtn').classList.add('on'); $('#voiceBar').hidden = false; $('#voiceText').textContent = idleText();
    toast(pref('requireWake', '1') === '1' ? `Hands-free on. Say "${pref('wake', 'hey kie')}…"` : 'Hands-free on. Just talk.');
  }
  const idleText = () => pref('requireWake', '1') === '1' && Date.now() > state.followUntil
    ? `Say "${pref('wake', 'hey kie')}" + your request` : 'Listening… go ahead';

  async function handleUtterance(wav) {
    if (state.processing) return;
    state.processing = true; state.listener.paused = true;
    $('#voiceText').textContent = 'Processing…';
    try {
      const r = await transcribe(wav, true);
      if (r.rejected) { $('#voiceText').textContent = `Ignored a voice that isn't yours (match ${r.score})`; await sleep(1200); return; }
      let text = (r.text || '').trim();
      if (!text || HALLUCINATIONS.test(text)) return;
      const n = norm(text);

      if (state.pendingVoice) {               // answering a phone-task question / approval
        const pv = state.pendingVoice;
        if (pv.type === 'confirm') {
          if (/\b(yes|yeah|yep|sure|ok|okay|go ahead|do it|approve|confirm)\b/.test(n)) { state.pendingVoice = null; pv.reply({ approve: true }); }
          else if (/\b(no|nope|don t|stop|cancel|deny)\b/.test(n)) { state.pendingVoice = null; pv.reply({ approve: false }); }
          else speak('Please say yes or no.');
        } else { state.pendingVoice = null; pv.reply({ answer: text }); }
        return;
      }

      const needWake = pref('requireWake', '1') === '1' && Date.now() > state.followUntil;
      if (needWake) {
        const cmd = stripWake(text);
        if (cmd === null) return;              // not addressed to KIE
        if (!cmd) { state.followUntil = Date.now() + 8000; await speak('Yes?'); return; }
        text = cmd;
      }
      if (/^(stop|cancel|never mind|be quiet|shut up)\.?$/i.test(text.trim())) {
        TTS.stop(); state.abort?.abort();
        stopPhoneTask();
        return;
      }
      if (state.busy) { toast('Still working on the last request…'); return; }
      state.followUntil = Date.now() + 15000;      // follow-ups don't need the wake word
      const p = send(text, { fromVoice: true });
      state.processing = false;                  // allow "stop" while the reply streams
      if (state.listener) state.listener.paused = TTS.speaking;
      await p;
      state.followUntil = Date.now() + 15000;
    } catch (e) {
      toast(e.message, true);
    } finally {
      state.processing = false;
      if (state.listener) state.listener.paused = TTS.speaking;
      if (state.handsFree) $('#voiceText').textContent = idleText();
    }
  }

  // ======================= attachments =======================
  function renderAttachments() {
    const box = $('#attachments');
    box.innerHTML = '';
    state.images.forEach((src, i) => {
      const d = document.createElement('div'); d.className = 'att';
      d.innerHTML = `<img src="${src}" alt=""><button aria-label="Remove">✕</button>`;
      $('button', d).onclick = () => { state.images.splice(i, 1); renderAttachments(); };
      box.appendChild(d);
    });
  }
  function shrinkImage(file) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const s = Math.min(1, 1280 / Math.max(img.width, img.height));
        const c = document.createElement('canvas');
        c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(img.src);
        resolve(c.toDataURL('image/jpeg', 0.85));
      };
      img.onerror = reject;
      img.src = URL.createObjectURL(file);
    });
  }

  // ======================= settings dialog =======================
  const dlg = $('#settings');
  function openSettings(tab = 'personas') {
    closeSidebar();
    dlg.showModal();
    showTab(tab);
  }
  function showTab(tab) {
    $$('.tab', dlg).forEach((t) => t.classList.toggle('active', t.dataset.tab === tab));
    $$('.pane', dlg).forEach((p) => p.classList.toggle('active', p.dataset.pane === tab));
    ({ personas: renderPersonaTab, keys: renderKeys, voice: renderVoice, phone: renderPhone, about: renderAbout }[tab])();
  }
  $$('.tab', dlg).forEach((t) => (t.onclick = () => showTab(t.dataset.tab)));
  $('[data-close]', dlg).onclick = () => dlg.close();

  // ---- personas tab ----
  function renderPersonaTab() {
    const list = $('#personaList');
    list.innerHTML = '';
    for (const p of state.personas) {
      const d = document.createElement('div');
      d.className = 'item' + (state.editingPersona?.id === p.id ? ' active' : '');
      d.innerHTML = `<span>${esc(p.avatar)}</span><span class="grow">${esc(p.name)}</span>`;
      d.onclick = () => editPersona(p);
      list.appendChild(d);
    }
    if (!state.editingPersona) editPersona(persona());
  }
  async function editPersona(p) {
    state.editingPersona = p;
    const f = $('#personaForm');
    f.pname.value = p?.name || ''; f.avatar.value = p?.avatar || '🤖';
    f.system_prompt.value = p?.system_prompt || ''; f.provider.value = p?.provider || 'auto';
    f.speak.checked = !!p?.speak;
    $('#deletePersona').hidden = !p?.id || p.id === 'default';
    $$('#personaList .item').forEach((el, i) => el.classList.toggle('active', state.personas[i]?.id === p?.id));
    renderKnowledge();
  }
  async function renderKnowledge() {
    const p = state.editingPersona, box = $('#knowledgeList');
    $('.knowledge').hidden = !p?.id;
    if (!p?.id) return;
    const files = await api(`/api/personas/${p.id}/knowledge`);
    box.innerHTML = files.length ? '' : '<div class="muted">No files yet.</div>';
    for (const f of files) {
      const d = document.createElement('div'); d.className = 'item';
      d.innerHTML = `<span class="grow">📄 ${esc(f.filename)}</span><span class="muted">${f.chunks} parts</span><button title="Remove">✕</button>`;
      $('button', d).onclick = async () => {
        await api(`/api/personas/${p.id}/knowledge?filename=${encodeURIComponent(f.filename)}`, { method: 'DELETE' });
        renderKnowledge();
      };
      box.appendChild(d);
    }
  }
  $('#personaForm').onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target, p = state.editingPersona;
    const body = { name: f.pname.value, avatar: f.avatar.value || '🤖', system_prompt: f.system_prompt.value,
      provider: f.provider.value, speak: f.speak.checked };
    try {
      const saved = await api(p?.id ? `/api/personas/${p.id}` : '/api/personas', { method: p?.id ? 'PUT' : 'POST', body });
      await loadPersonas();
      state.editingPersona = saved;
      renderPersonaTab(); editPersona(saved);
      toast(`Saved "${saved.name}"`);
      if (!p?.id) selectPersona(saved.id);
    } catch (err) { toast(err.message, true); }
  };
  $('#newPersona').onclick = () => { editPersona({ name: '', avatar: '✨', system_prompt: '', provider: 'auto' }); $('#personaForm').pname.focus(); };
  $('#deletePersona').onclick = async () => {
    const p = state.editingPersona;
    if (!p?.id || !confirm(`Delete "${p.name}" and its knowledge files?`)) return;
    await api(`/api/personas/${p.id}`, { method: 'DELETE' });
    await loadPersonas();
    if (state.personaId === p.id) selectPersona('default');
    state.editingPersona = null; renderPersonaTab();
  };
  $('#knowledgeInput').onchange = async (e) => {
    const file = e.target.files[0]; e.target.value = '';
    if (!file || !state.editingPersona?.id) return;
    const fd = new FormData(); fd.append('file', file);
    toast('Uploading ' + file.name + '…');
    try { const r = await api(`/api/personas/${state.editingPersona.id}/knowledge`, { method: 'POST', body: fd }); toast(`Learned ${r.filename} (${r.chunks} parts)`); }
    catch (err) { toast(err.message, true); }
    renderKnowledge();
  };

  // ---- keys tab ----
  async function renderKeys() {
    let cfg = { providers: [] };
    try { cfg = await api('/api/config'); } catch {}
    const box = $('#keyFields');
    box.innerHTML = '';
    for (const p of PROVIDERS) {
      const s = cfg.providers.find((x) => x.id === p.id) || {};
      const row = document.createElement('div');
      row.className = 'key-row';
      row.innerHTML = `<b>${p.name}</b><input type="password" autocomplete="off" placeholder="${s.server_key ? 'Using the server key (optional override)' : 'Paste your free key'}">
        <a href="${p.url}" target="_blank" rel="noopener">Get key ↗</a>`;
      const inp = $('input', row);
      inp.value = pref('key_' + p.id, '');
      inp.onchange = () => { setPref('key_' + p.id, inp.value.trim()); toast(`${p.name} key ${inp.value.trim() ? 'saved' : 'removed'}`); };
      box.appendChild(row);
      const note = document.createElement('div'); note.className = 'muted'; note.style.fontSize = '12.5px';
      note.textContent = `${p.note}. Model: ${s.model || '?'}`;
      box.appendChild(note);
    }
  }

  // ---- voice tab ----
  const SENTENCES = [
    'The quick brown fox jumps over the lazy dog while I talk to my assistant.',
    'Hey KIE, please open my messages and read the latest one out loud.',
    'Today I want to plan my week, check the weather, and play some music.',
    'My voice is my password; please only listen when I am the one speaking.',
    'Set an alarm for seven thirty tomorrow and remind me to call my friend.',
  ];
  async function renderVoice() {
    const v = await api('/api/voice').catch(() => ({ available: false, samples: 0, lock: false, threshold: 0.5 }));
    $('#enrollSentence').textContent = 'Read aloud: “' + SENTENCES[v.samples % SENTENCES.length] + '”';
    $('#voiceInfo').innerHTML = v.onDevice ? `🔐 Voice ID runs on this device: your voiceprint never leaves it. ${v.samples ? `${v.samples} sample(s) saved.` : 'Record 3 samples to start.'} (First use downloads a 26 MB model once.)` : v.cloud ? '⚠️ Voice ID could not load here.' : !v.available ? '⚠️ Voice ID model missing: run setup.ps1.'
      : `${v.samples} sample${v.samples === 1 ? '' : 's'} recorded ${v.samples >= 3 ? '✅' : '(record at least 3)'}`;
    $('#voiceLock').checked = v.lock;
    $('#voiceThreshold').value = v.threshold;
    $('#thresholdVal').textContent = `(${(+v.threshold).toFixed(2)}: higher = stricter)`;
    $('#wakeWord').value = pref('wake', 'hey kie');
    $('#requireWake').checked = pref('requireWake', '1') === '1';
    $('#speakHandsFree').checked = pref('speakHF', '1') === '1';
    $('#sttLang').value = pref('sttLang', '');
    fillVoices();
    $('#ttsRate').value = pref('ttsRate', '1');
  }
  function fillVoices() {
    const sel = $('#ttsVoice'), voices = TTS.voices();
    sel.innerHTML = '<option value="">Default</option>' + voices.map((v) => `<option value="${esc(v.voiceURI)}">${esc(v.name)} (${esc(v.lang)})</option>`).join('');
    sel.value = pref('ttsVoice', '');
  }
  if (window.speechSynthesis) speechSynthesis.onvoiceschanged = () => dlg.open && fillVoices();

  async function recordFixed(seconds, btn, label) {
    const rec = new Recorder();
    const orig = btn.textContent;
    btn.disabled = true;
    try { await rec.start(seconds + 1); } catch (e) { toast(micError(e), true); btn.disabled = false; return null; }
    for (let s = seconds; s > 0; s--) { btn.textContent = `${label} ${s}…`; await sleep(1000); }
    btn.textContent = orig; btn.disabled = false;
    return rec.stop();
  }
  $('#enrollBtn').onclick = async () => {
    const wav = await recordFixed(5, $('#enrollBtn'), '● Recording');
    if (!wav) return;
    try { const r = await api('/api/voice/enroll', { method: 'POST', body: fdAudio(wav) }); toast(`Sample saved (${r.samples} total)`); }
    catch (e) { toast(e.message, true); }
    renderVoice();
  };
  $('#testVoiceBtn').onclick = async () => {
    const wav = await recordFixed(3, $('#testVoiceBtn'), 'Speak');
    if (!wav) return;
    try { const r = await api('/api/voice/test', { method: 'POST', body: fdAudio(wav) }); toast(`Match score ${r.score}: ${r.match ? '✅ recognised as you' : '❌ not recognised'}`, !r.match); }
    catch (e) { toast(e.message, true); }
  };
  $('#resetVoiceBtn').onclick = async () => {
    if (!confirm('Delete your voice samples and turn the voice lock off?')) return;
    await api('/api/voice', { method: 'DELETE' }); renderVoice();
  };
  const fdAudio = (wav) => { const fd = new FormData(); fd.append('audio', wav, 'voice.wav'); return fd; };
  $('#voiceLock').onchange = async (e) => {
    try { await api('/api/voice/settings', { method: 'POST', body: { lock: e.target.checked } }); toast(e.target.checked ? 'Voice lock on' : 'Voice lock off'); }
    catch (err) { e.target.checked = false; toast(err.message, true); }
  };
  $('#voiceThreshold').oninput = (e) => { $('#thresholdVal').textContent = `(${(+e.target.value).toFixed(2)}: higher = stricter)`; };
  $('#voiceThreshold').onchange = (e) => api('/api/voice/settings', { method: 'POST', body: { threshold: +e.target.value } });
  $('#wakeWord').onchange = (e) => setPref('wake', e.target.value.trim() || 'hey kie');
  $('#requireWake').onchange = (e) => setPref('requireWake', e.target.checked ? '1' : '0');
  $('#speakHandsFree').onchange = (e) => setPref('speakHF', e.target.checked ? '1' : '0');
  $('#sttLang').onchange = (e) => setPref('sttLang', e.target.value.trim().toLowerCase());
  $('#ttsVoice').onchange = (e) => setPref('ttsVoice', e.target.value);
  $('#ttsRate').onchange = (e) => setPref('ttsRate', e.target.value);
  $('#ttsTest').onclick = () => speak(`Hi! I'm ${persona().name}. This is how I sound.`, true);

  // ---- phone tab ----
  async function renderPhone() {
    if (window.KIEAndroid) {                // inside the KIE Android app: the phone controls itself
      const on = KIEAndroid.accessibilityEnabled();
      $('#phoneInfo').innerHTML = on
        ? '✅ <b>Phone control is on.</b> KIE operates this phone by itself, with no PC needed. Switch the mode next to the text box to 📱 Phone or ✨ Auto and tell it what to do.'
        : '⚠️ <b>Phone control is off.</b> Tap the button, open <b>Downloaded apps</b> (or Installed services), choose <b>KIE</b> and turn it on.';
      $('#deviceList').innerHTML = on ? '' : '<button class="primary" id="enableA11y">Turn on phone control</button>';
      if (!on) $('#enableA11y').onclick = () => { KIEAndroid.requestPermissions(); KIEAndroid.openAccessibilitySettings(); };
      $('#pairAddr').closest('.card').hidden = true;
      $('#phoneShot').hidden = true;
      $('#phoneVision').closest('label').hidden = true;
      $('#phoneConfirm').value = localStorage.getItem('kie_phoneConfirm') || 'risky';
      return;
    }
    const [s, set] = await Promise.all([api('/api/phone/status').catch((e) => ({ error: e.message, devices: [] })), api('/api/settings').catch(() => ({}))]);
    $('#phoneInfo').innerHTML = s.cloud ? '📱 Phone control runs on your PC: start <b>start.bat</b>, then enter your PC\'s tunnel address in Settings → Connection.' : !s.adb ? '⚠️ ADB not installed. Run <code>setup.ps1</code> (it downloads Google\'s free platform-tools).'
      : s.error ? '⚠️ ' + esc(s.error) : s.devices.length ? '' : 'No phone connected yet. Follow the steps below.';
    const list = $('#deviceList'); list.innerHTML = '';
    for (const d of s.devices || []) {
      const el = document.createElement('div');
      el.className = 'item' + (d.serial === s.selected ? ' active' : '');
      const ok = d.state === 'device';
      el.innerHTML = `<span class="dot ${ok ? 'ok' : 'bad'}"></span><span class="grow">${esc(d.model || d.serial)} <span class="muted">${esc(d.serial)}</span></span>
        <span class="muted">${ok ? 'ready' : d.state === 'unauthorized' ? 'accept the prompt on your phone' : esc(d.state)}</span>`;
      el.onclick = async () => { await api('/api/phone/select', { method: 'POST', body: { serial: d.serial } }); renderPhone(); };
      list.appendChild(el);
    }
    $('#phoneConfirm').value = set.phone_confirm || 'risky';
    $('#phoneVision').checked = !!set.phone_vision;
  }
  $('#refreshDevices').onclick = renderPhone;
  $('#phoneShot').onclick = async () => {
    try {
      const r = await api('/api/phone/screenshot', { raw: true });
      const img = $('#shotImg'); img.src = URL.createObjectURL(await r.blob()); img.hidden = false;
    } catch (e) { toast(e.message, true); }
  };
  $('#pairBtn').onclick = async () => {
    try { const r = await api('/api/phone/pair', { method: 'POST', body: { address: $('#pairAddr').value, code: $('#pairCode').value } }); toast(r.message); }
    catch (e) { toast(e.message, true); }
  };
  $('#connectBtn').onclick = async () => {
    try { const r = await api('/api/phone/connect', { method: 'POST', body: { address: $('#connectAddr').value } }); toast(r.message); renderPhone(); }
    catch (e) { toast(e.message, true); }
  };
  $('#phoneConfirm').onchange = (e) => {
    if (e.target.value === 'never' && !confirm('The AI could send messages or delete things without asking. Are you sure?')) { e.target.value = 'risky'; return; }
    localStorage.setItem('kie_phoneConfirm', e.target.value);
    api('/api/settings', { method: 'POST', body: { phone_confirm: e.target.value } });
  };
  $('#phoneVision').onchange = (e) => api('/api/settings', { method: 'POST', body: { phone_vision: e.target.checked } });

  // ---- connection tab ----
  async function renderAbout() {
    $('#tokenField').value = state.token;
    $('#serverField').value = state.server;
    const box = $('#providerStatus');
    try {
      const cfg = await api('/api/config');
      box.innerHTML = cfg.providers.map((p) => {
        const has = p.server_key || p.user_key;
        return `<div class="item"><span class="dot ${has ? 'ok' : ''}"></span><span class="grow">${esc(p.name)} <span class="muted">${esc(p.model)}</span></span>
          <span class="muted">${p.user_key ? 'your key' : p.server_key ? 'server key' : 'no key'}</span></div>`;
      }).join('') + `<div class="item"><span class="dot ${cfg.stt ? 'ok' : ''}"></span><span class="grow">Speech-to-text</span><span class="muted">${cfg.stt ? 'ready' : 'needs a Groq or Gemini key'}</span></div>
        <div class="item"><span class="dot ${cfg.voice_id ? 'ok' : ''}"></span><span class="grow">Voice ID model</span><span class="muted">${cfg.voice_id ? 'ready' : 'run setup.ps1'}</span></div>`;
    } catch (e) { box.textContent = e.message; }
  }
  $('#saveToken').onclick = () => {
    state.token = $('#tokenField').value.trim(); setPref('token', state.token);
    state.server = normServer($('#serverField').value); setPref('server', state.server);
    toast('Saved'); boot();
  };

  // ---- login ----
  function showLogin(needServer = false) {
    const d = $('#login');
    $('#loginServer').value = state.server;
    $('#loginToken').value = state.token;
    $('#serverRow').hidden = !needServer && !state.server;
    if (!d.open) d.showModal();
  }
  $('#loginForm').onsubmit = (e) => {
    e.preventDefault();
    state.token = $('#loginToken').value.trim(); setPref('token', state.token);
    if (!$('#serverRow').hidden) { state.server = normServer($('#loginServer').value); setPref('server', state.server); }
    $('#login').close(); boot();
  };

  /* Is this page served by a KIE server? If not (e.g. Cloudflare Pages), we need its address. */
  async function sameOriginHasServer() {
    try {
      const r = await fetch('/api/health', { cache: 'no-store' });
      const j = r.ok ? await r.json() : {};
      if (j.ok === true) return j.mode === 'cloud' ? 'cloud' : 'pc';
    } catch {}
    return false;
  }

  // ======================= layout & events =======================
  const input = $('#input');
  function autosize() { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 200) + 'px'; }
  input.addEventListener('input', autosize);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && window.matchMedia('(min-width: 761px)').matches) { e.preventDefault(); send(); }
  });
  $('#sendBtn').onclick = () => {
    if (state.busy) {
      state.abort?.abort();
      stopPhoneTask();
      TTS.stop();
    } else send();
  };
  $('#micBtn').onclick = toggleMic;
  $('#voiceCancel').onclick = () => {
    if (recording) { recording = false; recorder.cancel(); $('#micBtn').classList.remove('rec'); $('#voiceBar').hidden = true; }
    else if (state.handsFree) toggleHandsFree();
    TTS.stop();
  };
  $('#handsFreeBtn').onclick = toggleHandsFree;
  $('#attachBtn').onclick = () => $('#fileInput').click();
  $('#fileInput').onchange = async (e) => {
    for (const f of [...e.target.files].slice(0, 4 - state.images.length)) {
      try { state.images.push(await shrinkImage(f)); } catch { toast("Couldn't read " + f.name, true); }
    }
    e.target.value = ''; renderAttachments();
  };
  input.addEventListener('paste', async (e) => {
    const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
    if (!files.length) return;
    e.preventDefault();
    for (const f of files.slice(0, 4 - state.images.length)) state.images.push(await shrinkImage(f));
    renderAttachments();
  });
  const modeSel = $('#modeSelect');
  // Phones: show just the icon so the menu fits next to the text box.
  const MODE_LABELS = { chat: '💬 Chat', auto: '✨ Auto', phone: '📱 Phone' };
  const fitModes = () => { const small = matchMedia('(max-width: 760px)').matches;
    [...modeSel.options].forEach((o) => { o.textContent = small ? MODE_LABELS[o.value].split(' ')[0] : MODE_LABELS[o.value]; }); };
  fitModes(); matchMedia('(max-width: 760px)').addEventListener('change', fitModes);
  modeSel.value = state.mode;
  modeSel.onchange = () => { state.mode = modeSel.value; setPref('mode', state.mode);
    toast({ chat: 'Chat mode: messages go to the AI', auto: 'Auto: phone commands go to your phone, everything else to chat', phone: 'Phone mode: messages control your phone' }[state.mode]); };
  $('#personaSelect').onchange = (e) => selectPersona(e.target.value);
  $('#newChat').onclick = newChat;
  $('#openSettings').onclick = () => openSettings();
  $('#menuBtn').onclick = () => $('#app').classList.add('side-open');
  $('#closeSide').onclick = closeSidebar;
  $('#scrim').onclick = closeSidebar;
  function closeSidebar() { $('#app').classList.remove('side-open'); }
  $$('.chip').forEach((c) => (c.onclick = () => {
    if (c.dataset.mode === 'phone' && state.mode === 'chat') { state.mode = 'auto'; modeSel.value = 'auto'; setPref('mode', 'auto'); }
    send(c.dataset.text);
  }));

  // ======================= boot =======================
  async function boot() {
    const cached = await KIEOffline.snapshot().catch(() => null);
    // Which backend? A PC server address you entered > the server that served this page >
    // Cloudflare's cloud function (works straight away, no setup) > offline on this device.
    const here = state.server ? 'pc' : await sameOriginHasServer();
    state.cloud = here === 'cloud' || (!here && pref('wasCloud', '') === '1');
    if (here) setPref('wasCloud', here === 'cloud' ? '1' : '');
    document.body.classList.toggle('cloud', state.cloud);
    if (!here) {
      if (state.cloud || cached) { goOffline(); await loadPersonas().catch(() => {}); await loadConvs().catch(() => {}); return; }
      showLogin(true); return;
    }
    if (!state.token && !state.cloud) { showLogin(); return; }
    try {
      await loadPersonas();
      await loadConvs();
      if (state.offline) return;
      const cfg = await api('/api/config');
      const hasKey = cfg.providers.some((p) => p.server_key || p.user_key);
      if (!hasKey) { toast('Add a free API key to start chatting', true); openSettings('keys'); }
      KIEOffline.flush(api).catch(() => {});
      syncSoon(1500);
    } catch (e) { if (!/token/i.test(e.message)) toast(e.message, true); }
  }

  // ======================= PWA: install button + service worker =======================
  let installEvt = null;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); installEvt = e;
    $('#installBtn').hidden = false;
  });
  $('#installBtn').onclick = async () => {
    if (!installEvt) return;
    installEvt.prompt();
    const { outcome } = await installEvt.userChoice;
    if (outcome === 'accepted') { $('#installBtn').hidden = true; toast('KIE installed. Find it on your home screen'); }
    installEvt = null;
  };
  window.addEventListener('appinstalled', () => { $('#installBtn').hidden = true; });

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').then((reg) => {
      reg.addEventListener('updatefound', () => {
        const nw = reg.installing;
        nw?.addEventListener('statechange', () => {
          if (nw.state === 'installed' && navigator.serviceWorker.controller) toast('KIE was updated: reopen the app to use the new version');
        });
      });
    }).catch(() => {});
  }
  if (navigator.storage?.persist) navigator.storage.persist().catch(() => {}); // keep offline data from being evicted
  boot();
})();

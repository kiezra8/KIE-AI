import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Icon, I } from './icons.jsx';
import { CopyButton } from './CopyButton.jsx';
import { loadChats, saveChat, deleteChat, deleteAllChats, persist } from './db.js';
import { streamChat, transcribe, NeedsCode } from './api.js';
import { loadProfile, saveProfile, loadMemories, saveMemories, loadProfileStamp, buildSystem, learnFrom, DEFAULT_PROFILE } from './profile.js';
import * as cloud from './sync.js';
import { Mic, micError, Speaker } from './voice.js';

// Load the bigger parts after the page is already showing, so it opens fast.
const loadMarkdown = () => import('./Markdown.jsx');
const Markdown = lazy(loadMarkdown);
const VoiceMode = lazy(() => import('./VoiceMode.jsx'));
const Settings = lazy(() => import('./Settings.jsx'));

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const SUGGESTIONS = [
  { title: 'Explain a topic', text: 'Explain how the internet works, in simple words' },
  { title: 'Write something', text: 'Write a short, friendly message to invite friends to my birthday' },
  { title: 'Make a plan', text: 'Make me a 4-week plan to learn basic coding' },
  { title: 'Brainstorm ideas', text: 'Give me 10 small business ideas I can start with little money' },
];

export default function App() {
  const [chats, setChats] = useState([]);
  const [activeId, setActiveId] = useState(null);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [sidebar, setSidebar] = useState(false);
  const [askCode, setAskCode] = useState(false);
  const [online, setOnline] = useState(navigator.onLine);
  const [profile, setProfile] = useState(DEFAULT_PROFILE);
  const [memories, setMemories] = useState([]);
  const [settings, setSettings] = useState(false);
  const [voiceMode, setVoiceMode] = useState(false);
  const [dictation, setDictation] = useState(null); // null | 'recording' | 'transcribing'
  const [toast, setToast] = useState('');
  const [user, setUser] = useState(null);          // Supabase account (optional)
  const [syncing, setSyncing] = useState('');      // '' | 'syncing' | 'synced' | error text
  const abortRef = useRef(null);
  const endRef = useRef(null);
  const boxRef = useRef(null);
  const stickRef = useRef(true);
  const dictRef = useRef(null);
  const live = useRef({}); // latest state for callbacks that outlive a render (voice mode)

  const chat = chats.find((c) => c.id === activeId);
  const messages = chat?.messages || [];
  Object.assign(live.current, { chats, activeId, profile, memories, user });

  useEffect(() => {
    (async () => {
      const [c, p, m] = await Promise.all([loadChats(), loadProfile(), loadMemories()]);
      Object.assign(live.current, { chats: c, profile: p, memories: m });
      setChats(c); setProfile(p); setMemories(m);
      // Signed in to cloud backup on this device? Then sync in the background.
      if (cloud.maybeSignedIn()) {
        cloud.onAuthChange((u) => { live.current.user = u; setUser(u); });
        const u = await cloud.currentUser().catch(() => null);
        if (u) { live.current.user = u; setUser(u); runSync(); }
      }
    })();
    persist();
    setTimeout(loadMarkdown, 300);
    const again = () => live.current.user && runSync();
    addEventListener('online', again);
    return () => removeEventListener('online', again);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  /* ---------- cloud backup (Supabase) ---------- */
  const pending = useRef({ chats: new Map(), timer: 0 });
  function store(c) { // save a chat on this device, and back it up when signed in
    saveChat(c);
    if (!live.current.user) return;
    const p = pending.current;
    p.chats.set(c.id, c);
    clearTimeout(p.timer);
    p.timer = setTimeout(() => {
      const list = [...p.chats.values()]; p.chats.clear();
      cloud.pushChats(list).then(() => setSyncing('synced')).catch((e) => { setSyncing(e.message); list.forEach((x) => p.chats.set(x.id, x)); });
    }, 1500);
  }
  async function runSync() {
    if (!navigator.onLine) return;
    setSyncing('syncing');
    try {
      const { chats: merged, changed, deleted } = await cloud.syncChats(live.current.chats);
      await Promise.all([...changed.map(saveChat), ...deleted.map(deleteChat)]);
      live.current.chats = merged; setChats(merged);
      const newer = await cloud.syncProfile(live.current.profile, live.current.memories, await loadProfileStamp());
      if (newer) {
        const p = { ...DEFAULT_PROFILE, ...newer.profile };
        setProfile(p); setMemories(newer.memories || []);
        saveProfile(p, newer.updated); saveMemories(newer.memories || [], newer.updated);
      }
      setSyncing('synced');
    } catch (e) { setSyncing(e.message); }
  }
  const pushProfileSoon = (p, m) => live.current.user && cloud.pushProfile(p, m).catch((e) => setSyncing(e.message));
  useEffect(() => {
    const up = () => setOnline(true), down = () => setOnline(false);
    addEventListener('online', up); addEventListener('offline', down);
    return () => { removeEventListener('online', up); removeEventListener('offline', down); };
  }, []);
  useEffect(() => { if (stickRef.current) endRef.current?.scrollIntoView({ block: 'end' }); }, [messages]);
  useEffect(() => { // grow the text box with its content
    const el = boxRef.current; if (!el) return;
    el.style.height = 'auto'; el.style.height = Math.min(el.scrollHeight, 200) + 'px';
  }, [input]);

  const flash = (t) => { setToast(t); setTimeout(() => setToast(''), 2500); };

  // Update a chat in memory, and on the device when `save` is true.
  function update(id, fn, save = true) {
    setChats((list) => {
      const next = list.map((c) => (c.id === id ? fn(c) : c)).sort((a, b) => b.updated - a.updated);
      if (save) { const c = next.find((x) => x.id === id); if (c) store(c); }
      return next;
    });
  }

  /** Gets an answer for `history` in chat `chatId`. Resolves with { text } or { error }. */
  async function ask(chatId, history, { voice = false, onText, signal } = {}) {
    setBusy(true); stickRef.current = true;
    const ctrl = new AbortController(); abortRef.current = ctrl;
    signal?.addEventListener('abort', () => ctrl.abort());
    const reply = { id: uid(), role: 'assistant', content: '' };
    update(chatId, (c) => ({ ...c, messages: [...history, reply] }), false);
    const setReply = (patch, save) =>
      update(chatId, (c) => ({ ...c, updated: Date.now(), messages: c.messages.map((m) => (m.id === reply.id ? { ...m, ...patch } : m)) }), save);
    const { chats, profile, memories } = live.current;
    const question = history[history.length - 1]?.content || '';
    const system = buildSystem({ profile, memories, chats, chatId, question, voice });
    try {
      const { text, provider } = await streamChat(history, {
        system, signal: ctrl.signal,
        onText: (t) => { setReply({ content: t }, false); onText?.(t); },
      });
      setReply({ content: text || '(No answer)', provider }, true);
      if (profile.memoryOn) remember(question);
      return { text };
    } catch (e) {
      if (e.name === 'AbortError') {
        update(chatId, (c) => ({ ...c, messages: c.messages.filter((m) => m.id !== reply.id || m.content) }), true);
        return { text: '', aborted: true };
      }
      if (e instanceof NeedsCode) {
        update(chatId, (c) => ({ ...c, messages: history }), true); setAskCode(true);
        return { error: 'An access code is needed.' };
      }
      const msg = navigator.onLine ? e.message : "You're offline. Your chats are saved on this device; connect to the internet to get new answers.";
      setReply({ content: '', error: msg }, true);
      return { error: msg };
    } finally { setBusy(false); abortRef.current = null; }
  }

  // Quietly learn lasting facts about you from what you said (stored on this device).
  async function remember(text) {
    try {
      const next = await learnFrom(text, live.current.memories);
      if (next) { live.current.memories = next; setMemories(next); saveMemories(next); pushProfileSoon(live.current.profile, next); flash('🧠 Memory updated'); }
    } catch { /* not important */ }
  }

  /** Adds your message to the open chat (or a new one) and returns where to answer. */
  function addUserMessage(text) {
    const userMsg = { id: uid(), role: 'user', content: text };
    const { chats, activeId } = live.current;
    const current = chats.find((c) => c.id === activeId);
    if (!current) {
      const c = { id: uid(), title: text.slice(0, 60), created: Date.now(), updated: Date.now(), messages: [userMsg] };
      live.current.chats = [c, ...chats]; live.current.activeId = c.id;
      setChats((list) => [c, ...list]); store(c); setActiveId(c.id);
      return { id: c.id, history: [userMsg] };
    }
    const history = [...current.messages.filter((m) => !m.error && m.content), userMsg];
    update(current.id, (c) => ({ ...c, updated: Date.now(), messages: history }));
    return { id: current.id, history };
  }

  function send(text = input) {
    text = text.trim();
    if (!text || busy) return;
    setInput('');
    const { id, history } = addUserMessage(text);
    ask(id, history);
  }

  // Voice mode: each thing you say goes into the open chat, and the answer is spoken.
  const voiceTurn = (text, opts) => { const { id, history } = addUserMessage(text); return ask(id, history, { ...opts, voice: true }); };

  function regenerate() {
    if (busy || !chat) return;
    const lastUser = messages.map((m) => m.role).lastIndexOf('user');
    if (lastUser >= 0) ask(chat.id, messages.slice(0, lastUser + 1));
  }

  // 🎤 Dictation: tap to talk, tap again to put the words in the message box.
  async function toggleDictation() {
    if (dictation === 'transcribing') return;
    if (dictation === 'recording') {
      const { mic, rec } = dictRef.current; dictRef.current = null;
      setDictation('transcribing');
      try {
        const blob = await rec.stop(); mic.close();
        const text = (await transcribe(blob)).trim();
        if (text) setInput((v) => (v ? v.trimEnd() + ' ' : '') + text);
        else flash("I didn't catch that");
      } catch (e) { flash(e.message); }
      setDictation(null); boxRef.current?.focus();
      return;
    }
    try {
      const mic = await new Mic().open();
      dictRef.current = { mic, rec: mic.record() };
      setDictation('recording');
    } catch (e) { flash(micError(e)); }
  }

  function startVoice() { if (busy) return; Speaker.unlock(); setVoiceMode(true); }

  function newChat() { if (!busy) { setActiveId(null); setSidebar(false); setInput(''); boxRef.current?.focus(); } }
  function openChat(id) { if (!busy) { setActiveId(id); setSidebar(false); } }
  async function removeChat(id) {
    if (!confirm('Delete this chat?')) return;
    await deleteChat(id);
    if (user) cloud.pushDeletes([id]).catch((e) => setSyncing(e.message));
    setChats((list) => list.filter((c) => c.id !== id));
    if (id === activeId) setActiveId(null);
  }

  const lastAssistant = messages.length && messages[messages.length - 1].role === 'assistant';
  const greeting = profile.name ? `What can I help with, ${profile.name}?` : 'How can I help you today?';

  return (
    <div className="app">
      {sidebar && <div className="scrim" onClick={() => setSidebar(false)} />}
      <aside className={`sidebar ${sidebar ? 'open' : ''}`}>
        <div className="brand"><img src="/logo.png" alt="" /><span>KIE AI</span></div>
        <button className="new-chat" onClick={newChat}><Icon d={I.edit} size={18} /> New chat</button>
        <div className="history-label">Chats</div>
        <nav className="history">
          {chats.length === 0 && <div className="empty-history">Your chats will appear here. They're saved on this device.</div>}
          {chats.map((c) => (
            <div key={c.id} className={`chat-item ${c.id === activeId ? 'active' : ''}`} onClick={() => openChat(c.id)}>
              <span className="chat-title">{c.title}</span>
              <button className="icon-btn small del" title="Delete chat" onClick={(e) => { e.stopPropagation(); removeChat(c.id); }}>
                <Icon d={I.trash} size={15} />
              </button>
            </div>
          ))}
        </nav>
        <button className="side-settings" onClick={() => { setSettings(true); setSidebar(false); }}>
          <span className="me">{(profile.name || 'You').slice(0, 1).toUpperCase()}</span>
          <span className="grow">{profile.name || 'Personalize KIE'}</span>
          <Icon d={I.gear} size={18} />
        </button>
      </aside>

      <main className="main">
        <header className="topbar">
          <button className="icon-btn mobile-only" onClick={() => setSidebar(true)} title="Menu"><Icon d={I.menu} /></button>
          <div className="topbar-title">KIE AI {!online && <span className="offline">Offline</span>}</div>
          <button className="icon-btn mobile-only" onClick={newChat} title="New chat"><Icon d={I.edit} /></button>
        </header>

        <section className="thread" onScroll={(e) => {
          const el = e.currentTarget; stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}>
          {messages.length === 0 ? (
            <div className="welcome">
              <img src="/logo.png" alt="KIE" className="welcome-logo" />
              <h1>{greeting}</h1>
              <div className="suggestions">
                {SUGGESTIONS.map((s) => (
                  <button key={s.title} onClick={() => send(s.text)}>
                    <strong>{s.title}</strong><span>{s.text}</span>
                  </button>
                ))}
              </div>
              <button className="voice-cta" onClick={startVoice}><Icon d={I.wave} size={18} /> Talk to KIE</button>
            </div>
          ) : (
            <div className="messages">
              {messages.map((m, i) => m.role === 'user' ? (
                <div key={m.id} className="row user"><div className="bubble">{m.content}</div></div>
              ) : (
                <div key={m.id} className="row assistant">
                  <img className="avatar" src="/logo.png" alt="" />
                  <div className="answer">
                    {m.error ? <div className="error">⚠️ {m.error}</div>
                      : m.content ? <div className="markdown"><Suspense fallback={<p style={{ whiteSpace: 'pre-wrap' }}>{m.content}</p>}><Markdown text={m.content} /></Suspense></div>
                      : <div className="typing"><i /><i /><i /></div>}
                    {!busy && i === messages.length - 1 && (
                      <div className="actions">
                        {m.content && <CopyButton text={m.content} />}
                        {m.content && <button className="icon-btn small" title="Read aloud" onClick={() => { Speaker.unlock(); new Speaker({ style: profile.voiceStyle, voice: profile.voice }).end(m.content); }}><Icon d={I.wave} size={16} /></button>}
                        <button className="icon-btn small" title="Regenerate" onClick={regenerate}><Icon d={I.retry} size={16} /></button>
                        {m.provider && <span className="provider">{m.provider}</span>}
                      </div>
                    )}
                    {i !== messages.length - 1 && m.content && <div className="actions faint"><CopyButton text={m.content} /></div>}
                  </div>
                </div>
              ))}
              {!busy && !lastAssistant && messages.length > 0 && (
                <div className="row assistant"><button className="retry-link" onClick={regenerate}>Get an answer</button></div>
              )}
              <div ref={endRef} />
            </div>
          )}
        </section>

        <footer className="composer-wrap">
          <form className="composer" onSubmit={(e) => { e.preventDefault(); send(); }}>
            <textarea
              ref={boxRef} rows={1} value={input}
              placeholder={dictation === 'recording' ? 'Listening… tap ✓ when done' : dictation === 'transcribing' ? 'Writing down what you said…' : 'Message KIE'}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && matchMedia('(pointer: fine)').matches) { e.preventDefault(); send(); }
              }}
            />
            {!busy && (
              <button type="button" className={`icon-btn mic ${dictation || ''}`} onClick={toggleDictation}
                title={dictation === 'recording' ? 'Done' : 'Dictate'}>
                {dictation === 'transcribing' ? <span className="spinner" /> : <Icon d={dictation === 'recording' ? I.check : I.mic} />}
              </button>
            )}
            {busy
              ? <button type="button" className="send stop" title="Stop" onClick={() => abortRef.current?.abort()}><Icon d={I.stop} size={16} /></button>
              : input.trim() || dictation
                ? <button type="submit" className="send" title="Send" disabled={!input.trim()}><Icon d={I.send} size={18} /></button>
                : <button type="button" className="send" title="Talk to KIE (voice mode)" onClick={startVoice}><Icon d={I.wave} size={18} /></button>}
          </form>
          <div className="disclaimer">KIE can make mistakes. Check important info.</div>
        </footer>
      </main>

      {toast && <div className="toast">{toast}</div>}

      <Suspense fallback={null}>
        {voiceMode && <VoiceMode profile={profile} onTurn={voiceTurn} onClose={() => { abortRef.current?.abort(); setVoiceMode(false); }} />}
        {settings && (
          <Settings
            profile={profile} memories={memories} user={user} syncing={syncing}
            onSave={(p) => { setProfile(p); saveProfile(p); pushProfileSoon(p, memories); flash('Saved'); }}
            onMemories={(m) => { setMemories(m); saveMemories(m); pushProfileSoon(profile, m); }}
            onDeleteAllChats={async () => {
              if (user) await cloud.pushDeletes(chats.map((c) => c.id)).catch((e) => setSyncing(e.message));
              await deleteAllChats(); setChats([]); setActiveId(null); flash('All chats deleted');
            }}
            onSignIn={async (email, password, create) => {
              if (create) {
                const r = await cloud.signUp(email, password);
                if (r.needsConfirm) return 'Check your email and tap the link to confirm, then come back and sign in.';
              } else await cloud.signIn(email, password);
              const u = await cloud.currentUser();
              live.current.user = u; setUser(u);
              cloud.onAuthChange((x) => { live.current.user = x; setUser(x); });
              await runSync();
              flash('☁️ Signed in: your data is backed up');
              return '';
            }}
            onSignOut={async () => { await cloud.signOut(); live.current.user = null; setUser(null); setSyncing(''); flash('Signed out. Your chats stay on this device.'); }}
            onSyncNow={runSync}
            onClose={() => setSettings(false)}
          />
        )}
      </Suspense>

      {askCode && <CodeDialog onClose={() => setAskCode(false)} onSave={(code) => { localStorage.setItem('kie_code', code); setAskCode(false); regenerate(); }} />}
    </div>
  );
}

// Shown only if you set an access code on Cloudflare (CLOUD_ACCESS_CODE in .env).
function CodeDialog({ onClose, onSave }) {
  const [code, setCode] = useState('');
  return (
    <div className="modal-bg" onClick={onClose}>
      <form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); if (code.trim()) onSave(code.trim()); }}>
        <div className="modal-head"><h2>Enter access code</h2><button type="button" className="icon-btn" onClick={onClose}><Icon d={I.close} /></button></div>
        <p>This KIE app is private. Enter the access code to chat.</p>
        <input autoFocus type="password" value={code} onChange={(e) => setCode(e.target.value)} placeholder="Access code" />
        <button className="primary" type="submit">Continue</button>
      </form>
    </div>
  );
}

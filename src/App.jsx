import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Icon, I } from './icons.jsx';
import { CopyButton } from './CopyButton.jsx';
import { loadChats, saveChat, deleteChat, persist } from './db.js';
import { streamChat, NeedsCode } from './api.js';

// The Markdown renderer is the biggest part of the app: load it after the page is already showing.
const loadMarkdown = () => import('./Markdown.jsx');
const Markdown = lazy(loadMarkdown);

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const SUGGESTIONS = [
  { title: 'Explain a topic', text: 'Explain how the internet works, in simple words' },
  { title: 'Write something', text: 'Write a short, friendly message to invite friends to my birthday' },
  { title: 'Make a plan', text: 'Make me a 4-week plan to learn basic coding' },
  { title: 'Brainstorm ideas', text: 'Give me 10 small business ideas I can start with little money' },
];

/* ---------- app ---------- */
export default function App() {
  const [chats, setChats] = useState([]);
  const [activeId, setActiveId] = useState(null);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [sidebar, setSidebar] = useState(false);
  const [askCode, setAskCode] = useState(false);
  const [online, setOnline] = useState(navigator.onLine);
  const abortRef = useRef(null);
  const endRef = useRef(null);
  const boxRef = useRef(null);
  const stickRef = useRef(true);

  const chat = chats.find((c) => c.id === activeId);
  const messages = chat?.messages || [];

  useEffect(() => { loadChats().then(setChats); persist(); setTimeout(loadMarkdown, 300); }, []);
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

  // Update a chat in memory, and on the device when `save` is true.
  function update(id, fn, save = true) {
    setChats((list) => {
      const next = list.map((c) => (c.id === id ? fn(c) : c)).sort((a, b) => b.updated - a.updated);
      if (save) { const c = next.find((x) => x.id === id); if (c) saveChat(c); }
      return next;
    });
  }

  async function ask(chatId, history) {
    setBusy(true); stickRef.current = true;
    const ctrl = new AbortController(); abortRef.current = ctrl;
    const reply = { id: uid(), role: 'assistant', content: '' };
    update(chatId, (c) => ({ ...c, messages: [...history, reply] }), false);
    const setReply = (patch, save) =>
      update(chatId, (c) => ({ ...c, updated: Date.now(), messages: c.messages.map((m) => (m.id === reply.id ? { ...m, ...patch } : m)) }), save);
    try {
      const { text, provider } = await streamChat(history, { signal: ctrl.signal, onText: (t) => setReply({ content: t }, false) });
      setReply({ content: text || '(No answer)', provider }, true);
    } catch (e) {
      if (e.name === 'AbortError') {
        update(chatId, (c) => ({ ...c, messages: c.messages.filter((m) => m.id !== reply.id || m.content) }), true);
      } else if (e instanceof NeedsCode) {
        update(chatId, (c) => ({ ...c, messages: history }), true); setAskCode(true);
      } else {
        const msg = navigator.onLine ? e.message : "You're offline. Your chats are saved on this device; connect to the internet to get new answers.";
        setReply({ content: '', error: msg }, true);
      }
    } finally { setBusy(false); abortRef.current = null; }
  }

  function send(text = input) {
    text = text.trim();
    if (!text || busy) return;
    setInput('');
    const userMsg = { id: uid(), role: 'user', content: text };
    let id = activeId;
    if (!chat) {
      id = uid();
      const c = { id, title: text.slice(0, 60), created: Date.now(), updated: Date.now(), messages: [userMsg] };
      setChats((list) => [c, ...list]); saveChat(c); setActiveId(id);
      ask(id, [userMsg]);
    } else {
      const history = [...messages.filter((m) => !m.error), userMsg];
      update(id, (c) => ({ ...c, updated: Date.now(), messages: history }));
      ask(id, history);
    }
  }

  function regenerate() {
    if (busy || !chat) return;
    const lastUser = messages.map((m) => m.role).lastIndexOf('user');
    if (lastUser >= 0) ask(chat.id, messages.slice(0, lastUser + 1));
  }

  function newChat() { if (!busy) { setActiveId(null); setSidebar(false); setInput(''); boxRef.current?.focus(); } }
  function openChat(id) { if (!busy) { setActiveId(id); setSidebar(false); } }
  async function removeChat(id) {
    if (!confirm('Delete this chat?')) return;
    await deleteChat(id);
    setChats((list) => list.filter((c) => c.id !== id));
    if (id === activeId) setActiveId(null);
  }

  const lastAssistant = messages.length && messages[messages.length - 1].role === 'assistant';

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
        <div className="side-foot">🔒 Chats are stored only on this device</div>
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
              <h1>How can I help you today?</h1>
              <div className="suggestions">
                {SUGGESTIONS.map((s) => (
                  <button key={s.title} onClick={() => send(s.text)}>
                    <strong>{s.title}</strong><span>{s.text}</span>
                  </button>
                ))}
              </div>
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
              ref={boxRef} rows={1} value={input} placeholder="Message KIE"
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && matchMedia('(pointer: fine)').matches) { e.preventDefault(); send(); }
              }}
            />
            {busy
              ? <button type="button" className="send stop" title="Stop" onClick={() => abortRef.current?.abort()}><Icon d={I.stop} size={16} /></button>
              : <button type="submit" className="send" title="Send" disabled={!input.trim()}><Icon d={I.send} size={18} /></button>}
          </form>
          <div className="disclaimer">KIE can make mistakes. Check important info.</div>
        </footer>
      </main>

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

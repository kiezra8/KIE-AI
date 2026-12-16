import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Icon, I } from './icons.jsx';
import { CopyButton } from './CopyButton.jsx';
import { loadChats, saveChat, deleteChat, deleteAllChats, persist } from './db.js';
import { streamChat, transcribe, generateImage, looksLikeCode, NeedsCode } from './api.js';
import { loadProfile, saveProfile, loadMemories, saveMemories, loadProfileStamp, buildSystem, learnFrom, DEFAULT_PROFILE } from './profile.js';
import { readFile, toApiContent, getVideoFile, saveBlob, shrinkImage } from './attachments.js';
import * as cloud from './sync.js';
import { Mic, micError, Speaker } from './voice.js';

// Load the bigger parts after the page is already showing, so it opens fast.
const loadMarkdown = () => import('./Markdown.jsx');
const Markdown = lazy(loadMarkdown);
import { openAppRequest } from './openApp.js';
const VoiceMode = lazy(() => import('./VoiceMode.jsx'));
const Settings = lazy(() => import('./Settings.jsx'));
const VideoEditor = lazy(() => import('./VideoEditor.jsx'));
const PhotoEditor = lazy(() => import('./PhotoEditor.jsx'));
const photoLib = () => import('./photoEdit.js');
const videoEdit = () => import('./videoEdit.js');

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const IMAGE_ASK = /\b(generate|create|make|draw|design|paint|render|produce|sketch|imagine)\b[^.?!\n]{0,50}\b(image|picture|photo|pic|drawing|illustration|logo|poster|art|artwork|wallpaper|portrait|icon|cartoon|painting|banner|flyer|avatar)s?\b|^(draw|paint|sketch|imagine)\b/i;
const blobToDataUrl = (b) => new Promise((r) => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(b); });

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
  const [files, setFiles] = useState([]);          // attachments waiting to be sent
  const [reading, setReading] = useState(0);       // files being prepared
  const [menu, setMenu] = useState(false);         // the + menu
  const [imageMode, setImageMode] = useState(false);
  const [editor, setEditor] = useState(null);      // the video open in the editor: { file }
  const [photoEditor, setPhotoEditor] = useState(null); // the photo open in the photo editor: { blob }
  const abortRef = useRef(null);
  const endRef = useRef(null);
  const boxRef = useRef(null);
  const stickRef = useRef(true);
  const dictRef = useRef(null);
  const pickRef = useRef(null), cameraRef = useRef(null);
  const live = useRef({}); // latest state for callbacks that outlive a render (voice mode)

  const chat = chats.find((c) => c.id === activeId);
  const messages = chat?.messages || [];
  Object.assign(live.current, { chats, activeId, profile, memories, user });

  useEffect(() => {
    (async () => {
      const [c, p, m] = await Promise.all([loadChats(), loadProfile(), loadMemories()]);
      Object.assign(live.current, { chats: c, profile: p, memories: m });
      setChats(c); setProfile(p); setMemories(m);
      // Opened to talk: from the "Talk" shortcut on the home-screen icon, or the setting on this device.
      const talk = new URLSearchParams(location.search).has('talk');
      if (talk) history.replaceState(null, '', '/');
      if (talk || localStorage.getItem('kie_autotalk')) startVoice();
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

  const flash = (t) => { setToast(t); setTimeout(() => setToast(''), 2800); };

  // Update a chat in memory, and on the device when `save` is true.
  function update(id, fn, save = true) {
    setChats((list) => {
      const next = list.map((c) => (c.id === id ? fn(c) : c)).sort((a, b) => b.updated - a.updated);
      if (save) { const c = next.find((x) => x.id === id); if (c) store(c); }
      return next;
    });
  }

  /** Adds an empty assistant message and returns helpers to fill it in. */
  function startReply(chatId, history) {
    const reply = { id: uid(), role: 'assistant', content: '' };
    update(chatId, (c) => ({ ...c, messages: [...history, reply] }), false);
    // Streaming text is drawn at most once per frame, so long answers stay smooth.
    let queued = null, raf = 0;
    const set = (patch, save) => {
      if (!save) {
        queued = { ...queued, ...patch };
        if (!raf) raf = requestAnimationFrame(() => { raf = 0; const q = queued; queued = null; applyNow(q, false); });
        return;
      }
      cancelAnimationFrame(raf); raf = 0; queued = null;
      applyNow(patch, true);
    };
    const applyNow = (patch, save) => patch && update(chatId, (c) => ({ ...c, updated: Date.now(), messages: c.messages.map((m) => (m.id === reply.id ? { ...m, ...patch } : m)) }), save);
    return { reply, set };
  }

  /** Gets an answer for `history` in chat `chatId`. Resolves with { text } or { error }. */
  async function ask(chatId, history, { voice = false, onText, signal } = {}) {
    setBusy(true); stickRef.current = true;
    const ctrl = new AbortController(); abortRef.current = ctrl;
    signal?.addEventListener('abort', () => ctrl.abort());
    const { reply, set: setReply } = startReply(chatId, history);
    const { chats, profile, memories } = live.current;
    const last = history[history.length - 1] || {};
    const question = last.content || '';
    const system = buildSystem({ profile, memories, chats, chatId, question, voice });
    // Files are sent in full only for the latest messages; older ones are just mentioned (faster, cheaper).
    const withFiles = new Set(history.filter((m) => m.attachments?.length).slice(-2).map((m) => m.id));
    const apiHistory = history.map((m) => ({ role: m.role, content: toApiContent(m, withFiles.has(m.id)) }));
    const textFiles = (last.attachments || []).some((a) => a.kind === 'text');
    try {
      const { text } = await streamChat(apiHistory, {
        system, signal: ctrl.signal, task: looksLikeCode(question) || textFiles ? 'code' : undefined,
        onText: (t) => { setReply({ content: t }, false); onText?.(t); },
      });
      setReply({ content: text || '(No answer)' }, true);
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

  /** Creates a picture from a description and shows it in the chat. */
  async function makeImage(chatId, history, prompt) {
    setBusy(true); stickRef.current = true;
    const ctrl = new AbortController(); abortRef.current = ctrl;
    const { reply, set } = startReply(chatId, history);
    set({ working: 'image' }, false);
    try {
      const blob = await generateImage(prompt, ctrl.signal);
      const fid = uid(); await saveBlob(fid, blob).catch(() => {});
      set({ working: null, image: await shrinkImage(blob).catch(() => blobToDataUrl(blob)), imageFile: fid, content: '' }, true);
    } catch (e) {
      if (e.name === 'AbortError') update(chatId, (c) => ({ ...c, messages: c.messages.filter((m) => m.id !== reply.id) }), true);
      else set({ working: null, error: e.message }, true);
    } finally { setBusy(false); abortRef.current = null; }
  }

  /** AI photo edit from chat: "put me on a beach", "make it anime"… */
  async function editPhoto(chatId, history, prompt, source) {
    setBusy(true); stickRef.current = true;
    const ctrl = new AbortController(); abortRef.current = ctrl;
    const { reply, set } = startReply(chatId, history);
    set({ working: 'image' }, false);
    try {
      const { aiEditPhoto } = await photoLib();
      const blob = await photoBlob(source);
      const out = await aiEditPhoto(blob, prompt, ctrl.signal);
      const fid = uid(); await saveBlob(fid, out);
      set({ working: null, image: await shrinkImage(out, 1536), imageFile: fid, content: '' }, true);
    } catch (e) {
      if (e.name === 'AbortError') update(chatId, (c) => ({ ...c, messages: c.messages.filter((m) => m.id !== reply.id) }), true);
      else set({ working: null, error: e.message }, true);
    } finally { setBusy(false); abortRef.current = null; }
  }

  /** The best copy of a photo we have: the full-quality original if it's still on this device. */
  async function photoBlob({ file, data }) {
    const b = file && await getVideoFile(file);
    if (b) return b;
    if (data) return (await photoLib()).dataUrlToBlob(data);
    throw new Error('That photo is no longer on this device. Please attach it again.');
  }
  async function openPhotoEditor(source) {
    try { setPhotoEditor({ blob: await photoBlob(source) }); } catch (e) { flash(e.message); }
  }
  async function photoDone(blob, summary) {
    setPhotoEditor(null);
    const fid = uid(); await saveBlob(fid, blob);
    const msg = { id: uid(), role: 'assistant', content: `✅ Done: ${summary}`, image: await shrinkImage(blob, 1536), imageFile: fid };
    const { activeId, chats } = live.current;
    if (chats.some((c) => c.id === activeId)) update(activeId, (c) => ({ ...c, updated: Date.now(), messages: [...c.messages, msg] }));
    else {
      const c = { id: uid(), title: 'Edited photo', created: Date.now(), updated: Date.now(), messages: [msg] };
      setChats((l) => [c, ...l]); store(c); setActiveId(c.id);
    }
    stickRef.current = true;
  }

  /** Opens the video editor for a saved video (an attachment or an earlier edit). */
  async function openEditor(fileId) {
    const file = await getVideoFile(fileId);
    if (!file) return flash('That video is no longer on this device. Attach it again.');
    setEditor({ file });
  }
  async function editorDone(blob, summary) {
    setEditor(null);
    const id = uid();
    await saveBlob(id, blob);
    const msg = { id: uid(), role: 'assistant', content: `✅ Done: ${summary}`, video: { id, type: blob.type, name: `kie-edit.${blob.type.includes('mp4') ? 'mp4' : 'webm'}` } };
    const { activeId, chats } = live.current;
    if (chats.some((c) => c.id === activeId)) update(activeId, (c) => ({ ...c, updated: Date.now(), messages: [...c.messages, msg] }));
    else {
      const c = { id: uid(), title: 'Edited video', created: Date.now(), updated: Date.now(), messages: [msg] };
      setChats((l) => [c, ...l]); store(c); setActiveId(c.id);
    }
    stickRef.current = true;
  }

  /** Edits an attached video the way you asked (trim / speed / mute), right on this device. */
  async function editVideo(chatId, history, request, att, refAtt) {
    setBusy(true); stickRef.current = true;
    const { set } = startReply(chatId, history);
    set({ working: 'video', progress: 0 }, false);
    const say = (t) => set({ content: t }, false);
    try {
      const file = await getVideoFile(att.id);
      if (!file) throw new Error('The original video is no longer on this device. Please attach it again.');
      const [{ renderEdit, describePlan }, st] = await Promise.all([videoEdit(), import('./videoStyles.js')]);
      const styles = await st.loadStyles();
      let reference = null;
      if (refAtt) {
        const refFile = await getVideoFile(refAtt.id);
        if (refFile) reference = await st.analyzeReference([refFile], (t) => say(`👀 ${t}`));
      }
      // Captions help the AI find parts to cut ("remove where I say…"), so get the words first when they're mentioned.
      let chunks = null;
      const wantsWords = /\b(caption|subtitle|words|text|say|says|said|talk|um+|uh+|pause|silence)\w*/i.test(request);
      if (wantsWords) { say('📝 Listening to the video…'); chunks = await st.makeCaptions(file, att.duration).catch(() => null); }
      say('✂️ Planning the edit…');
      const look = await st.planLook({ request, duration: att.duration, styles, reference, transcript: chunks });
      if (look.captionStyle && !chunks) { say('📝 Making captions…'); chunks = await st.makeCaptions(file, att.duration).catch(() => null); }
      const plan = st.lookToPlan(look, chunks || []);
      say(`✂️ ${look.summary}… keep KIE open until it's done`);
      const out = await renderEdit(file, plan, (p) => set({ progress: p }, false));
      const id = uid();
      await saveBlob(id, out);
      set({ working: null, progress: null, content: `✅ Done: ${describePlan(plan, att.duration)}${look.captionStyle && !chunks ? " (I couldn't hear speech for captions)" : ''}`, video: { id, type: out.type, name: `kie-edit.${out.type.includes('mp4') ? 'mp4' : 'webm'}` } }, true);
    } catch (e) {
      set({ working: null, progress: null, content: '', error: e.message }, true);
    } finally { setBusy(false); }
  }

  // Quietly learn lasting facts about you from what you said (stored on this device).
  async function remember(text) {
    try {
      const next = await learnFrom(text, live.current.memories);
      if (next) { live.current.memories = next; setMemories(next); saveMemories(next); pushProfileSoon(live.current.profile, next); flash('🧠 Memory updated'); }
    } catch { /* not important */ }
  }

  /** Adds your message to the open chat (or a new one) and returns where to answer. */
  function addUserMessage(text, attachments = []) {
    const userMsg = { id: uid(), role: 'user', content: text, ...(attachments.length ? { attachments } : {}) };
    const { chats, activeId } = live.current;
    const current = chats.find((c) => c.id === activeId);
    if (!current) {
      const title = (text || attachments[0]?.name || 'New chat').slice(0, 60);
      const c = { id: uid(), title, created: Date.now(), updated: Date.now(), messages: [userMsg] };
      live.current.chats = [c, ...chats]; live.current.activeId = c.id;
      setChats((list) => [c, ...list]); store(c); setActiveId(c.id);
      return { id: c.id, history: [userMsg] };
    }
    const history = [...current.messages.filter((m) => !m.error && (m.content || m.image || m.video || m.attachments)), userMsg];
    update(current.id, (c) => ({ ...c, updated: Date.now(), messages: history }));
    return { id: current.id, history };
  }

  async function send(text = input) {
    text = text.trim();
    if ((!text && !files.length) || busy || reading) return;
    const atts = files, wantImage = imageMode || (!atts.length && IMAGE_ASK.test(text));
    setInput(''); setFiles([]); setImageMode(false); setMenu(false);
    const { id, history } = addUserMessage(text, atts);
    if (!atts.length && !wantImage && quickOpen(id, history, text)) return;
    const videos = atts.filter((a) => a.kind === 'video'), video = videos[0];
    const photo = atts.find((a) => a.kind === 'image');
    if (text && (photo || !atts.length)) {
      const { wantsPhotoEdit } = await photoLib();
      if (photo && wantsPhotoEdit(text)) return editPhoto(id, history, text, { file: photo.id, data: photo.data });
      // "now make it night": keep editing the picture KIE just made or edited
      const last = history[history.length - 2];
      if (!photo && !wantImage && last?.role === 'assistant' && last.image && wantsPhotoEdit(text)) return editPhoto(id, history, text, { file: last.imageFile, data: last.image });
    }
    if (wantImage && text) return makeImage(id, history, text);
    if (video && text) {
      const [{ EDIT_WORDS }, { REF_WORDS }] = await Promise.all([videoEdit(), import('./videoStyles.js')]);
      const ref = videos.length > 1 && REF_WORDS.test(text) ? videos[videos.length - 1] : null;
      if (EDIT_WORDS.test(text) || ref) return editVideo(id, history, text, video, ref);
    }
    ask(id, history);
  }

  /** "Open TikTok": opens it at once if the browser allows it (it must be right after a tap), and always gives the button. */
  function quickOpen(chatId, history, text) {
    const app = openAppRequest(text, live.current.profile.nick);
    if (!app) return '';
    const now = !!navigator.userActivation?.isActive;
    const content = `${now ? 'Opening it now. If nothing opens, tap the button.' : 'Tap the button.'}\n\n[${app.label}](${app.href})`;
    startReply(chatId, history).set({ content }, true);
    if (now) window.open(app.href, '_blank', 'noopener');
    return content;
  }

  // Voice mode: each thing you say goes into the open chat, and the answer is spoken.
  const voiceTurn = async (text, opts) => {
    const { id, history } = addUserMessage(text);
    const said = quickOpen(id, history, text);
    if (said) return { text: said };
    return ask(id, history, { ...opts, voice: true });
  };

  function regenerate() {
    if (busy || !chat) return;
    const lastUser = messages.map((m) => m.role).lastIndexOf('user');
    if (lastUser < 0) return;
    const history = messages.slice(0, lastUser + 1), q = history[lastUser];
    if (!q.attachments?.length && IMAGE_ASK.test(q.content)) return makeImage(chat.id, history, q.content);
    ask(chat.id, history);
  }

  /* ---------- attachments ---------- */
  async function addFiles(list) {
    setMenu(false);
    const picked = [...(list || [])].slice(0, 6);
    if (!picked.length) return;
    setReading((n) => n + picked.length);
    for (const f of picked) {
      try { const a = await readFile(f); setFiles((x) => [...x, a]); }
      catch (e) { flash(e.message); }
      setReading((n) => n - 1);
    }
    boxRef.current?.focus();
  }
  function onPaste(e) {
    const imgs = [...(e.clipboardData?.files || [])];
    if (imgs.length) { e.preventDefault(); addFiles(imgs); }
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

  function newChat() { if (!busy) { setActiveId(null); setSidebar(false); setInput(''); setFiles([]); boxRef.current?.focus(); } }
  function openChat(id) { if (!busy) { setActiveId(id); setSidebar(false); } }
  async function removeChat(id) {
    if (!confirm('Delete this chat?')) return;
    await deleteChat(id);
    if (user) cloud.pushDeletes([id]).catch((e) => setSyncing(e.message));
    setChats((list) => list.filter((c) => c.id !== id));
    if (id === activeId) setActiveId(null);
  }

  const lastAssistant = messages.length && messages[messages.length - 1].role === 'assistant';
  const canSend = (input.trim() || files.length) && !reading;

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
              <h1>{profile.name ? `Welcome, ${profile.name}` : 'Welcome'}</h1>
            </div>
          ) : (
            <div className="messages">
              {messages.map((m, i) => m.role === 'user' ? (
                <div key={m.id} className="row user">
                  <div className="user-col">
                    {m.attachments?.length > 0 && <div className="sent-files">{m.attachments.map((a) => a.kind === 'video'
                      ? <div key={a.id} className="vid-wrap"><FileThumb a={a} /><button className="edit-chip" onClick={() => openEditor(a.id)}>✨ Edit</button></div>
                      : a.kind === 'image' ? <div key={a.id} className="vid-wrap"><FileThumb a={a} /><button className="edit-chip" onClick={() => openPhotoEditor({ file: a.id, data: a.data })}>✨ Edit</button></div>
                      : <FileThumb key={a.id} a={a} />)}</div>}
                    {m.content && <div className="bubble">{m.content}</div>}
                  </div>
                </div>
              ) : (
                <div key={m.id} className="row assistant">
                  <img className="avatar" src="/logo.png" alt="" />
                  <div className="answer">
                    {m.error ? <div className="error">⚠️ {m.error}</div>
                      : m.working === 'image' ? <div className="img-placeholder"><span className="spinner" /> Creating your image…</div>
                      : m.image ? <>{m.content && <p className="img-caption">{m.content}</p>}<GeneratedImage src={m.image} file={m.imageFile} onEdit={() => openPhotoEditor({ file: m.imageFile, data: m.image })} /></>
                      : m.working === 'video' ? <div className="img-placeholder"><span className="spinner" /> {m.content || 'Planning the edit…'} {m.progress > 0 && `${Math.round(m.progress * 100)}%`}</div>
                      : m.content ? <div className="markdown"><Suspense fallback={<p style={{ whiteSpace: 'pre-wrap' }}>{m.content}</p>}><Markdown text={m.content} /></Suspense></div>
                      : <div className="typing"><i /><i /><i /></div>}
                    {m.video && <EditedVideo v={m.video} onEdit={() => openEditor(m.video.id)} />}
                    {!busy && i === messages.length - 1 && !m.working && (
                      <div className="actions">
                        {m.content && !m.video && <CopyButton text={m.content} />}
                        {m.content && !m.video && <button className="icon-btn small" title="Read aloud" onClick={() => { Speaker.unlock(); new Speaker({ style: profile.voiceStyle, voice: profile.voice }).end(m.content); }}><Icon d={I.wave} size={16} /></button>}
                        {!m.video && <button className="icon-btn small" title="Regenerate" onClick={regenerate}><Icon d={I.retry} size={16} /></button>}
                      </div>
                    )}
                    {i !== messages.length - 1 && m.content && !m.video && <div className="actions faint"><CopyButton text={m.content} /></div>}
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
          <input ref={pickRef} type="file" hidden multiple accept="image/*,video/*,application/pdf,.pdf,.txt,.md,.csv,.json,.js,.jsx,.ts,.tsx,.py,.java,.kt,.c,.cpp,.cs,.go,.rs,.rb,.php,.html,.css,.xml,.yml,.yaml,.sql,.sh,.dart,.swift,.doc,.docx" onChange={(e) => { addFiles(e.target.files); e.target.value = ''; }} />
          <input ref={cameraRef} type="file" hidden accept="image/*" capture="environment" onChange={(e) => { addFiles(e.target.files); e.target.value = ''; }} />
          <form className="composer" onSubmit={(e) => { e.preventDefault(); send(); }}>
            {(files.length > 0 || reading > 0 || imageMode) && (
              <div className="pending-files">
                {imageMode && <span className="chip-mode"><Icon d={I.image} size={15} /> Create image <button type="button" onClick={() => setImageMode(false)}>×</button></span>}
                {files.map((a) => (
                  <div key={a.id} className="pending">
                    <FileThumb a={a} />
                    <button type="button" className="remove" title="Remove" onClick={() => setFiles((x) => x.filter((f) => f.id !== a.id))}>×</button>
                  </div>
                ))}
                {reading > 0 && <div className="pending loading"><span className="spinner" /></div>}
              </div>
            )}
            <div className="composer-row">
              <div className="plus-wrap">
                <button type="button" className="icon-btn plus" title="Add photos & files" onClick={() => setMenu((v) => !v)} disabled={busy}><Icon d={I.plus} /></button>
                {menu && (
                  <>
                    <div className="menu-scrim" onClick={() => setMenu(false)} />
                    <div className="plus-menu">
                      <button type="button" onClick={() => cameraRef.current.click()}><Icon d={I.camera} size={18} /> Take a photo</button>
                      <button type="button" onClick={() => pickRef.current.click()}><Icon d={I.clip} size={18} /> Photos, videos & files</button>
                      <button type="button" onClick={() => { setImageMode(true); setMenu(false); boxRef.current?.focus(); }}><Icon d={I.image} size={18} /> Create an image</button>
                    </div>
                  </>
                )}
              </div>
              <textarea
                ref={boxRef} rows={1} value={input} onPaste={onPaste}
                placeholder={dictation === 'recording' ? 'Listening… tap ✓ when done' : dictation === 'transcribing' ? 'Writing down what you said…'
                  : imageMode ? 'Describe the image you want' : files.some((f) => f.kind === 'video') ? 'Ask about the video, or how to edit it' : files.length ? 'Ask about this' : 'Message KIE'}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && matchMedia('(pointer: fine)').matches) { e.preventDefault(); send(); }
                }}
              />
              {!busy && (
                <button type="button" className={`icon-btn mic ${dictation || ''}`} onClick={toggleDictation} title={dictation === 'recording' ? 'Done' : 'Dictate'}>
                  {dictation === 'transcribing' ? <span className="spinner" /> : <Icon d={dictation === 'recording' ? I.check : I.mic} />}
                </button>
              )}
              {busy
                ? <button type="button" className="send stop" title="Stop" onClick={() => abortRef.current?.abort()}><Icon d={I.stop} size={16} /></button>
                : canSend || dictation
                  ? <button type="submit" className="send" title="Send" disabled={!canSend}><Icon d={I.send} size={18} /></button>
                  : <button type="button" className="send" title="Voice chat" onClick={startVoice}><Icon d={I.wave} size={18} /></button>}
            </div>
          </form>
        </footer>
      </main>

      {toast && <div className="toast">{toast}</div>}

      <Suspense fallback={null}>
        {voiceMode && <VoiceMode profile={profile} onTurn={voiceTurn} onClose={() => { abortRef.current?.abort(); setVoiceMode(false); }} />}
        {editor && <VideoEditor file={editor.file} onClose={() => setEditor(null)} onDone={editorDone} />}
        {photoEditor && <PhotoEditor blob={photoEditor.blob} onClose={() => setPhotoEditor(null)} onDone={photoDone} />}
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
                if (r.needsConfirm) return 'CONFIRM';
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

/* A small preview of an attached file. */
function FileThumb({ a }) {
  if (a.kind === 'image') return <img className="thumb" src={a.data} alt={a.name} />;
  if (a.kind === 'video') return <div className="thumb video" style={a.poster ? { backgroundImage: `url(${a.poster})` } : undefined}><span>▶</span></div>;
  return <div className="file-chip"><span className="file-ico">{a.kind === 'pdf' ? 'PDF' : 'TXT'}</span><span className="file-name">{a.name}</span></div>;
}

function GeneratedImage({ src, file, onEdit }) {
  const [big, setBig] = useState(false), [full, setFull] = useState('');
  useEffect(() => { // download the full-quality copy when we have it
    let u = '';
    if (file) getVideoFile(file).then((b) => { if (b) { u = URL.createObjectURL(b); setFull(u); } });
    return () => u && URL.revokeObjectURL(u);
  }, [file]);
  return (
    <div className="gen-image">
      <img src={src} alt="Generated" onClick={() => setBig(true)} />
      <div className="btn-row">
        <a className="secondary small-btn" href={full || src} download={`kie-image-${Date.now()}.jpg`}>⬇ Download</a>
        <button className="secondary small-btn" onClick={onEdit}>✨ Edit</button>
      </div>
      {big && <div className="lightbox" onClick={() => setBig(false)}><img src={full || src} alt="" /></div>}
    </div>
  );
}

function EditedVideo({ v, onEdit }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    let u = '';
    getVideoFile(v.id).then((b) => { if (b) { u = URL.createObjectURL(b); setUrl(u); } });
    return () => u && URL.revokeObjectURL(u);
  }, [v.id]);
  if (!url) return <p className="muted">The edited video isn't on this device anymore.</p>;
  return (
    <div className="gen-image">
      <video src={url} controls playsInline />
      <div className="btn-row">
        <a className="secondary small-btn" href={url} download={v.name}>⬇ Download</a>
        <button className="secondary small-btn" onClick={onEdit}>✨ Edit more</button>
      </div>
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

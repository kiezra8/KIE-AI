import { useEffect, useState } from 'react';
import { Icon, I } from './icons.jsx';
import { VOICES } from './profile.js';
import { Speaker } from './voice.js';

/** Personalisation, memory, voice and data settings. Everything here is stored on this device. */
export default function Settings({ profile, memories, user, syncing, onSave, onMemories, onDeleteAllChats, onSignIn, onSignOut, onSyncNow, onClose }) {
  const [p, setP] = useState(profile);
  const [tab, setTab] = useState('you');
  const set = (k) => (e) => setP({ ...p, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });

  function save() { onSave(p); onClose(); }
  function preview() {
    Speaker.unlock();
    const s = new Speaker({ style: p.voiceStyle, voice: p.voice });
    s.end(`Hi${p.name ? ' ' + p.name : ''}! This is how I'll sound when we talk.`);
  }

  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="modal settings" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head"><h2>Settings</h2><button className="icon-btn" onClick={onClose}><Icon d={I.close} /></button></div>
        <div className="tabs">
          {[['you', 'You'], ['memory', 'Memory'], ['voice', 'Voice'], ['styles', 'Styles'], ['pc', 'Phone & PC'], ['account', 'Account'], ['data', 'Data']].map(([id, label]) => (
            <button key={id} className={tab === id ? 'active' : ''} onClick={() => setTab(id)}>{label}</button>
          ))}
        </div>

        <div className="tab-body">
          {tab === 'you' && <>
            <label>What should KIE call you?<input value={p.name} onChange={set('name')} placeholder="Your name" maxLength={40} /></label>
            <label>What should KIE know about you?
              <textarea rows={4} value={p.about} onChange={set('about')} maxLength={1500}
                placeholder="e.g. I'm a student in Kampala, I run a small online shop, I'm learning to code…" /></label>
            <label>How should KIE respond?
              <textarea rows={3} value={p.style} onChange={set('style')} maxLength={1000}
                placeholder="e.g. Be short and direct. Use simple English. Be funny sometimes." /></label>
          </>}

          {tab === 'memory' && <>
            <label className="switch"><input type="checkbox" checked={p.memoryOn} onChange={set('memoryOn')} />
              <span><b>Learn from my chats</b><small>KIE remembers useful things you mention (your name, work, goals, likes) and uses them in later chats.</small></span></label>
            <label className="switch"><input type="checkbox" checked={p.pastChats} onChange={set('pastChats')} />
              <span><b>Look at my earlier chats</b><small>When you ask about something you've talked about before, KIE uses those chats to answer.</small></span></label>
            <div className="mem-list">
              {memories.length === 0 && <p className="muted">Nothing remembered yet. Chat a bit, or tell KIE "remember that…".</p>}
              {memories.map((m) => (
                <div key={m.id} className="mem-item">
                  <span>{m.text}</span>
                  <button className="icon-btn small" title="Forget this" onClick={() => onMemories(memories.filter((x) => x.id !== m.id))}><Icon d={I.trash} size={15} /></button>
                </div>
              ))}
            </div>
            {memories.length > 0 && <button className="danger-link" onClick={() => confirm('Forget everything KIE remembers about you?') && onMemories([])}>Forget all memories</button>}
          </>}

          {tab === 'voice' && <>
            <label>What do you want to call KIE?<input value={p.nick || ''} onChange={set('nick')} placeholder="e.g. Ezra" maxLength={20} /></label>
            <AutoTalk />
            <label>Voice quality
              <select value={p.voiceStyle} onChange={set('voiceStyle')}>
                <option value="natural">Natural (human-like voice, needs internet)</option>
                <option value="fast">Fast (your phone's built-in voice, instant)</option>
              </select></label>
            {p.voiceStyle === 'natural' && <label>Voice
              <select value={p.voice} onChange={set('voice')}>{VOICES.map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}</select></label>}
            <button className="secondary" onClick={preview}>▶ Hear a sample</button>
            <p className="muted">Tap the <b>voice</b> button next to the message box to talk with KIE hands-free, or 🎤 to dictate a message.</p>
          </>}

          {tab === 'styles' && <StylesTab />}

          {tab === 'pc' && <ComputerTab />}

          {tab === 'account' && <Account user={user} syncing={syncing} onSignIn={onSignIn} onSignOut={onSignOut} onSyncNow={onSyncNow} />}

          {tab === 'data' && <>
            <p className="muted">🔒 Your chats, profile and memories are stored on this device. If you sign in under <b>Account</b>, a private copy is also kept in your own cloud database (only your account can read it). They're sent to the AI only as part of your own questions.</p>
            <button className="danger" onClick={() => confirm('Delete ALL chats on this device? This cannot be undone.') && onDeleteAllChats()}>Delete all chats</button>
          </>}
        </div>

        <button className="primary" onClick={save}>Save</button>
      </div>
    </div>
  );
}

/** Sign in to back up chats, profile and memories to the cloud and use them on all your devices. */
function Account({ user, syncing, onSignIn, onSignOut, onSyncNow }) {
  const [mode, setMode] = useState(localStorage.getItem('kie_has_account') ? 'signin' : 'create'); // create | signin | confirm
  const [email, setEmail] = useState(localStorage.getItem('kie_pending_email') || '');
  const [password, setPassword] = useState(''), [password2, setPassword2] = useState(''), [show, setShow] = useState(false);
  const [msg, setMsg] = useState(''), [busy, setBusy] = useState(false);
  const cloud = () => import('./sync.js');

  function problem(text) {
    if (text === 'NOT_CONFIRMED') { setMode('confirm'); setMsg('Your email is not confirmed yet.'); return; }
    if (text === 'ALREADY') { setMode('signin'); setMsg('That email already has an account. Sign in below.'); return; }
    setMsg(text);
  }

  async function create() {
    const e = email.trim();
    if (!e.includes('@')) return setMsg('Enter your email address.');
    if (password.length < 6) return setMsg('Choose a password of at least 6 characters.');
    if (password !== password2) return setMsg("The two passwords don't match.");
    setBusy(true); setMsg('');
    try {
      const r = await onSignIn(e, password, true);
      localStorage.setItem('kie_has_account', '1');
      if (r === 'CONFIRM') { localStorage.setItem('kie_pending_email', e); setMode('confirm'); setMsg(''); }
    } catch (err) { problem(err.message); }
    setBusy(false);
  }

  async function signIn() {
    const e = email.trim();
    if (!e.includes('@') || !password) return setMsg('Enter your email and password.');
    setBusy(true); setMsg('');
    try { await onSignIn(e, password, false); localStorage.setItem('kie_has_account', '1'); localStorage.removeItem('kie_pending_email'); }
    catch (err) { problem(err.message); }
    setBusy(false);
  }

  async function resend() {
    setBusy(true); setMsg('');
    try { await (await cloud()).resendConfirm(email.trim()); setMsg('📧 Sent again. It can take a minute; check Spam too.'); }
    catch (err) { problem(err.message); }
    setBusy(false);
  }

  if (user) {
    const status = syncing === 'syncing' ? '⏳ Syncing…' : syncing === 'synced' ? '✅ Everything is backed up' : syncing ? '⚠️ ' + syncing : '';
    return <>
      <p className="muted">☁️ Signed in as <b>{user.email}</b>. Your chats, profile and memories are backed up and appear on every device where you sign in.</p>
      {status && <p className="muted">{status}</p>}
      <button className="secondary" onClick={onSyncNow}>Sync now</button>
      <button className="danger-link" onClick={onSignOut}>Sign out</button>
    </>;
  }

  if (mode === 'confirm') return <div className="acct">
    <div className="confirm-box">
      <b>📧 Check your email</b>
      <p>We sent a link to <b>{email}</b>. Open it and tap <b>Confirm your mail</b>. Look in <b>Spam/Promotions</b> too (it comes from "Supabase Auth").</p>
      <p>After confirming, come back here and tap the button below.</p>
    </div>
    {msg && <p className="muted">{msg}</p>}
    <label>Password<input type={show ? 'text' : 'password'} autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="The password you chose" /></label>
    <button className="primary" disabled={busy} onClick={signIn}>{busy ? 'Please wait…' : "I've confirmed: sign me in"}</button>
    <button className="secondary" disabled={busy} onClick={resend}>Send the email again</button>
    <button className="danger-link" onClick={() => { setMode('create'); setMsg(''); localStorage.removeItem('kie_pending_email'); }}>Use a different email</button>
  </div>;

  const creating = mode === 'create';
  return <div className="acct">
    <p className="muted">{creating ? 'Create a free account to back up your chats, profile and memories, and get them on your other devices.' : 'Sign in to back up your chats and get them on this device.'} Without an account, everything stays on this device only.</p>
    <label>Email<input type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" /></label>
    <label>Password<input type={show ? 'text' : 'password'} autoComplete={creating ? 'new-password' : 'current-password'} value={password} onChange={(e) => setPassword(e.target.value)} placeholder={creating ? 'Choose a password (6+ characters)' : 'Your password'} /></label>
    {creating && <label>Type the password again<input type={show ? 'text' : 'password'} autoComplete="new-password" value={password2} onChange={(e) => setPassword2(e.target.value)} placeholder="Same password" /></label>}
    <label className="switch"><input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} /><span>Show password</span></label>
    {msg && <p className="acct-msg">{msg}</p>}
    <button className="primary" disabled={busy} onClick={creating ? create : signIn}>{busy ? 'Please wait…' : creating ? 'Create account' : 'Sign in'}</button>
    <button className="link-btn" onClick={() => { setMode(creating ? 'signin' : 'create'); setMsg(''); }}>{creating ? 'Already have an account? Sign in' : 'New here? Create an account'}</button>
  </div>;
}

/** KIE Pilot: the small Windows program that lets KIE use your computer (desktop/KiePilot.cs). */
function AutoTalk() {
  const [on, setOn] = useState(!!localStorage.getItem('kie_autotalk'));
  const flip = (e) => { setOn(e.target.checked); if (e.target.checked) localStorage.setItem('kie_autotalk', '1'); else localStorage.removeItem('kie_autotalk'); };
  return <label className="switch"><input type="checkbox" checked={on} onChange={flip} />
    <span><b>Start listening when I open KIE</b><small>Open the app and just speak, no tapping. Only on this device.</small></span></label>;
}

function ComputerTab() {
  const pc = /Windows/i.test(navigator.userAgent);
  const phone = <>
    <p><b>On your phone</b>, just ask KIE in the chat or by voice, then tap the green button it gives you.</p>
    <p className="muted"><b>Try:</b> "Open TikTok" · "Search YouTube for Afrobeats" · "Open X" · "Call Sarah" · "WhatsApp Mum that I'm on my way" · "Directions to Entebbe Airport" · "Add dentist on Monday at 10 to my calendar"</p>
    <p className="muted small"><b>Talk to Ezra:</b> in the <b>Voice</b> tab, turn on <b>Start listening when I open KIE</b>. A web app can't hear you while it's closed, so open KIE first, then just speak. You can also change the name there.</p>
  </>;
  return <>
    {!pc && phone}
    <p><b>KIE Pilot</b> uses your Windows computer for you. Say or type what you want, and it opens apps, clicks and types.</p>
    {pc ? <a className="primary dl-btn" href="/KIE-Pilot.exe" download="KIE-Pilot.exe">⬇ Download KIE Pilot for Windows</a>
      : <p className="confirm-box">💻 It runs on a Windows computer, not on a phone. Open <b>kie-ai.pages.dev</b> on your PC and come back to this page to download it.</p>}
    <p className="muted small">It's tiny and needs no installing. Windows may say it doesn't recognise the app: choose <b>More info → Run anyway</b>.</p>
    <p className="muted"><b>Try:</b> "Open Calculator and work out 48 times 365" · "Search YouTube for Afrobeats mixes" · "Open my Downloads folder" · "What does this page say about prices?"</p>
    <ul className="muted small pc-list">
      <li><b>Call it by name:</b> say "Ezra, open Calculator". Turn this on or off, or pick another name, with the "Ezra" button.</li>
      <li>Your PC listens for the name by itself. Only a sentence that seems to start with it is sent online to be understood.</li>
      <li>You can also press <b>Ctrl+Alt+Space</b> to talk, and <b>Esc</b> to stop.</li>
      <li>It asks you before things like sending, deleting, paying or installing.</li>
      <li>It never reads or types passwords, and can't use command windows.</li>
      <li>While it works, the text in the window you're using is sent to KIE's online AI, so close private things first.</li>
    </ul>
    {pc && phone}
  </>;
}

/** Your video styles: reference videos + notes that KIE follows when editing. Kept on this device. */
function StylesTab() {
  const [list, setList] = useState(null), [name, setName] = useState(''), [notes, setNotes] = useState('');
  const [vids, setVids] = useState([]), [busy, setBusy] = useState(''), [err, setErr] = useState('');
  const lib = () => import('./videoStyles.js');
  useEffect(() => { lib().then((m) => m.loadStyles()).then(setList); }, []);
  const store = async (next) => { setList(next); (await lib()).saveStyles(next); };

  async function add() {
    if (!name.trim() || (!notes.trim() && !vids.length)) return;
    setErr('');
    try {
      const m = await lib();
      let learned = { description: '', posters: [] };
      if (vids.length) learned = await m.analyzeReference(vids, setBusy);
      const st = { id: m.newStyleId(), name: name.trim(), notes: notes.trim(), description: learned.description, posters: learned.posters, created: Date.now(), isDefault: !list.length };
      await store([st, ...list]);
      setName(''); setNotes(''); setVids([]);
    } catch (e) { setErr(e.message); }
    setBusy('');
  }
  const upd = (id, patch) => store(list.map((s) => (s.id === id ? { ...s, ...patch } : patch.isDefault ? { ...s, isDefault: false } : s)));

  if (!list) return <p className="muted small">Loading…</p>;
  return <>
    <p className="muted small">Add reference videos and say how you like your edits. KIE studies them once and follows your style when you say "edit this my way", name a style, or tap it in the editor's ✨ AI tab. Your ⭐ style is used when you don't say how.</p>
    <div className="style-new">
      <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Style name, e.g. My vlogs" maxLength={40} />
      <textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="How you want it, e.g. fast, warm colours, big yellow captions, cut the pauses, glitch transitions" />
      <label className="pick wide">🎬 {vids.length ? `${vids.length} reference video${vids.length > 1 ? 's' : ''} chosen` : 'Add reference videos (up to 3)'}
        <input type="file" accept="video/*" multiple hidden onChange={(e) => { setVids([...e.target.files].slice(0, 3)); e.target.value = ''; }} /></label>
      <button className="primary" disabled={!!busy || !name.trim() || (!notes.trim() && !vids.length)} onClick={add}>{busy || 'Save style'}</button>
      {err && <p className="error-text">{err}</p>}
    </div>
    {list.map((s) => (
      <div key={s.id} className="style-card">
        <div className="style-head">
          {s.posters?.map((p, i) => <img key={i} src={p} alt="" />)}
          <b>{s.name}</b>
          <button className={s.isDefault ? 'star on' : 'star'} title="Use when I don't say how" onClick={() => upd(s.id, { isDefault: !s.isDefault })}>{s.isDefault ? '⭐' : '☆'}</button>
          <button className="icon-btn" title="Delete" onClick={() => confirm(`Delete the "${s.name}" style?`) && store(list.filter((x) => x.id !== s.id))}><Icon d={I.trash} /></button>
        </div>
        <textarea rows={2} defaultValue={s.notes} placeholder="Your notes for this style" onBlur={(e) => e.target.value !== s.notes && upd(s.id, { notes: e.target.value })} />
        {s.description && <p className="muted small">What KIE learned: {s.description}</p>}
      </div>
    ))}
  </>;
}

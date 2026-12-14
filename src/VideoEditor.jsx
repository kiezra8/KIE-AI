import { useEffect, useRef, useState } from 'react';
import { Icon, I } from './icons.jsx';
import { FILTERS, ADJUSTMENTS, NO_FX, FxRenderer, fitSize } from './videoFx.js';
import { renderEdit, describePlan } from './videoEdit.js';
import { videoLength } from './attachments.js';
import { Compositor, CAPTION_STYLES, STICKERS, SOUNDS, chunkWords, extractSpeech, hitOverlay, needsPerson, playSfx } from './videoCompose.js';
import { transcribeWords } from './api.js';

const fmt = (s) => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;
const SPEEDS = [0.5, 1, 1.5, 2, 3];
const BG_COLORS = ['#ffffff', '#000000', '#16a34a', '#2563eb', '#ec4899', '#facc15'];
const TEXT_COLORS = ['#ffffff', '#facc15', '#16a34a', '#ef4444', '#3b82f6', '#000000'];
const TABS = [['filters', 'Filters'], ['adjust', 'Adjust'], ['trim', 'Trim'], ['bg', 'Background'], ['captions', 'Captions'], ['stickers', 'Stickers & text'], ['sound', 'Sound']];
const uid = () => Math.random().toString(36).slice(2, 9);

/** Snapchat-style video editor. Everything is previewed live and saved on this device. */
export default function VideoEditor({ file, onClose, onDone }) {
  const videoRef = useRef(null), canvasRef = useRef(null), stageRef = useRef(null);
  const [duration, setDuration] = useState(0);
  const [fx, setFx] = useState(NO_FX);
  const [start, setStart] = useState(0), [end, setEnd] = useState(0);
  const [speed, setSpeed] = useState(1), [mute, setMute] = useState(false), [origVol, setOrigVol] = useState(1);
  const [bg, setBg] = useState({ type: 'none' });
  const [captions, setCaptions] = useState({ style: 'pop', chunks: [], sound: 'none' });
  const [overlays, setOverlays] = useState([]);
  const [selected, setSelected] = useState(null);
  const [music, setMusic] = useState(null), [musicVol, setMusicVol] = useState(0.6);
  const [tab, setTab] = useState('filters');
  const [thumbs, setThumbs] = useState({});
  const [busy, setBusy] = useState(''); // what's loading right now
  const [progress, setProgress] = useState(null);
  const [error, setError] = useState('');
  const [newText, setNewText] = useState('');
  const plan = { start, end: end || duration, speed, mute, origVol, fx, bg, captions, overlays, music, musicVol };
  const live = useRef({}); live.current = plan;
  const comp = useRef(null), sfx = useRef({ ac: null, last: null }), musicEl = useRef(null);

  // Load the video, make filter thumbnails, and keep the live preview running.
  useEffect(() => {
    const v = videoRef.current, canvas = canvasRef.current;
    const url = URL.createObjectURL(file);
    let on = true;
    v.src = url;
    v.onloadeddata = async () => {
      const d = await videoLength(v);
      if (!on) return;
      setDuration(d); setEnd(d);
      const [W, H] = fitSize(v.videoWidth, v.videoHeight, 720);
      canvas.width = W; canvas.height = H;
      comp.current = new Compositor(W, H);
      await new Promise((r) => { v.onseeked = r; v.currentTime = Math.min(d / 2, 1); });
      const tc = document.createElement('canvas');
      [tc.width, tc.height] = fitSize(v.videoWidth, v.videoHeight, 120);
      const tr = new FxRenderer(tc);
      const t = {};
      for (const f of FILTERS) { tr.draw(v, { ...NO_FX, filter: f.id }); t[f.id] = tc.toDataURL('image/jpeg', 0.7); }
      setThumbs(t);
      v.currentTime = 0;
      v.play().catch(() => { v.muted = true; v.play().catch(() => {}); });
      const ctx = canvas.getContext('2d');
      const paint = () => {
        if (!on) return;
        const p = live.current;
        if (v.playbackRate !== p.speed) v.playbackRate = p.speed;
        v.volume = p.mute ? 0 : Math.min(1, p.origVol);
        if (v.currentTime < p.start - 0.05 || v.currentTime > p.end) { v.currentTime = p.start; sfx.current.last = null; if (musicEl.current) musicEl.current.currentTime = 0; }
        const chunk = comp.current.draw(v, v.currentTime, p);
        ctx.drawImage(comp.current.out, 0, 0);
        if (chunk && chunk !== sfx.current.last && p.captions.sound !== 'none' && !v.paused) {
          sfx.current.ac ||= new AudioContext();
          playSfx(sfx.current.ac, sfx.current.ac.destination, p.captions.sound);
        }
        if (chunk) sfx.current.last = chunk;
        requestAnimationFrame(paint);
      };
      paint();
    };
    v.onerror = () => setError("Couldn't open this video.");
    return () => { on = false; v.pause(); URL.revokeObjectURL(url); sfx.current.ac?.close(); };
  }, [file]);

  // Things that need the "find the person" model or a background picture.
  useEffect(() => {
    if (!comp.current) return;
    if (needsPerson(plan) || bg.type === 'image') {
      setBusy(needsPerson(plan) ? 'Getting the background tool ready…' : '');
      comp.current.prepare(plan).then(() => setBusy('')).catch((e) => { setBusy(''); setError(e.message); });
    }
  }, [bg, captions.style, captions.chunks.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // Music preview.
  useEffect(() => {
    if (!music) return;
    const a = new Audio(URL.createObjectURL(music)); a.loop = true; a.volume = musicVol; musicEl.current = a;
    if (!videoRef.current.paused) a.play().catch(() => {});
    return () => { a.pause(); URL.revokeObjectURL(a.src); musicEl.current = null; };
  }, [music]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (musicEl.current) musicEl.current.volume = musicVol; }, [musicVol]);

  function togglePlay() {
    const v = videoRef.current;
    if (v.paused) { v.play(); musicEl.current?.play().catch(() => {}); } else { v.pause(); musicEl.current?.pause(); }
  }

  async function autoCaptions() {
    setBusy('Listening to the video…'); setError('');
    try {
      const wav = await extractSpeech(file);
      const r = await transcribeWords(wav);
      let words = r.words || [];
      if (!words.length && r.text) { // no word timings: spread the words evenly
        const list = r.text.split(/\s+/).filter(Boolean), step = duration / Math.max(1, list.length);
        words = list.map((w, i) => ({ w, s: i * step, e: (i + 1) * step }));
      }
      if (!words.length) throw new Error("I couldn't hear any speech in this video.");
      setCaptions((c) => ({ ...c, chunks: chunkWords(words) }));
    } catch (e) { setError(e.message); }
    setBusy('');
  }

  async function save() {
    videoRef.current.pause(); musicEl.current?.pause();
    setProgress(0); setError('');
    try {
      const out = await renderEdit(file, plan, setProgress);
      onDone(out, describePlan(plan, duration));
    } catch (e) { setError(e.message); setProgress(null); }
  }

  /* drag stickers/text on the preview */
  const drag = useRef(null);
  function pos(e) { const r = canvasRef.current.getBoundingClientRect(); return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height]; }
  function onDown(e) {
    const [x, y] = pos(e), c = canvasRef.current;
    const o = hitOverlay(overlays, x, y, c.width, c.height);
    if (o) { drag.current = { id: o.id, dx: o.x - x, dy: o.y - y, moved: false }; setSelected(o.id); c.setPointerCapture(e.pointerId); }
    else drag.current = null;
  }
  function onMove(e) {
    if (!drag.current) return;
    const [x, y] = pos(e), d = drag.current; d.moved = true;
    setOverlays((list) => list.map((o) => (o.id === d.id ? { ...o, x: Math.min(1, Math.max(0, x + d.dx)), y: Math.min(1, Math.max(0, y + d.dy)) } : o)));
  }
  function onUp() { const d = drag.current; drag.current = null; if (!d) togglePlay(); }

  const addSticker = (text) => { const o = { id: uid(), type: 'emoji', text, x: 0.5, y: 0.4, size: 0.16 }; setOverlays((l) => [...l, o]); setSelected(o.id); };
  const addText = () => { if (!newText.trim()) return; const o = { id: uid(), type: 'text', text: newText.trim(), x: 0.5, y: 0.2, size: 0.08, color: '#ffffff' }; setOverlays((l) => [...l, o]); setSelected(o.id); setNewText(''); };
  const sel = overlays.find((o) => o.id === selected);
  const updSel = (patch) => setOverlays((l) => l.map((o) => (o.id === selected ? { ...o, ...patch } : o)));

  return (
    <div className="editor">
      <div className="editor-top">
        <button className="icon-btn light" onClick={onClose} title="Close"><Icon d={I.close} /></button>
        <span>Edit video</span>
        <button className="editor-save" onClick={save} disabled={progress !== null || !duration || !!busy}>Save</button>
      </div>

      <div className="editor-stage" ref={stageRef}>
        <canvas ref={canvasRef} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} style={{ touchAction: 'none' }} />
        <video ref={videoRef} playsInline loop hidden />
        {busy && <div className="editor-busy"><span className="spinner" /> {busy}</div>}
        {progress !== null && (
          <div className="editor-progress"><span className="spinner" /> Saving… {Math.round(progress * 100)}%
            <small>Keep KIE open until it's done: the video plays through once while it's saved{duration > 30 ? ` (about ${Math.ceil((end || duration) - start) > 90 ? Math.ceil(((end || duration) - start) / speed / 60) + ' min' : Math.ceil(((end || duration) - start) / speed) + ' s'})` : ''}.</small></div>
        )}
        {error && <div className="editor-error" onClick={() => setError('')}>⚠️ {error}</div>}
      </div>

      <div className="editor-panel">
        <div className="editor-tabs">
          {TABS.map(([id, label]) => <button key={id} className={tab === id ? 'active' : ''} onClick={() => setTab(id)}>{label}</button>)}
        </div>

        {tab === 'filters' && (
          <div className="filter-row">
            {FILTERS.map((f) => (
              <button key={f.id} className={`filter ${fx.filter === f.id ? 'active' : ''}`} onClick={() => setFx((x) => ({ ...x, filter: f.id }))}>
                {thumbs[f.id] ? <img src={thumbs[f.id]} alt="" /> : <span className="filter-ph" />}
                <span>{f.name}</span>
              </button>
            ))}
          </div>
        )}

        {tab === 'adjust' && (
          <div className="sliders">
            {ADJUSTMENTS.map((a) => (
              <label key={a.id}>
                <span>{a.name}<b>{Math.round((fx[a.id] || 0) * 100)}</b></span>
                <input type="range" min={a.min ?? -1} max={1} step={0.01} value={fx[a.id] || 0} onChange={(e) => setFx((f) => ({ ...f, [a.id]: +e.target.value }))} />
              </label>
            ))}
            <button className="danger-link" onClick={() => setFx((f) => ({ ...NO_FX, filter: f.filter }))}>Reset adjustments</button>
          </div>
        )}

        {tab === 'trim' && (
          <div className="sliders">
            <label><span>Start<b>{fmt(start)}</b></span>
              <input type="range" min={0} max={duration} step={0.1} value={start} onChange={(e) => setStart(Math.min(+e.target.value, (end || duration) - 0.3))} /></label>
            <label><span>End<b>{fmt(end || duration)}</b></span>
              <input type="range" min={0} max={duration} step={0.1} value={end || duration} onChange={(e) => setEnd(Math.max(+e.target.value, start + 0.3))} /></label>
            <div className="speed-row">
              <span>Speed</span>
              {SPEEDS.map((s) => <button key={s} className={speed === s ? 'active' : ''} onClick={() => setSpeed(s)}>{s}x</button>)}
            </div>
          </div>
        )}

        {tab === 'bg' && (
          <div className="sliders">
            <div className="chip-row">
              <button className={bg.type === 'none' ? 'active' : ''} onClick={() => setBg({ type: 'none' })}>Original</button>
              <button className={bg.type === 'blur' ? 'active' : ''} onClick={() => setBg({ type: 'blur' })}>Blur</button>
              {BG_COLORS.map((c) => <button key={c} className={`swatch ${bg.type === 'color' && bg.color === c ? 'active' : ''}`} style={{ background: c }} onClick={() => setBg({ type: 'color', color: c })} title={c} />)}
              <label className={`pick ${bg.type === 'image' ? 'active' : ''}`}>🖼️ Photo
                <input type="file" accept="image/*" hidden onChange={(e) => e.target.files[0] && setBg({ type: 'image', image: e.target.files[0] })} /></label>
            </div>
            <p className="muted small">Works best with one person in clear view. The first time, a small AI tool (about 250 KB) is downloaded.</p>
          </div>
        )}

        {tab === 'captions' && (
          <div className="sliders">
            {!captions.chunks.length
              ? <button className="primary" onClick={autoCaptions} disabled={!!busy}>✨ Make captions from the speech</button>
              : <>
                <div className="chip-row">
                  {CAPTION_STYLES.map((s) => <button key={s.id} className={captions.style === s.id ? 'active' : ''} onClick={() => setCaptions((c) => ({ ...c, style: s.id }))}>{s.name}</button>)}
                </div>
                <div className="chip-row">
                  <span className="lbl">Sound when they appear:</span>
                  {SOUNDS.map((s) => <button key={s.id} className={captions.sound === s.id ? 'active' : ''} onClick={() => { setCaptions((c) => ({ ...c, sound: s.id })); if (s.id !== 'none') { sfx.current.ac ||= new AudioContext(); playSfx(sfx.current.ac, sfx.current.ac.destination, s.id); } }}>{s.name}</button>)}
                </div>
                <div className="cap-list">
                  {captions.chunks.map((c, i) => (
                    <div key={i} className="cap-item">
                      <span className="cap-time">{fmt(c.s)}</span>
                      <input value={c.text} onChange={(e) => setCaptions((cc) => ({ ...cc, chunks: cc.chunks.map((x, j) => (j === i ? { ...x, text: e.target.value, words: retime(x, e.target.value) } : x)) }))} />
                    </div>
                  ))}
                </div>
                <button className="danger-link" onClick={() => setCaptions((c) => ({ ...c, chunks: [] }))}>Remove captions</button>
              </>}
          </div>
        )}

        {tab === 'stickers' && (
          <div className="sliders">
            <div className="sticker-row">{STICKERS.map((s) => <button key={s} onClick={() => addSticker(s)}>{s}</button>)}</div>
            <div className="text-add">
              <input value={newText} onChange={(e) => setNewText(e.target.value)} placeholder="Type text to add…" maxLength={60} onKeyDown={(e) => e.key === 'Enter' && addText()} />
              <button className="primary" onClick={addText}>Add</button>
            </div>
            {sel ? <>
              <label><span>Size<b>{Math.round(sel.size * 100)}</b></span>
                <input type="range" min={0.04} max={0.4} step={0.01} value={sel.size} onChange={(e) => updSel({ size: +e.target.value })} /></label>
              {sel.type === 'text' && <div className="chip-row">{TEXT_COLORS.map((c) => <button key={c} className={`swatch ${sel.color === c ? 'active' : ''}`} style={{ background: c }} onClick={() => updSel({ color: c })} />)}</div>}
              <button className="danger-link" onClick={() => { setOverlays((l) => l.filter((o) => o.id !== selected)); setSelected(null); }}>Delete selected</button>
            </> : overlays.length > 0 && <p className="muted small">Drag stickers and text on the video to move them. Tap one to resize it.</p>}
          </div>
        )}

        {tab === 'sound' && (
          <div className="sliders">
            <label><span>Original sound<b>{mute ? 'off' : Math.round(origVol * 100)}</b></span>
              <input type="range" min={0} max={1} step={0.01} value={mute ? 0 : origVol} onChange={(e) => { setMute(false); setOrigVol(+e.target.value); }} /></label>
            <label className="switch"><input type="checkbox" checked={mute} onChange={(e) => setMute(e.target.checked)} /><span><b>Remove original sound</b></span></label>
            <label className="pick wide">🎵 {music ? `Music: ${music.name}` : 'Add music from your phone'}
              <input type="file" accept="audio/*" hidden onChange={(e) => e.target.files[0] && setMusic(e.target.files[0])} /></label>
            {music && <>
              <label><span>Music volume<b>{Math.round(musicVol * 100)}</b></span>
                <input type="range" min={0} max={1} step={0.01} value={musicVol} onChange={(e) => setMusicVol(+e.target.value)} /></label>
              <button className="danger-link" onClick={() => setMusic(null)}>Remove music</button>
            </>}
          </div>
        )}
      </div>
    </div>
  );
}

// After editing a caption's text, spread its words over the same time.
function retime(chunk, text) {
  const list = text.split(/\s+/).filter(Boolean), step = (chunk.e - chunk.s) / Math.max(1, list.length);
  return list.map((w, i) => ({ w, s: chunk.s + i * step, e: chunk.s + (i + 1) * step }));
}

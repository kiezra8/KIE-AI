import { useEffect, useRef, useState } from 'react';
import { Icon, I } from './icons.jsx';
import { FILTERS, ADJUSTMENTS, NO_FX, FxRenderer, describeFx } from './videoFx.js';
import { STICKERS, drawOverlay, hitOverlay } from './videoCompose.js';
import { aiEditPhoto, AI_QUICK } from './photoEdit.js';

const TABS = [['ai', '✨ AI'], ['filters', 'Filters'], ['adjust', 'Adjust'], ['crop', 'Crop'], ['stickers', 'Overlays']];
const ASPECTS = [['orig', 'Original', 0], ['1:1', 'Square', 1], ['4:5', 'Portrait 4:5', 4 / 5], ['9:16', 'Story 9:16', 9 / 16], ['16:9', 'Wide 16:9', 16 / 9]];
const TEXT_COLORS = ['#ffffff', '#facc15', '#16a34a', '#ef4444', '#3b82f6', '#000000'];
const uid = () => Math.random().toString(36).slice(2, 9);

const toBitmap = async (blob) => {
  try { return await createImageBitmap(blob); } catch {
    return new Promise((res, rej) => {
      const u = URL.createObjectURL(blob), i = new Image();
      i.onload = () => res(i); i.onerror = () => rej(new Error("That photo can't be opened. Try a JPG or PNG."));
      i.src = u;
    });
  }
};
const dims = (img) => [img.naturalWidth || img.width, img.naturalHeight || img.height];

/** Draws the photo with rotation/crop → filters → stickers & text, at most `max` px on the long side. */
function compose(img, s, max, fxr) {
  const [w0, h0] = dims(img);
  const turned = s.rot % 180 !== 0, rw = turned ? h0 : w0, rh = turned ? w0 : h0;
  const r = ASPECTS.find((a) => a[0] === s.aspect)?.[2] || rw / rh;
  let cw = rw, ch = rw / r; if (ch > rh) { ch = rh; cw = rh * r; }
  const k = Math.min(1, max / Math.max(cw, ch)), W = Math.round(cw * k), H = Math.round(ch * k);
  const base = Object.assign(document.createElement('canvas'), { width: W, height: H }), b = base.getContext('2d');
  b.imageSmoothingQuality = 'high';
  b.translate(W / 2, H / 2); b.rotate((s.rot * Math.PI) / 180); b.scale(s.flip ? -1 : 1, 1);
  b.drawImage(img, (-w0 * k) / 2, (-h0 * k) / 2, w0 * k, h0 * k);
  fxr.canvas.width = W; fxr.canvas.height = H;
  fxr.draw(base, s.fx);
  const out = Object.assign(document.createElement('canvas'), { width: W, height: H }), o = out.getContext('2d');
  o.drawImage(fxr.canvas, 0, 0);
  for (const ov of s.overlays) drawOverlay(o, W, H, ov);
  return out;
}

/** Photo editor: AI edits, filters, adjustments, crop/rotate, stickers & text. Saves at full quality. */
export default function PhotoEditor({ blob, onClose, onDone }) {
  const canvasRef = useRef(null), fxr = useRef(null);
  const [cur, setCur] = useState(blob), [undo, setUndo] = useState([]), [img, setImg] = useState(null);
  const [fx, setFx] = useState(NO_FX), [aspect, setAspect] = useState('orig'), [rot, setRot] = useState(0), [flip, setFlip] = useState(false);
  const [overlays, setOverlays] = useState([]), [selected, setSelected] = useState(null), [newText, setNewText] = useState('');
  const [tab, setTab] = useState('ai'), [ask, setAsk] = useState(''), [busy, setBusy] = useState(''), [error, setError] = useState('');
  const [thumbs, setThumbs] = useState({}), [aiDone, setAiDone] = useState([]);
  const state = { fx, aspect, rot, flip, overlays };

  useEffect(() => { let on = true; toBitmap(cur).then((i) => on && setImg(i)).catch((e) => setError(e.message)); return () => { on = false; }; }, [cur]);

  // Filter thumbnails (once per photo).
  useEffect(() => {
    if (!img) return;
    const tc = document.createElement('canvas'), r = new FxRenderer(tc), t = {};
    const [w, h] = dims(img), k = 120 / Math.max(w, h);
    const small = Object.assign(document.createElement('canvas'), { width: Math.round(w * k), height: Math.round(h * k) });
    small.getContext('2d').drawImage(img, 0, 0, small.width, small.height);
    tc.width = small.width; tc.height = small.height;
    for (const f of FILTERS) { r.draw(small, { ...NO_FX, filter: f.id }); t[f.id] = tc.toDataURL('image/jpeg', 0.7); }
    setThumbs(t);
  }, [img]);

  // Live preview.
  useEffect(() => {
    if (!img) return;
    fxr.current ||= new FxRenderer(document.createElement('canvas'));
    const out = compose(img, state, 1080, fxr.current), c = canvasRef.current;
    c.width = out.width; c.height = out.height; c.getContext('2d').drawImage(out, 0, 0);
  }, [img, fx, aspect, rot, flip, overlays]); // eslint-disable-line react-hooks/exhaustive-deps

  async function runAI(prompt, label) {
    if (!prompt.trim()) return;
    setBusy('KIE is editing your photo…'); setError('');
    try {
      const out = await aiEditPhoto(cur, prompt);
      setUndo((u) => [...u, cur]); setCur(out); setAiDone((l) => [...l, label || prompt]); setAsk('');
    } catch (e) { setError(e.message); }
    setBusy('');
  }
  function undoAI() { setUndo((u) => { const prev = u[u.length - 1]; if (prev) { setCur(prev); setAiDone((l) => l.slice(0, -1)); } return u.slice(0, -1); }); }

  async function save() {
    setBusy('Saving in full quality…');
    try {
      const out = compose(img, state, 4096, new FxRenderer(document.createElement('canvas')));
      const result = await new Promise((r) => out.toBlob(r, 'image/jpeg', 0.93));
      const parts = [...aiDone.map((a) => `AI: ${a.length > 60 ? a.slice(0, 57) + '…' : a}`)];
      const f = describeFx(fx); if (f) parts.push(f);
      if (aspect !== 'orig') parts.push(`cropped to ${aspect}`);
      if (rot) parts.push(`rotated ${rot}°`);
      if (flip) parts.push('flipped');
      if (overlays.length) parts.push(`${overlays.length} sticker${overlays.length > 1 ? 's' : ''}/text`);
      onDone(result, parts.join(', ') || 'no changes');
    } catch (e) { setError(e.message); setBusy(''); }
  }

  /* drag stickers/text */
  const drag = useRef(null);
  const pos = (e) => { const r = canvasRef.current.getBoundingClientRect(); return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height]; };
  function onDown(e) {
    const [x, y] = pos(e), c = canvasRef.current, o = hitOverlay(overlays, x, y, c.width, c.height);
    if (o) { drag.current = { id: o.id, dx: o.x - x, dy: o.y - y }; setSelected(o.id); c.setPointerCapture(e.pointerId); } else { drag.current = null; setSelected(null); }
  }
  function onMove(e) {
    const d = drag.current; if (!d) return;
    const [x, y] = pos(e);
    setOverlays((l) => l.map((o) => (o.id === d.id ? { ...o, x: Math.min(1, Math.max(0, x + d.dx)), y: Math.min(1, Math.max(0, y + d.dy)) } : o)));
  }
  const addSticker = (text) => { const o = { id: uid(), type: 'emoji', text, x: 0.5, y: 0.4, size: 0.16 }; setOverlays((l) => [...l, o]); setSelected(o.id); };
  const addText = () => { if (!newText.trim()) return; const o = { id: uid(), type: 'text', text: newText.trim(), x: 0.5, y: 0.2, size: 0.08, color: '#ffffff' }; setOverlays((l) => [...l, o]); setSelected(o.id); setNewText(''); };
  const sel = overlays.find((o) => o.id === selected);
  const updSel = (patch) => setOverlays((l) => l.map((o) => (o.id === selected ? { ...o, ...patch } : o)));

  return (
    <div className="editor">
      <div className="editor-top">
        <button className="icon-btn light" onClick={onClose} title="Close"><Icon d={I.close} /></button>
        <span>Edit photo</span>
        <button className="editor-save" onClick={save} disabled={!img || !!busy}>Save</button>
      </div>

      <div className="editor-stage">
        <canvas ref={canvasRef} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={() => (drag.current = null)} style={{ touchAction: 'none' }} />
        {busy && <div className="editor-busy"><span className="spinner" /> {busy}</div>}
        {error && <div className="editor-error" onClick={() => setError('')}>⚠️ {error}</div>}
      </div>

      <div className="editor-panel">
        <div className="editor-tabs">
          {TABS.map(([id, label]) => <button key={id} className={tab === id ? 'active' : ''} onClick={() => setTab(id)}>{label}</button>)}
        </div>

        {tab === 'ai' && (
          <div className="sliders">
            <div className="text-add">
              <textarea rows={2} value={ask} onChange={(e) => setAsk(e.target.value)} placeholder="Say what to change… e.g. put me on a beach at sunset, make my shirt black, remove the people behind me" />
              <button className="primary" disabled={!ask.trim() || !!busy} onClick={() => runAI(ask)}>Do it</button>
            </div>
            <div className="chip-row">
              {AI_QUICK.map(([name, prompt]) => <button key={name} disabled={!!busy} onClick={() => runAI(prompt, name)}>{name}</button>)}
            </div>
            {undo.length > 0 && <button className="danger-link" onClick={undoAI} disabled={!!busy}>↶ Undo last AI edit</button>}
            <p className="muted small">AI edits take about 5–10 seconds and need internet. Everything else works offline.</p>
          </div>
        )}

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

        {tab === 'crop' && (
          <div className="sliders">
            <div className="chip-row">{ASPECTS.map(([id, name]) => <button key={id} className={aspect === id ? 'active' : ''} onClick={() => setAspect(id)}>{name}</button>)}</div>
            <div className="chip-row">
              <button onClick={() => setRot((r) => (r + 270) % 360)}>⟲ Rotate left</button>
              <button onClick={() => setRot((r) => (r + 90) % 360)}>⟳ Rotate right</button>
              <button className={flip ? 'active' : ''} onClick={() => setFlip((f) => !f)}>⇋ Flip</button>
            </div>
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
            </> : overlays.length > 0 && <p className="muted small">Drag stickers and text on the photo to move them. Tap one to resize it.</p>}
          </div>
        )}
      </div>
    </div>
  );
}

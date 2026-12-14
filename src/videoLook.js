// Effects (slow zoom, pulse, shake, glitch, grain, cinema bars) and transitions (fade, flash, zoom,
// whip, blur, glitch) for the video editor, plus the timeline: which parts of the video are kept.
// All drawing is plain canvas so it works on any phone, at full quality.

export const EFFECTS = [
  { id: 'zoom', name: 'Slow zoom' },
  { id: 'pulse', name: 'Beat pulse' },
  { id: 'shake', name: 'Shake' },
  { id: 'glitch', name: 'Glitch' },
  { id: 'grain', name: 'Film grain' },
  { id: 'bars', name: 'Cinema bars' },
];

export const TRANSITIONS = [
  { id: 'none', name: 'None' },
  { id: 'fade', name: 'Fade' },
  { id: 'flash', name: 'Flash' },
  { id: 'zoom', name: 'Zoom punch' },
  { id: 'whip', name: 'Whip' },
  { id: 'blur', name: 'Blur' },
  { id: 'glitch', name: 'Glitch' },
];

const TRANSITION_SECONDS = 0.35; // in the finished video

/* ---------------- timeline ---------------- */

/** The kept parts of the video, in source seconds, with where each lands in the finished video. */
export function timeline(plan) {
  const start = plan.start || 0, end = plan.end, speed = plan.speed || 1;
  const cuts = (plan.cuts || []).map(([a, b]) => [Math.max(start, Math.min(a, b)), Math.min(end, Math.max(a, b))])
    .filter(([a, b]) => b - a > 0.05).sort((x, y) => x[0] - y[0]);
  const segs = [];
  let s = start;
  for (const [a, b] of cuts) { if (a > s + 0.05) segs.push({ s, e: a }); s = Math.max(s, b); }
  if (end > s + 0.05) segs.push({ s, e: end });
  if (!segs.length) segs.push({ s: start, e: Math.max(start + 0.2, end) });
  let o = 0;
  for (const g of segs) { g.o = o; o += (g.e - g.s) / speed; }
  return { segs, total: o, speed };
}

/** Where source time t is: which part, its time in the finished video, and how near a join it is. */
export function locate(t, tl) {
  for (let i = 0; i < tl.segs.length; i++) {
    const g = tl.segs[i];
    if (t >= g.s - 0.02 && t <= g.e + 0.02) {
      return { i, out: g.o + Math.max(0, t - g.s) / tl.speed, since: Math.max(0, t - g.s) / tl.speed, left: Math.max(0, g.e - t) / tl.speed };
    }
  }
  return null; // inside a cut-out part
}

/** If t is inside a removed part, the time to jump to (or null). */
export function skipTo(t, tl) {
  for (const g of tl.segs) { if (t < g.s - 0.02) return g.s; if (t <= g.e + 0.02) return null; }
  return tl.segs[0].s; // past the end: loop
}

export const hasLook = (p) => !!(p.effects?.length || (p.transition && p.transition !== 'none'));

/* ---------------- drawing ---------------- */

const rand = (n) => { const x = Math.sin(n * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };
const ease = (k) => k * k;

let grainTile;
function grain() {
  if (grainTile) return grainTile;
  grainTile = Object.assign(document.createElement('canvas'), { width: 256, height: 256 });
  const g = grainTile.getContext('2d'), img = g.createImageData(256, 256);
  for (let i = 0; i < img.data.length; i += 4) { const v = 128 + (Math.random() - 0.5) * 255; img.data[i] = img.data[i + 1] = img.data[i + 2] = v; img.data[i + 3] = 255; }
  g.putImageData(img, 0, 0);
  return grainTile;
}

/** How strongly a transition shows on this frame (1 right at a join, 0 when far from one) and which side. */
function transitionAt(loc, tl) {
  if (!loc) return null;
  const D = TRANSITION_SECONDS;
  const kin = loc.since < D ? 1 - loc.since / D : 0;
  const kout = loc.left < D ? 1 - loc.left / D : 0;
  // Fade/flash also at the very start and end; movement transitions only where parts join.
  const atJoinIn = loc.i > 0, atJoinOut = loc.i < tl.segs.length - 1;
  return { kin, kout, atJoinIn, atJoinOut };
}

/** Camera moves on the picture (before captions and stickers are drawn). */
export function drawCamera(c, t, plan, tl) {
  const fx = plan.effects || [], tr = plan.transition || 'none';
  if (!fx.length && tr === 'none') return;
  const loc = locate(t, tl);
  const out = loc ? loc.out : 0;
  let scale = 1, dx = 0, dy = 0, blur = 0;
  if (fx.includes('zoom')) scale *= 1 + 0.12 * Math.min(1, out / Math.max(1, tl.total));
  if (fx.includes('pulse')) { const ph = (out % 0.5) / 0.5; scale *= 1 + 0.045 * Math.exp(-ph * 7); }
  if (fx.includes('shake')) { const n = Math.floor(out * 24); dx += (rand(n) - 0.5) * c.W * 0.014; dy += (rand(n + 99) - 0.5) * c.H * 0.012; }
  const k = transitionAt(loc, tl);
  if (k) {
    const kin = k.atJoinIn ? k.kin : 0, kout = k.atJoinOut ? k.kout : 0, kk = Math.max(kin, kout);
    if (tr === 'zoom' && kk) { scale *= 1 + 0.4 * ease(kk); blur += 5 * kk; }
    if (tr === 'blur' && kk) blur += 18 * kk;
    if (tr === 'whip') {
      if (kout) { dx -= c.W * 0.7 * ease(kout); blur += 12 * kout; }
      if (kin) { dx += c.W * 0.7 * ease(kin); blur += 12 * kin; }
    }
  }
  if (scale === 1 && !dx && !dy && !blur) return;
  const { ctx, W, H, tmp, tctx } = c;
  tctx.clearRect(0, 0, W, H); tctx.drawImage(c.out, 0, 0);
  ctx.save();
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
  if (blur) ctx.filter = `blur(${blur.toFixed(1)}px)`;
  // Over-scale slightly when shaking or blurring so no empty edges show.
  const s = scale * (dx || dy || blur ? 1.04 : 1);
  ctx.translate(W / 2 + dx, H / 2 + dy); ctx.scale(s, s);
  ctx.drawImage(tmp, -W / 2, -H / 2);
  ctx.restore();
}

/** Black cinema bars (drawn under captions and stickers so text stays readable). */
export function drawBars(c, plan) {
  if (!plan.effects?.includes('bars')) return;
  const { ctx, W, H } = c, b = Math.round(H * 0.09);
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, b); ctx.fillRect(0, H - b, W, b);
}

/** Finishing touches over everything (glitch, grain, bars, fades). */
export function drawFinish(c, t, plan, tl) {
  const fx = plan.effects || [], tr = plan.transition || 'none';
  if (!fx.length && tr === 'none') return;
  const { ctx, W, H } = c;
  const loc = locate(t, tl);
  const out = loc ? loc.out : 0;
  const k = transitionAt(loc, tl);
  let glitch = 0;
  if (fx.includes('glitch')) { const ph = out % 1.6; if (ph < 0.14) glitch = 0.7; }
  if (tr === 'glitch' && k) glitch = Math.max(glitch, k.atJoinIn ? k.kin : 0, k.atJoinOut ? k.kout : 0, k.kin * (loc.i === 0 ? 1 : 0));
  if (glitch > 0.05) {
    const { tmp, tctx } = c;
    tctx.clearRect(0, 0, W, H); tctx.drawImage(c.out, 0, 0);
    const n = Math.floor(out * 30);
    for (let i = 0; i < 7; i++) {
      const y = rand(n + i) * H, h = H * (0.02 + rand(n + i + 50) * 0.08), off = (rand(n + i + 9) - 0.5) * W * 0.12 * glitch;
      ctx.drawImage(tmp, 0, y, W, h, off, y, W, h);
    }
    ctx.save(); ctx.globalCompositeOperation = 'screen'; ctx.globalAlpha = 0.35 * glitch;
    ctx.drawImage(tmp, W * 0.012 * glitch, 0);
    ctx.restore();
  }
  if (fx.includes('grain')) {
    ctx.save(); ctx.globalCompositeOperation = 'overlay'; ctx.globalAlpha = 0.16;
    const p = ctx.createPattern(grain(), 'repeat'), n = Math.floor(out * 24);
    ctx.translate(-rand(n) * 256, -rand(n + 3) * 256); ctx.fillStyle = p; ctx.fillRect(0, 0, W + 256, H + 256);
    ctx.restore();
  }
  if (k && (tr === 'fade' || tr === 'flash')) {
    const a = ease(Math.max(k.kin, k.kout));
    if (a > 0.01) { ctx.fillStyle = tr === 'fade' ? `rgba(0,0,0,${a})` : `rgba(255,255,255,${a})`; ctx.fillRect(0, 0, W, H); }
  }
}

export function describeLook(p) {
  const out = [];
  for (const e of p.effects || []) out.push(EFFECTS.find((x) => x.id === e)?.name.toLowerCase());
  if (p.transition && p.transition !== 'none') out.push(`${TRANSITIONS.find((x) => x.id === p.transition)?.name.toLowerCase()} transitions`);
  if (p.cuts?.length) out.push(`${p.cuts.length} part${p.cuts.length > 1 ? 's' : ''} cut out`);
  return out.filter(Boolean).join(', ');
}

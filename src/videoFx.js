// Video filters and adjustments (brightness, contrast, sharpness, colour filters), drawn with the phone's
// graphics chip (WebGL) so they're smooth even while recording.

export const FILTERS = [
  { id: 'none', name: 'Original', p: {} },
  { id: 'vivid', name: 'Vivid', p: { s: 1.45, c: 1.12 } },
  { id: 'warm', name: 'Golden', p: { w: 0.28, s: 1.12, b: 1.04 } },
  { id: 'cool', name: 'Cool', p: { w: -0.3, s: 1.05 } },
  { id: 'bw', name: 'B&W', p: { s: 0, c: 1.18 } },
  { id: 'vintage', name: 'Vintage', p: { sep: 0.55, c: 0.92, vig: 0.45, fade: 0.1 } },
  { id: 'fade', name: 'Fade', p: { fade: 0.22, s: 0.8, c: 0.9 } },
  { id: 'dramatic', name: 'Dramatic', p: { c: 1.38, s: 0.85, vig: 0.6, b: 0.96 } },
  { id: 'glow', name: 'Glow', p: { b: 1.1, s: 1.2, fade: 0.06, w: 0.08, glow: 0.5 } },
  { id: 'noir', name: 'Noir', p: { s: 0, c: 1.5, vig: 0.7, b: 0.92 } },
];

export const ADJUSTMENTS = [
  { id: 'brightness', name: 'Brightness' },
  { id: 'contrast', name: 'Contrast' },
  { id: 'saturation', name: 'Saturation' },
  { id: 'warmth', name: 'Warmth' },
  { id: 'sharpness', name: 'Sharpness', min: 0 },
  { id: 'vignette', name: 'Vignette', min: 0 },
];

export const NO_FX = { filter: 'none', brightness: 0, contrast: 0, saturation: 0, warmth: 0, sharpness: 0, vignette: 0 };

/** Turns a filter + slider values (-1..1) into shader settings. */
export function shaderParams(fx = NO_FX) {
  const p = (FILTERS.find((f) => f.id === fx.filter) || FILTERS[0]).p;
  return {
    b: (p.b ?? 1) * (1 + 0.5 * (fx.brightness || 0)),
    c: (p.c ?? 1) * (1 + 0.6 * (fx.contrast || 0)),
    s: (p.s ?? 1) * (1 + (fx.saturation || 0)),
    w: (p.w ?? 0) + 0.4 * (fx.warmth || 0),
    sh: Math.max(0, fx.sharpness || 0) * 1.5,
    vig: Math.max(p.vig ?? 0, fx.vignette || 0),
    sep: p.sep ?? 0, fade: p.fade ?? 0, glow: p.glow ?? 0,
  };
}
export const hasFx = (fx) => fx && JSON.stringify({ ...NO_FX, ...fx }) !== JSON.stringify(NO_FX);

export function describeFx(fx) {
  const out = [];
  const f = FILTERS.find((x) => x.id === fx.filter);
  if (f && f.id !== 'none') out.push(`${f.name} filter`);
  for (const a of ADJUSTMENTS) {
    const v = fx[a.id] || 0;
    if (Math.abs(v) >= 0.05) out.push(`${a.name.toLowerCase()} ${v > 0 ? '+' : ''}${Math.round(v * 100)}`);
  }
  return out.join(', ');
}

const VERT = `attribute vec2 p; varying vec2 uv;
void main() { uv = p * 0.5 + 0.5; gl_Position = vec4(p, 0.0, 1.0); }`;
const FRAG = `precision mediump float;
varying vec2 uv; uniform sampler2D t; uniform vec2 px;
uniform float b, c, s, w, sh, vig, sep, fade, glow;
void main() {
  vec3 col = texture2D(t, uv).rgb;
  if (sh > 0.0) {
    vec3 n = texture2D(t, uv + vec2(px.x, 0.0)).rgb + texture2D(t, uv - vec2(px.x, 0.0)).rgb
           + texture2D(t, uv + vec2(0.0, px.y)).rgb + texture2D(t, uv - vec2(0.0, px.y)).rgb;
    col = col * (1.0 + 4.0 * sh) - n * sh;
  }
  if (glow > 0.0) {
    vec3 blur = (texture2D(t, uv + px * 3.0).rgb + texture2D(t, uv - px * 3.0).rgb
               + texture2D(t, uv + vec2(px.x, -px.y) * 3.0).rgb + texture2D(t, uv + vec2(-px.x, px.y) * 3.0).rgb) * 0.25;
    col = mix(col, max(col, blur), glow);
  }
  col *= b;
  col = (col - 0.5) * c + 0.5;
  float l = dot(col, vec3(0.299, 0.587, 0.114));
  col = mix(vec3(l), col, s);
  col.r += w * 0.12; col.g += w * 0.03; col.b -= w * 0.12;
  vec3 sp = vec3(dot(col, vec3(0.393, 0.769, 0.189)), dot(col, vec3(0.349, 0.686, 0.168)), dot(col, vec3(0.272, 0.534, 0.131)));
  col = mix(col, sp, sep);
  col = col * (1.0 - fade * 0.45) + fade * 0.28;
  float d = distance(uv, vec2(0.5));
  col *= 1.0 - vig * smoothstep(0.3, 0.85, d);
  gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;

/** Draws video frames with effects onto a canvas. */
export class FxRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl', { preserveDrawingBuffer: true, premultipliedAlpha: false });
    if (!gl) { this.ctx = canvas.getContext('2d'); return; } // very old phones: simpler effects
    this.gl = gl;
    const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
    const prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VERT)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(prog); gl.useProgram(prog);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'p');
    gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    this.u = Object.fromEntries(['px', 'b', 'c', 's', 'w', 'sh', 'vig', 'sep', 'fade', 'glow'].map((n) => [n, gl.getUniformLocation(prog, n)]));
  }

  /** Draws one frame of `source` (a <video> or image) with effects `fx`. */
  draw(source, fx) {
    const { canvas } = this;
    const p = shaderParams(fx);
    if (!this.gl) { // 2D fallback (no sharpness/vignette)
      this.ctx.filter = `brightness(${p.b}) contrast(${p.c}) saturate(${p.s}) sepia(${p.sep})`;
      this.ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
      return;
    }
    const gl = this.gl;
    gl.viewport(0, 0, canvas.width, canvas.height);
    try { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, source); } catch { return; }
    gl.uniform2f(this.u.px, 1 / canvas.width, 1 / canvas.height);
    for (const k of ['b', 'c', 's', 'w', 'sh', 'vig', 'sep', 'fade', 'glow']) gl.uniform1f(this.u[k], p[k]);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
}

/** Canvas size for a video: keep the shape, at most `max` pixels on the long side (fast to process). */
export function fitSize(w, h, max = 1280) {
  const k = Math.min(1, max / Math.max(w, h));
  return [Math.round((w * k) / 2) * 2, Math.round((h * k) / 2) * 2];
}

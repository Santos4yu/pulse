// Lyric scenes: full-screen, word by word, drawn by the graphics card.
//
//   drift   small serif words float in the dark; each new one lands in front,
//           throws light on the floor and pushes the older ones back
//   giant   the word being sung fills the whole screen in one flat colour
//   page    the lyrics as a page of print: the words being sung sit sharp in a
//           highlighted box, the lines around them smear out of focus
//   mix     cuts between the three as the song goes, like an edited video
//
// app.js feeds it: line() when a line starts, hit() when a word is sung,
// frame() once per screen refresh. Colours come from the cover or the video.
// Everything is textured rectangles (one texture per word), so a frame costs
// a fraction of a millisecond; no blur filters, no off-screen passes.
function PulseScenes(canvas, opts = {}) {
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false,
    powerPreference: 'high-performance', preserveDrawingBuffer: !!opts.keep });
  if (!gl) return { ok: false, set() {}, line() {}, hit() {}, clear() {}, title() {}, song() {}, frame() {} };

  const SERIF = '"PX Playfair", Georgia, serif', HEAVY = '"PX Montserrat", "Segoe UI", sans-serif', TALL = '"PX Anton", Impact, sans-serif';
  const calmQ = matchMedia('(prefers-reduced-motion: reduce)');
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const lerp = (a, b, k) => a + (b - a) * k;
  const outQuint = (x) => 1 - Math.pow(1 - clamp(x, 0, 1), 5);
  const hash = (s) => { let h = 2166136261; for (const c of String(s)) h = Math.imul(h ^ c.codePointAt(0), 16777619); h ^= h >>> 13; h = Math.imul(h, 0x5bd1e995); return ((h ^ (h >>> 15)) >>> 0) / 4294967296; };

  // ------------------------------------------------------------ programs
  const VS = `#version 300 es
  in vec2 p; uniform vec4 box; uniform vec2 grow; uniform float asp, rot; out vec2 uv; out vec2 at;
  void main() {                      // box: centre x, y, half width, half height (1 = screen height)
    vec2 q = p * box.zw * grow; float c = cos(rot), s = sin(rot);
    at = box.xy + vec2(q.x * c - q.y * s, q.x * s + q.y * c);
    uv = vec2(.5 + p.x * .5 * grow.x, .5 - p.y * .5 * grow.y);
    gl_Position = vec4(at.x * 2. / asp, at.y * 2., 0., 1.);
  }`;
  const HEAD = `#version 300 es
  precision highp float; out vec4 o; in vec2 uv; in vec2 at;
  float h21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
  `;
  const FS = {
    // the empty screen: colour that leaks in from the edges
    back: `${HEAD}
    uniform float asp, t, lvl, page, dim; uniform vec3 side[4], paper;
    float bump(float x, float c, float w) { float d = (x - c) / w; return exp(-d * d); }
    vec2 leak(float d, float s, float seed) {   // d: distance from the edge, s: 0..1 along it
      float a = bump(s, .5 + .42 * sin(t * .11 + seed * 2.4), .2 + .07 * sin(t * .07 + seed));
      float b = bump(s, .5 + .46 * sin(t * .083 + seed * 4.1 + 2.), .15);
      float reach = .022 + (.095 + .04 * lvl) * a + .05 * b;
      return vec2(exp(-d / reach) * (.1 + .95 * a + .6 * b), exp(-d * d / (reach * reach * 12.)) * (a + b * .7) * .1);
    }
    void main() {
      vec2 s = vec2(at.x / asp + .5, at.y + .5);
      vec3 c = vec3(0.); float all = 0.;
      vec4 d = vec4(1. - s.y, (1. - s.x) * asp, s.y, s.x * asp), al = vec4(s.x, s.y, s.x, s.y);
      for (int i = 0; i < 4; i++) { vec2 k = leak(d[i], al[i], float(i) * 1.7 + 1.); float v = (k.x + k.y) * (.7 + .5 * lvl); c += side[i] * v; all += v; }
      vec3 dark = vec3(.012, .012, .02) + c * .92;
      dark = 1. - exp(-dark * 1.35);
      vec3 tint = c / max(all, .001);
      vec3 light = mix(paper, tint * .8, clamp(all * .42, 0., .72)) * (1. - .16 * (1. - s.y) * (1. - s.y));
      vec3 col = mix(dark, light, page) * (1. - dim);
      float n = h21(gl_FragCoord.xy + fract(t) * 61.) + h21(gl_FragCoord.yx + fract(t * 1.3) * 37.) - 1.;
      o = vec4(col + n / 255. * 1.6, 1.);     // a touch of grain: no bands in the dark
    }`,
    // a word (or a plain box): optional smear along a direction, softness, faded ends
    word: `${HEAD}
    uniform sampler2D tex; uniform vec4 col; uniform vec2 smear; uniform float soft, ends, crisp, plain;
    float ink(vec2 p, float l) { return textureLod(tex, p, l).a; }
    void main() {
      float a = 0.;
      if (plain > .5) a = 1.;
      else {
        float e = ends > 0. ? smoothstep(.16, .5, abs(uv.x - .5)) * ends : 0.;
        float l = soft + e * 3.;
        vec2 sm = smear * (1. + e * 2.5);
        if (dot(sm, sm) < 1e-9 && l < .01) a = texture(tex, uv).a;
        else {
          float w = 0.; vec2 up = vec2(0., exp2(l) * .7 / float(textureSize(tex, 0).y));   // three rows of taps: soft, never blocky
          l = max(0., l - .6);
          for (int i = 0; i < 17; i++) {
            float f = (float(i) + .5) / 17. - .5, k = 1. - 1.5 * abs(f); vec2 q = uv + sm * f;
            a += (ink(q, l) + (soft > .3 ? .7 * (ink(q + up, l) + ink(q - up, l)) : 0.)) * k; w += k * (soft > .3 ? 2.4 : 1.);
          }
          a /= w;
        }
        if (crisp > .5) { float g = fwidth(a) * .75; a = smoothstep(.5 - g, .5 + g, a); }
        a *= 1. - e * .75;
      }
      o = vec4(col.rgb * a * col.a, a * col.a);
    }`,
    // light a word throws on the floor below it
    beam: `${HEAD}
    uniform sampler2D tex; uniform vec4 col, top, bot, ink; uniform float t, fall;   // top/bot: centre x, y, half width
    void main() {
      float k = (top.y - at.y) / (top.y - bot.y);
      if (k < 0. || k > 1.) discard;
      float u = (at.x - mix(top.x, bot.x, k)) / mix(top.z, bot.z, k) * .5 + .5;
      float x = mix(ink.x, ink.y, u), s = 0., l = 2.2 + 2.4 * k;
      for (int i = 0; i < 9; i++) s += textureLod(tex, vec2(x, mix(ink.z, ink.w, (float(i) + .5) / 9.)), l).a;
      s = pow(s / 9., 1.25) * 2.1;
      s *= .72 + .28 * sin(u * 31. + t * .7) * sin(u * 13. - t * .5);
      s *= smoothstep(fall, fall + .42, k) * (1. - .35 * k) * smoothstep(-.12, .16, u) * smoothstep(1.12, .84, u);
      o = vec4(col.rgb * s * col.a, 0.);
    }`,
    // dust: thin curved slivers catching the light
    fleck: `${HEAD}
    uniform vec4 col;
    void main() {
      vec2 q = uv * 2. - 1.; q.y += q.x * q.x * .5 - .2;
      float a = exp(-q.y * q.y * 14.) * smoothstep(1., .2, abs(q.x));
      o = vec4(col.rgb * a * col.a, 0.);
    }`,
  };
  let prog = {}, quad = null, texes = new Map(), lost = false;
  function build() {
    const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) console.error('[scenes]', gl.getShaderInfoLog(s)); return s; };
    prog = {};
    for (const [name, src] of Object.entries(FS)) {
      const p = gl.createProgram();
      gl.attachShader(p, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, src));
      gl.bindAttribLocation(p, 0, 'p'); gl.linkProgram(p);
      const u = {};
      const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) || 0;
      for (let i = 0; i < n; i++) { const a = gl.getActiveUniform(p, i).name; u[a.replace('[0]', '')] = gl.getUniformLocation(p, a); }
      prog[name] = { p, u };
    }
    quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    texes = new Map();
  }
  build();
  canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); lost = true; });
  canvas.addEventListener('webglcontextrestored', () => { lost = false; build(); });

  // ------------------------------------------------------------ word textures
  const pen = document.createElement('canvas'), g2 = pen.getContext('2d');
  let tick = 0;
  // the fonts load on first use; words drawn before that are drawn again
  Promise.all([`800 40px ${SERIF}`, `900 40px ${HEAVY}`, `400 40px ${TALL}`].map((f) => document.fonts.load(f)))
    .then(() => { for (const T of texes.values()) T.stale = true; }, () => {});
  // rows: [{ text, font(px) }] ; several rows are set to the same width, like a poster block
  function texture(kind, text) {
    const key = `${kind}|${text}`;
    const hit = texes.get(key);
    if (hit && !hit.stale) { hit.used = tick; return hit; }
    const px = kind === 'giant' ? 420 : kind === 'row' ? 84 : 150;
    const maxW = Math.min(4096, gl.getParameter(gl.MAX_TEXTURE_SIZE));
    const rows = kind === 'giant' ? text.split(' ') : [text];
    const fontFor = (t, size) => kind === 'drift' ? `800 ${size}px ${SERIF}`
      : kind === 'giant' ? ([...t].length > 4 ? `400 ${size}px ${TALL}` : `900 ${size}px ${HEAVY}`) : `900 ${size}px ${HEAVY}`;
    const track = kind === 'drift' ? '-0.02em' : kind === 'giant' ? '-0.03em' : '-0.015em';
    const measure = (t, size) => {
      g2.font = fontFor(t, size); g2.letterSpacing = track;
      const m = g2.measureText(t);
      return { l: m.actualBoundingBoxLeft, r: m.actualBoundingBoxRight, a: m.actualBoundingBoxAscent, d: m.actualBoundingBoxDescent };
    };
    let set = rows.map((t) => ({ t, size: px, m: measure(t, px) }));
    if (rows.length > 1) {
      const W = Math.max(...set.map((r) => r.m.l + r.m.r));
      set = set.map((r) => { const size = Math.min(px * 1.9, px * W / Math.max(1, r.m.l + r.m.r)); return { t: r.t, size, m: measure(r.t, size) }; });
    }
    const gap = px * 0.1;
    let w = Math.max(...set.map((r) => r.m.l + r.m.r)), h = 0;
    // print keeps one baseline and height for every word; the others are cut tight to their ink
    if (kind === 'row') { set[0].m.a = px * 0.74; set[0].m.d = px * 0.2; }
    set.forEach((r, i) => { h += r.m.a + r.m.d + (i ? gap : 0); });
    const pad = Math.ceil(px * (kind === 'row' ? 0.5 : 0.14));     // rows get blurred: leave room for it
    const k = Math.min(1, (maxW - 2) / (w + pad * 2));
    const cw = Math.max(4, Math.ceil((w + pad * 2) * k)), ch = Math.max(4, Math.ceil((h + pad * 2) * k));
    pen.width = cw; pen.height = ch;
    g2.setTransform(k, 0, 0, k, 0, 0);
    g2.fillStyle = '#fff'; g2.textBaseline = 'alphabetic';
    let y = pad;
    set.forEach((r) => {
      g2.font = fontFor(r.t, r.size); g2.letterSpacing = track;
      y += r.m.a;
      g2.fillText(r.t, pad + (w - r.m.l - r.m.r) / 2 + r.m.l, y);
      y += r.m.d + gap;
    });
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, pen);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    // sizes in em: full picture, and the ink inside it
    const T = { tex, W: (w + pad * 2) / px, H: (h + pad * 2) / px, iw: w / px, ih: h / px,
      ink: [pad / (w + pad * 2), 1 - pad / (w + pad * 2), pad / (h + pad * 2), 1 - pad / (h + pad * 2)], used: tick, big: cw * ch };
    texes.set(key, T);
    return T;
  }
  function sweep() {                            // forget words that haven't been on screen for a while
    if (texes.size < 90) return;
    for (const [k, T] of texes) if (tick - T.used > 1500) { gl.deleteTexture(T.tex); texes.delete(k); }
  }

  // ------------------------------------------------------------ drawing
  let asp = 16 / 9, vw = 0, vh = 0, quality = 1, slow = 0;
  function resize() {
    const r = Math.min(window.devicePixelRatio || 1, 2) * quality;
    const w = Math.max(2, Math.round((opts.width || canvas.clientWidth || innerWidth) * r)), h = Math.max(2, Math.round((opts.height || canvas.clientHeight || innerHeight) * r));
    if (w === vw && h === vh) return;
    vw = canvas.width = w; vh = canvas.height = h; asp = w / h;
    gl.viewport(0, 0, w, h);
  }
  let cur = null;
  function use(name) { if (cur === name) return prog[name].u; cur = name; gl.useProgram(prog[name].p); gl.uniform1f(prog[name].u.asp, asp); return prog[name].u; }
  const add = (on) => gl.blendFunc(gl.ONE, on ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA);
  // size: em in screen heights
  function word(T, x, y, size, col, a, o = {}) {
    if (a < 0.004) return;
    const u = use('word');
    const hw = T.W * size * (o.sx || 1) / 2, hh = T.H * size * (o.sy || 1) / 2;
    const sx = (o.mx || 0) / (hw * 2), sy = -(o.my || 0) / (hh * 2);      // smear given in screen heights
    gl.bindTexture(gl.TEXTURE_2D, T.tex);
    gl.uniform4f(u.box, x, y, hw, hh);
    gl.uniform2f(u.grow, 1 + Math.abs(sx) * 2 + (o.soft ? 0.05 : 0), 1 + Math.abs(sy) * 2 + (o.soft ? 0.2 : 0));
    gl.uniform1f(u.rot, o.rot || 0);
    gl.uniform4f(u.col, col[0], col[1], col[2], a);
    gl.uniform2f(u.smear, sx, sy);
    gl.uniform1f(u.soft, o.soft || 0); gl.uniform1f(u.ends, o.ends || 0);
    gl.uniform1f(u.crisp, o.crisp ? 1 : 0); gl.uniform1f(u.plain, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    T.used = tick;
  }
  function box(x, y, w, h, col, a) {
    const u = use('word');
    gl.uniform4f(u.box, x, y, w / 2, h / 2); gl.uniform2f(u.grow, 1, 1); gl.uniform1f(u.rot, 0);
    gl.uniform4f(u.col, col[0], col[1], col[2], a); gl.uniform1f(u.plain, 1);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  // ------------------------------------------------------------ what's on
  let mode = 'drift', now = 0, dt = 0.016, words = [], T0 = 0;
  const on = { drift: 1, giant: 0, page: 0 };          // how much of each scene shows
  let scene = 'drift';
  let song = { lines: [], plan: [] };
  let line = null;                                     // the line being sung
  let queue = [];                                      // title words waiting to appear
  let pair = [[1, 1, 1], [.88, .88, .9]], sides = null;
  let giant = null, page = null, prep = [];
  let quiet = 0, ui = 0, hold = 0, longRest = false;
  // a spring that settles in about `s` seconds without bouncing
  function spring(o, k, to, s) {
    const w = 4.6 / s, v = o['v' + k] || 0, x = o[k] - to;
    const e = Math.exp(-w * dt), c = v + w * x;
    o[k] = to + (x + c * dt) * e;
    o['v' + k] = (v - w * c * dt) * e;
  }

  // Short words are grouped so nothing flashes by faster than it can be read.
  function chunks(ws, plan, span, minDur, maxLen) {
    const out = []; let c = null;
    ws.forEach((w, i) => {
      const d = (plan[i][1] - plan[i][0]) * span;
      if (!c || c.dur >= minDur || [...(c.text + ' ' + w)].length > maxLen) out.push(c = { i, n: 1, text: w, dur: d });
      else { c.text += ` ${w}`; c.n++; c.dur += d; }
    });
    const z = out[out.length - 1], y = out[out.length - 2];
    if (y && z.dur < minDur * 0.6 && [...(y.text + z.text)].length < maxLen) { y.text += ` ${z.text}`; y.n += z.n; y.dur += z.dur; out.pop(); }
    return out;
  }
  const bare = (s) => s.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}!?'’]+$/gu, '') || s;

  // Which scene each line gets in Mix: worked out once per song, so jumping
  // around in it always shows the same edit. Never less than 5 s in one scene.
  function mixPlan(lines) {
    const out = []; let sc = 'drift', since = lines.length ? lines[0].t - 2 : 0, last = 'page';
    lines.forEach((l, i) => {
      const n = (l.text || '').split(/\s+/).filter(Boolean).length, next = lines[i + 1], gap = next ? next.t - l.t : 6;
      const r = hash(`${i}${l.text}`);
      if (n && l.t - since > (sc === 'drift' ? 8 : 5)) {
        let to = sc;
        if (sc !== 'drift') to = r < 0.72 ? 'drift' : sc === 'giant' ? 'page' : 'giant';
        else if (gap > 1.4 && n <= 5 && last !== 'giant') to = 'giant';
        else if (r < 0.55) to = last === 'giant' ? 'page' : 'giant';
        if (to !== sc) { if (to !== 'drift') last = to; sc = to; since = l.t; }
      }
      out.push(sc);
    });
    return out;
  }
  function pickScene() {
    const want = mode === 'mix' ? (line ? song.plan[line.idx] || 'drift' : 'drift') : line ? mode : 'drift';
    scene = want;
  }

  // ------------------------------------------------------------ drift
  const SLOT = [[0.0, -0.045, 0], [0.13, 0.075, 0.5], [0.17, 0.165, 1.05], [0.15, 0.235, 1.7], [0.2, 0.3, 2.5]];
  function push(text, size, side) {
    if (words.length && words[words.length - 1].at === now) { words.pop(); words.forEach((w) => w.k--); }   // several at once (a jump in the song): keep the last
    words.forEach((w) => w.k++);
    const T = texture('drift', text);
    const s = Math.min(size, asp * 0.62 / T.iw);
    const h = hash(text + words.length + Math.floor(now * 7));
    words.push({ T, k: 0, at: now, size: s, side: side || (words.length && words[words.length - 1].side > 0 ? -1 : 1), h,
      x: (h - 0.5) * 0.1, y: -0.075, z: calmQ.matches ? 0 : -0.3, vx: 0, vy: 0, vz: 0, trail: [], gone: 0 });
    if (words.length > 7) words.shift();
  }
  function drawDrift(a, s) {
    const calm = calmQ.matches;
    const VX = 0, VY = 0.13;                    // where things recede to
    for (const w of words) {
      const sl = SLOT[Math.min(w.k, SLOT.length - 1)], age = now - w.at;
      const wide = Math.min(1.5, 0.75 + w.T.iw * w.size * 1.2);
      spring(w, 'x', w.k ? w.side * sl[0] * wide + (w.h - 0.5) * 0.08 : (w.h - 0.5) * 0.1, 0.62);
      spring(w, 'y', sl[1] + (w.h - 0.5) * 0.02, 0.62);
      spring(w, 'z', sl[2] + Math.min(1.2, age * 0.05), w.k ? 0.7 : 0.42);
      const out = w.k >= SLOT.length || s.playing !== false && (age > 5.5 || (quiet > 0.6 && now > hold)) || w.gone;
      if (out && !w.gone) w.gone = now;
      const p = 1 / (1 + w.z - s.kick * 0.035 * (w.k ? 0.4 : 1));
      const bob = calm ? 0 : Math.sin(now * 0.6 + w.h * 9) * 0.004;
      w.px = VX + (w.x + Math.sin(now * 0.43 + w.h * 20) * (calm ? 0 : 0.005) - VX) * p;
      w.py = VY + (w.y + bob - VY) * p;
      w.ps = w.size * p;
      w.a = Math.min(1, age / 0.07) * [1, 0.74, 0.5, 0.32, 0.18][Math.min(w.k, 4)] * (w.gone ? Math.max(0, 1 - (now - w.gone) / 0.9) : 1);
      w.trail.unshift([now, w.px, w.py, w.ps]);
      if (w.trail.length > 40) w.trail.pop();
    }
    words = words.filter((w) => !w.gone || now - w.gone < 0.95);
    // light on the floor
    add(true);
    const u = use('beam');
    gl.uniform1f(u.t, now);
    for (const w of words) {
      const age = now - w.at, hw = w.T.iw * w.ps / 2;
      const str = Math.min(1, age / 0.06) * Math.exp(-age * (w.k ? 2.1 : 1.15)) * (1 + 0.35 * s.lvl) * (w.a > 0 ? 1 : 0) * a;
      if (str < 0.012) continue;
      const y0 = w.py - w.T.ih * w.ps * 0.42, y1 = -0.52, lean = (w.px + w.side * 0.05) * 1.5;
      const bw = hw * 2.3 + 0.13;
      const l = Math.min(w.px - hw, w.px + lean - bw), r = Math.max(w.px + hw, w.px + lean + bw);
      const c = mixc(pair[0], pair[1], 0.25);
      gl.bindTexture(gl.TEXTURE_2D, w.T.tex);
      gl.uniform4f(u.box, (l + r) / 2, (y0 + y1) / 2, (r - l) / 2, (y0 - y1) / 2);
      gl.uniform2f(u.grow, 1, 1); gl.uniform1f(u.rot, 0);
      gl.uniform4f(u.top, w.px, y0, hw, 0); gl.uniform4f(u.bot, w.px + lean, y1, bw, 0);
      gl.uniform4f(u.ink, ...w.T.ink);
      gl.uniform1f(u.fall, Math.min(0.5, 0.02 + age * 0.3));
      gl.uniform4f(u.col, c[0], c[1], c[2], str * 0.82);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
    add(false);
    // the words, far to near
    const pale = mixc(pair[0], [1, 1, 1], 0.82);
    for (const w of [...words].sort((p, q) => q.z - p.z)) {
      const age = now - w.at, c = mixc(mixc(pair[1], [1, 1, 1], 0.35), pale, w.k ? 0 : 1);
      if (!calm) {                              // echoes where it was a moment ago
        let from = w.trail[0];
        for (let i = 1; i <= 4; i++) {
          const to = w.trail.find((q) => now - q[0] >= i * 0.034);
          if (!to) break;
          const dx = to[1] - from[1], dy = to[2] - from[2], d = Math.hypot(dx, dy);
          if (d > 0.0012) word(w.T, (to[1] + from[1]) / 2, (to[2] + from[2]) / 2, (to[3] + from[3]) / 2, c, a * w.a * 0.46 * Math.pow(0.62, i - 1) * Math.min(1, d * 130), { mx: dx * 1.3, my: dy * 1.3 });
          from = to;
        }
      }
      add(true);
      word(w.T, w.px, w.py, w.ps * 1.04, pair[0], a * w.a * (w.k ? 0.08 : 0.24 + 0.26 * s.lvl), { soft: 4.4 });   // glow
      add(false);
      const land = calm ? 0 : Math.max(0, 1 - age / 0.16);
      word(w.T, w.px, w.py, w.ps, c, a * w.a, { my: land * land * 0.07, mx: w.k ? Math.abs(w.vx) * 0.012 : 0 });
    }
  }
  // the same colour, stronger (greys stay grey)
  function rich(c, k) {
    const m = (c[0] + c[1] + c[2]) / 3, v = c.map((x) => Math.max(0, m + (x - m) * k)), top = Math.max(...v);
    return top > 1 ? v.map((x) => x / top) : v;
  }
  const mixc = (a, b, k) => [lerp(a[0], b[0], k), lerp(a[1], b[1], k), lerp(a[2], b[2], k)];

  // dust in the air
  const dust = Array.from({ length: 26 }, (_, i) => ({ x: hash('x' + i) - 0.5, y: hash('y' + i) - 0.5, z: 0.35 + hash('z' + i), r: hash('r' + i) * 6.28, s: hash('s' + i) }));
  function drawDust(a, s) {
    add(true);
    const u = use('fleck');
    for (const d of dust) {
      const m = calmQ.matches ? 0 : 1;
      d.y += dt * (0.008 + 0.02 * d.s + s.lvl * 0.05 * d.s) * d.z * m; d.x += dt * 0.012 * Math.sin(now * 0.3 + d.s * 9) * m; d.r += dt * (0.2 + d.s) * m;
      if (d.y > 0.55) { d.y = -0.55; d.x = hash(now + d.s) - 0.5; }
      const tw = 0.25 + 0.75 * Math.pow(0.5 + 0.5 * Math.sin(now * (0.7 + d.s) + d.s * 40), 3);
      const near = Math.max(0, 1 - Math.hypot(d.x * asp, d.y + 0.1) * 1.05);
      const c = d.s > 0.5 ? pair[1] : [1, 1, 1];
      gl.uniform4f(u.box, d.x * asp, d.y, 0.0085 * d.z, 0.0024 * d.z);
      gl.uniform2f(u.grow, 1, 1); gl.uniform1f(u.rot, d.r);
      gl.uniform4f(u.col, c[0], c[1], c[2], a * tw * (0.12 + 0.75 * near) * (0.7 + 0.6 * s.lvl));
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
    add(false);
  }

  // ------------------------------------------------------------ giant
  function drawGiant(a, s) {
    if (!giant) return;
    const T = giant.T, age = now - giant.at, calm = calmQ.matches;
    const W = asp * 0.9, H = 0.88;
    const size = Math.min(W / T.iw, H / T.ih);
    // short of one side? stretch a little toward it, never enough to look bent
    const sx = clamp(W / (T.iw * size), 1, 1.12), sy = clamp(H / (T.ih * size), 1, 1.55);
    const settle = calm ? 1 : 1 + 0.07 * (1 - outQuint(age / 0.32)) + Math.min(0.03, age * 0.008) + s.kick * 0.012;
    const gone = quiet > 0 ? Math.max(0, 1 - quiet / 0.35) : 1;
    const land = calm ? 0 : Math.max(0, 1 - age / 0.09);
    word(T, 0, 0, size * settle, pair[0], a * gone, land > 0 ? { sx, sy, my: land * 0.16 } : { sx, sy, crisp: true });
  }

  // ------------------------------------------------------------ page
  // The song as one running text, broken into full rows wherever they fill up
  // (from line `i` on, or backwards from it), like print rather than a list.
  const ROW = 31;
  function rowsFrom(i, dir, count) {
    const out = []; let r = '';
    for (; i >= 0 && i < song.lines.length && out.length < count; i += dir) {
      const ws = (song.lines[i].text || '').split(/\s+/).filter((w) => w && w !== '♪');
      if (dir < 0) ws.reverse();
      for (const w of ws) {
        if (r && r.length + w.length > ROW) { out.push(r); r = w; if (out.length >= count) break; } else r = !r ? w : dir > 0 ? `${r} ${w}` : `${w} ${r}`;
      }
    }
    if (r && out.length < count) out.push(r);
    return out;
  }
  function startPage() {
    page = { idx: line.idx, prev: rowsFrom(line.idx - 1, -1, 3), next: rowsFrom(line.idx + 1, 1, 3), act: -1, slide: page ? 1 : 0, vslide: 0, bw: 0.1, vbw: 0,
      items: line.print.map((c) => ({ c, x: 0, vx: 0, s: 0.62, vs: 0, a: 0, va: 0, fresh: true })) };
    prep.push(...page.next.slice(0, 2).map((t) => ['row', t]));
  }
  const EM = 0.056, BIG = 1.66, SMALL = 0.8, LEAD = 0.098;
  const PAD = 0.042;
  function drawPage(a, s) {
    if (!page) return;
    spring(page, 'slide', 0, 0.42);
    const inkc = mixc([0.03, 0.03, 0.05], pair[0], 0.05);
    const half = asp * 0.41;
    const fit = Math.min(1, asp / 1.5);
    const em = EM * fit, lead = LEAD * fit;
    const act = Math.max(0, page.act);
    // rows above and below, softer the further they are from the voice
    const row = (t, d) => {
      const T = texture('row', t), y = -(d + page.slide * 1) * lead - Math.sign(d) * 0.03 * fit;
      const far = Math.abs(d + page.slide) - 0.75;
      const size = Math.min(em, half * 2 / T.iw);
      word(T, (hash(t) - 0.5) * 0.05, y, size, inkc, a * clamp(0.84 - far * 0.17, 0, 1) * (1 - page.slide * 0.45), { soft: 0.45 + Math.max(0, far) * 0.95 + page.slide, mx: 0.003 + Math.max(0, far) * 0.014, my: Math.abs(page.vslide) * 0.004, ends: clamp(0.4 + far * 0.22, 0, 1) });
    };
    page.prev.forEach((t, i) => row(t, -(i + 1)));
    page.next.forEach((t, i) => row(t, i + 1));
    // the line being sung: said · SAYING · to come
    const it = page.items;
    const sz = it.map((o, i) => { const T = texture('row', o.c.text); return { T, s: i === act && page.act >= 0 ? Math.min(BIG, half * 1.5 / (T.iw * em)) : SMALL }; });
    const gap = 0.028 * fit, pos = [];
    const wd = (i) => sz[i].T.iw * em * sz[i].s;
    pos[act] = 0;
    for (let i = act + 1; i < it.length; i++) pos[i] = pos[i - 1] + wd(i - 1) / 2 + gap * (i === act + 1 ? 1.5 : 1) + wd(i) / 2;
    for (let i = act - 1; i >= 0; i--) pos[i] = pos[i + 1] - wd(i + 1) / 2 - gap * (i === act - 1 ? 1.5 : 1) - wd(i) / 2;
    if (/[\u0590-\u08ff]/.test(it.map((o) => o.c.text).join(''))) pos.forEach((v, i) => { pos[i] = -v; });   // right-to-left writing
    const y = -page.slide * lead;
    if (page.act >= 0) {
      page.want = wd(act) + PAD * fit;
    }
    it.forEach((o, i) => {
      const off = Math.abs(pos[i]);
      const fade = i === act ? 1 : clamp(1 - (off - half * 0.55) / (half * 0.5), 0, 1) * 0.86;
      if (o.fresh) { o.fresh = false; o.x = pos[i]; o.s = sz[i].s; o.a = 0; }
      spring(o, 'x', pos[i], 0.24); spring(o, 's', sz[i].s, 0.18); spring(o, 'a', fade, 0.18);
    });
    if (page.act >= 0) {                        // the highlight reaches for the new word, then settles around it
      const o = it[act], w2 = (sz[act].T.iw * em * o.s + PAD * fit) / 2;
      spring(page, 'bw', page.want, 0.2);
      const l = Math.min(-page.bw / 2, o.x - w2), r = Math.max(page.bw / 2, o.x + w2);
      box((l + r) / 2, y, r - l, em * BIG * 1.18, boxCol(), a * Math.min(1, (now - page.first) / 0.08));
    }
    it.forEach((o, i) => {
      const run = calmQ.matches ? 0 : Math.min(0.09, Math.abs(o.vx) * 0.016);
      word(sz[i].T, o.x, y, em * o.s, i === act && page.act >= 0 ? (grey() ? [1, 1, 1] : [0.03, 0.03, 0.05]) : inkc, a * o.a, { mx: run, soft: i === act ? 0 : (1 - o.a) * 2 });
    });
  }
  // black-and-white covers have no colour to highlight with: a black box and white word instead
  const grey = () => Math.max(...pair[0]) - Math.min(...pair[0]) < 0.12;
  const boxCol = () => (grey() ? [0.05, 0.05, 0.07] : mixc(pair[0], [1, 1, 1], 0.2));

  // ------------------------------------------------------------ outside
  const api = {
    ok: true,
    set(v) { mode = v; page = null; giant = null; pickScene(); },        // the next line() draws it
    song(lines) { song = { lines: lines || [], plan: mixPlan(lines || []) }; page = null; giant = null; line = null; pickScene(); },
    // a line starts: its words, when each is due (fractions of the line), how long the line takes
    line(idx, ws, plan, span) {
      quiet = 0; queue = []; hold = 0;
      const jump = !line || Math.abs(idx - line.idx) > 1;
      line = { idx, words: ws, plan, span, big: chunks(ws, plan, span, 0.32, 9), print: chunks(ws, plan, span, 0.36, 13) };
      pickScene();
      if (jump) page = null;
      if (scene === 'page') startPage(); else page = null;
      if (scene === 'giant') prep.push(...line.big.map((c) => ['giant', bare(c.text)]));
      else if (scene === 'drift') prep.push(...ws.map((w) => ['drift', bare(w)]));
    },
    hit(i) {
      if (!line || i >= line.words.length) return;
      quiet = 0;
      if (scene === 'drift') {
        const d = (line.plan[i][1] - line.plan[i][0]) * line.span, last = i === line.words.length - 1;
        push(bare(line.words[i]), 0.078 * clamp(0.82 + d * 0.55 + (last ? 0.18 : 0), 0.8, 1.6));
      } else if (scene === 'giant') {
        const c = line.big.find((x) => x.i === i);
        if (c) giant = { T: texture('giant', bare(c.text)), at: now };
      } else if (page) {
        const n = line.print.findIndex((x) => x.i === i);
        if (n >= 0) { if (page.act < 0) page.first = now; page.act = n; }
      }
    },
    // nobody is singing: the words leave, the light stays. A printed page stays up
    // through a breath, and gives way to the dark when the next line is `left` > 4 s off.
    rest(v, left = 0) {
      if (v && !quiet) { quiet = 0.0001; longRest = left > 4; } else if (!v) quiet = 0;
      if (v && longRest && quiet > 0.8 && scene === 'page') { scene = 'drift'; page = null; }
    },
    clear() { if (!line) return; line = null; giant = null; page = null; words.forEach((w) => { w.gone = w.gone || now; }); pickScene(); },
    // the song introduces itself
    title(title, artist) {
      queue = []; words.forEach((w) => { w.gone = w.gone || now; });
      let t = now + 0.35;
      const say = (txt, size) => { for (const w of String(txt || '').split(/\s+/).filter(Boolean).slice(0, 7)) { queue.push({ at: t, w, size }); t += 0.24; } };
      say(String(title || '').replace(/\s*[([].*$/, '') || title, 0.105); t += 0.5; say(String(artist || '').split(/,|&| feat/i)[0], 0.07);
      hold = t + 1.6;
    },
    // s: { lvl, kick, playing, pair: [rgb, rgb] 0..255, sides: 4 x rgb or null, ui: controls showing? }
    frame(ms, s) {
      if (lost) return;
      const t = ms / 1000; if (!T0) T0 = t;
      dt = clamp(t - T0 - now, 0.0005, 0.05); now = t - T0; tick++;
      if (!opts.width) {                         // struggling computer: draw a little coarser
        slow = lerp(slow, dt, 0.02);
        if (slow > 0.026 && quality > 0.6 && now > 4) { quality -= 0.2; slow = 0.016; }
      }
      resize(); cur = null;
      const kc = 1 - Math.exp(-dt / 0.35);
      const n = (c) => c.map((v) => v / 255);
      pair = [mixc(pair[0], rich(n(s.pair[0]), 1.3), kc), mixc(pair[1], rich(n(s.pair[1]), 1.15), kc)];
      const p0 = rich(pair[0], 1.25), p1 = rich(pair[1], 1.3);
      const want = s.sides ? s.sides.map((c) => rich(n(c), 1.2)) : [p1, mixc(p1, p0, 0.35), p0, p0];
      sides = sides ? sides.map((c, i) => mixc(c, want[i], kc)) : want;
      if (quiet) quiet += dt;
      while (queue.length && queue[0].at <= now) { const q = queue.shift(); quiet = 0; push(q.w, q.size); }
      const ks = 1 - Math.exp(-dt / 0.055);
      for (const k of ['drift', 'giant', 'page']) on[k] = Math.abs(on[k] - (k === scene ? 1 : 0)) < 0.004 ? (k === scene ? 1 : 0) : lerp(on[k], k === scene ? 1 : 0, ks);
      ui = lerp(ui, s.ui ? 1 : 0, 1 - Math.exp(-dt / 0.14));
      if (prep.length) { const p = prep.shift(); texture(p[0], p[1]); }     // get the coming words ready, one a frame

      const u = use('back');
      gl.uniform4f(u.box, 0, 0, asp / 2, 0.5); gl.uniform2f(u.grow, 1, 1); gl.uniform1f(u.rot, 0);
      gl.uniform1f(u.t, now + 40); gl.uniform1f(u.lvl, s.lvl); gl.uniform1f(u.page, on.page);
      gl.uniform1f(u.dim, ui * lerp(0.25, 0.6, on.page));
      gl.uniform3fv(u.side, sides.flat());
      const paper = mixc([0.83, 0.85, 0.93], pair[1], 0.24);
      gl.uniform3f(u.paper, ...paper);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      const show = 1 - ui * 0.35, back = 1 - ui * 0.72;    // big or dark words make room for the controls
      if (on.drift > 0.01) drawDrift(on.drift * show, s);
      if (on.giant > 0.01) drawGiant(on.giant * back, s);
      if (on.page > 0.01) drawPage(on.page * back, s);
      if (1 - on.page > 0.01) drawDust((1 - on.page) * show, s);
      if (tick % 300 === 0) sweep();
    },
    get scene() { return scene; },
    get stats() { return { quality, w: vw, h: vh, textures: texes.size, slow }; },
  };
  return api;
}

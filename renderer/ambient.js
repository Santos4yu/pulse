// Living background, made from the cover of the song that is playing.
//
//   liquid  the cover's colours flow slowly like ink in water (a small GPU shader)
//   swirl   blurred round pieces of the cover turn slowly (a small 2D canvas)
//   still   the liquid picture, holding still
//
// Both are drawn small and stretched over the window by the graphics card, so
// they cost next to nothing. Songs cross-fade into each other.
const ambient = (() => {
  const host = document.getElementById('bg');
  const PAD = 100;                       // #bg reaches 100px past every window edge
  let mode = localStorage.getItem('pulse.bgmotion') || 'liquid';
  let want = null, lvl = 0;
  const t0 = performance.now();
  const ease = (x) => x * x * (3 - 2 * x);
  const loadImg = (src) => new Promise((ok, bad) => { const i = new Image(); i.decoding = 'async'; i.onload = () => ok(i); i.onerror = bad; i.src = src; });

  // ------------------------------------------------------------- swirl (2D)
  const swirl = (() => {
    const cv = document.createElement('canvas');
    cv.className = 'ambient'; cv.id = 'ambient';
    host.appendChild(cv);
    const g = cv.getContext('2d', { alpha: false });
    let W = 0, H = 0, M = 1, VW = 1, VH = 1, layers = [], last = 0;
    function size() {
      const w = innerWidth + 2 * PAD, h = innerHeight + 2 * PAD;
      W = 176; H = Math.max(64, Math.round(W * h / w));
      const k = W / w;
      M = k * Math.max(innerWidth, innerHeight) / 100;   // 1vmax
      VW = k * innerWidth / 100; VH = k * innerHeight / 100;
      cv.width = W; cv.height = H;
    }
    // everything costly happens here, once per song
    function prep(img) {
      const iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height, s = Math.min(iw, ih);
      const sq = document.createElement('canvas'); sq.width = sq.height = 64;
      sq.getContext('2d').drawImage(img, (iw - s) / 2, (ih - s) / 2, s, s, 0, 0, 64, 64);
      const base = document.createElement('canvas'); base.width = base.height = 64;
      const bx = base.getContext('2d');
      bx.filter = 'blur(3px) saturate(160%) brightness(.5)';
      bx.drawImage(sq, -6, -6, 76, 76);
      const disc = document.createElement('canvas'); disc.width = disc.height = 64;
      const dx = disc.getContext('2d');
      dx.beginPath(); dx.arc(32, 32, 32, 0, Math.PI * 2); dx.clip(); dx.drawImage(sq, 0, 0);
      const round = document.createElement('canvas'); round.width = round.height = 96;
      const rx = round.getContext('2d');
      rx.filter = 'blur(4.5px) saturate(210%) brightness(.9)';
      rx.drawImage(disc, 16, 16);
      return { base, round };
    }
    function add(img) {
      try { layers.forEach((l) => (l.dying = true)); layers.push({ ...prep(img), a: 0, dying: false }); } catch {}
    }
    function clear() { layers.forEach((l) => (l.dying = true)); }
    function disc(L, cx, cy, r, turn, a) {
      const k = (2 * r) / 64;
      g.setTransform(1, 0, 0, 1, cx, cy);
      g.rotate(turn * Math.PI * 2);
      g.globalAlpha = a;
      g.drawImage(L.round, -48 * k, -48 * k, 96 * k, 96 * k);
    }
    function paint(L, a, t, beat) {
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.globalAlpha = a;
      const s = Math.max(W, H) * 1.08;
      g.drawImage(L.base, (W - s) / 2, (H - s) / 2, s, s);
      const r1 = 47.5 * M * beat;
      disc(L, 17.5 * M, 7.5 * M, r1, t / 46, a * 0.85);
      disc(L, W - 12.5 * M, H - 2.5 * M, r1, -t / 62, a * 0.85);
      const d = 0.5 - 0.5 * Math.cos((t / 23) * Math.PI);
      disc(L, 18 * VW + 30 * M - d * 18 * VW, 5 * VH + 30 * M + d * 14 * VH, 30 * M * beat, t / 34, a * 0.6);
    }
    function frame(now) {
      if (!layers.length) return;
      const dt = now - last;
      if (dt < 12) return;
      last = now;
      const step = Math.min(0.1, dt / 1000) / 1.6;
      let fading = false;
      for (const L of layers) if (!L.dying && L.a < 1) { L.a = Math.min(1, L.a + step); fading = true; }
      if (!fading) layers = layers.filter((L) => !L.dying);
      const t = (now - t0) / 1000;
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.globalAlpha = 1; g.fillStyle = '#06070a'; g.fillRect(0, 0, W, H);
      const beat = 1 + 0.015 * lvl;
      for (const L of layers) paint(L, L.dying ? 1 : ease(L.a), t, beat);
    }
    size();
    return { cv, size, add, clear, frame };
  })();

  // ----------------------------------------------------------- liquid (GPU)
  const liquid = (() => {
    const cv = document.createElement('canvas');
    cv.className = 'ambient'; cv.id = 'ambient-gl';
    host.appendChild(cv);
    const gl = cv.getContext('webgl', { alpha: false, antialias: false, depth: false, stencil: false, premultipliedAlpha: false });
    if (!gl) return null;
    const VS = 'attribute vec2 p; varying vec2 v; void main() { v = p * .5 + .5; gl_Position = vec4(p, 0., 1.); }';
    const FS = `precision highp float;
      varying vec2 v;
      uniform sampler2D uA, uB;
      uniform float uMix, uT, uLvl, uAsp;
      float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
      float noise(vec2 p) {
        vec2 i = floor(p), f = fract(p);
        vec2 u = f * f * f * (f * (f * 6. - 15.) + 10.);
        return mix(mix(hash(i), hash(i + vec2(1., 0.)), u.x), mix(hash(i + vec2(0., 1.)), hash(i + vec2(1., 1.)), u.x), u.y);
      }
      float fbm(vec2 p) { float s = 0., a = .5; for (int i = 0; i < 3; i++) { s += a * noise(p); p = p * 2.03 + 17.1; a *= .5; } return s; }
      // the cover is tiny (32px): a smooth curve between its pixels hides the grid
      vec3 tex(sampler2D s, vec2 uv) {
        vec2 q = uv * 32. + .5; vec2 i = floor(q), f = q - i;
        f = f * f * f * (f * (f * 6. - 15.) + 10.);
        return texture2D(s, (i + f - .5) / 32.).rgb;
      }
      void main() {
        vec2 p = (v - .5) * vec2(uAsp, 1.);
        float t = uT * .035;
        // two layers of soft noise push the picture around: slow, liquid motion
        vec2 q = vec2(fbm(p * 1.1 + vec2(0., t)), fbm(p * 1.1 + vec2(4.7, -t * .9)));
        vec2 r = vec2(fbm(p * 1.4 + q * 2.2 + vec2(1.7, 9.2) + t * .7), fbm(p * 1.4 + q * 2.2 + vec2(8.3, 2.8) - t * .6));
        float a = t * .5; mat2 R = mat2(cos(a), -sin(a), sin(a), cos(a));
        vec2 uv = R * (p * .62) + .5 + (r - .5) * (.9 + .15 * uLvl);
        vec3 col = mix(tex(uA, uv), tex(uB, uv), uMix);
        float l = dot(col, vec3(.299, .587, .114));
        col = mix(vec3(l), col, 1.9);                     // richer colour
        col = pow(max(col, 0.), vec3(.88));               // lift the middle tones a little
        col *= .76 + .08 * uLvl;                          // a touch brighter on the beat
        float L = dot(col, vec3(.299, .587, .114));
        col *= 1. / (1. + max(0., L - .3) * 1.8);        // bright covers are calmed down so text stays readable
        col *= mix(1., .55, smoothstep(.4, 1.15, length(p * vec2(.8, 1.))));   // darker towards the edges
        gl_FragColor = vec4(clamp(col, 0., 1.), 1.);
      }`;
    function shader(type, src) {
      const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    }
    let prog, U = {};
    try {
      prog = gl.createProgram();
      gl.attachShader(prog, shader(gl.VERTEX_SHADER, VS));
      gl.attachShader(prog, shader(gl.FRAGMENT_SHADER, FS));
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    } catch (e) { console.warn('[ambient] liquid unavailable', e.message); cv.remove(); return null; }
    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'p');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    ['uA', 'uB', 'uMix', 'uT', 'uLvl', 'uAsp'].forEach((n) => (U[n] = gl.getUniformLocation(prog, n)));
    gl.uniform1i(U.uA, 0); gl.uniform1i(U.uB, 1);
    const tex = [0, 1].map(() => {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([6, 7, 10, 255]));
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.MIRRORED_REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.MIRRORED_REPEAT);
      return t;
    });
    let cur = 1, mix = 1, has = false, last = 0, dirty = true, lost = false;
    const small = document.createElement('canvas'); small.width = small.height = 32;
    const sx = small.getContext('2d', { willReadFrequently: true });
    function size() {
      const w = innerWidth + 2 * PAD, h = innerHeight + 2 * PAD;
      const W = Math.min(720, Math.max(200, Math.round(w / 3)));
      cv.width = W; cv.height = Math.round(W * h / w);
      gl.viewport(0, 0, cv.width, cv.height);
      dirty = true;
    }
    function add(img) {
      const iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height, s = Math.min(iw, ih);
      sx.filter = 'blur(1.5px)';
      sx.clearRect(0, 0, 32, 32);
      sx.drawImage(img, (iw - s) / 2, (ih - s) / 2, s, s, -2, -2, 36, 36);
      // the new cover goes into the other slot and fades in over the old one
      const next = 1 - cur;
      gl.activeTexture(gl.TEXTURE0 + next);
      gl.bindTexture(gl.TEXTURE_2D, tex[next]);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, small);   // throws if the picture isn't readable
      if (!has) {                                   // first song: show it in both slots, no fade from black
        gl.activeTexture(gl.TEXTURE0 + cur); gl.bindTexture(gl.TEXTURE_2D, tex[cur]);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, small);
      }
      cur = next; mix = has ? 0 : 1; has = true; dirty = true;
    }
    function frame(now, still) {
      if (!has || lost) return;
      const dt = now - last;
      if (still ? !dirty && mix >= 1 : dt < 12) return;
      last = now;
      if (mix < 1) mix = Math.min(1, mix + Math.min(0.1, dt / 1000) / 1.6);
      dirty = false;
      // slot "cur" is the newest; uA is the one fading out
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex[1 - cur]);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, tex[cur]);
      gl.uniform1f(U.uMix, ease(mix));
      gl.uniform1f(U.uT, still ? 40 : (now - t0) / 1000);
      gl.uniform1f(U.uLvl, still ? 0 : lvl);
      gl.uniform1f(U.uAsp, cv.width / cv.height);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    // if the graphics driver resets, carry on with the swirl
    cv.addEventListener('webglcontextlost', (e) => { e.preventDefault(); lost = true; const u = want; want = null; setArt(u); });
    size();
    return { cv, size, add, frame, get lost() { return lost; } };
  })();

  // ---------------------------------------------------------------- control
  const saved = () => localStorage.getItem('pulse.bgmotion') || 'liquid';
  function useMode(m) {
    if (m !== 'swirl' && (!liquid || liquid.lost)) m = 'swirl';     // no GPU drawing available: swirl instead
    mode = m;
    swirl.cv.classList.toggle('on', mode === 'swirl');
    if (liquid) liquid.cv.classList.toggle('on', mode !== 'swirl');
  }
  function setMode(m) {
    localStorage.setItem('pulse.bgmotion', m);
    useMode(m);
    const u = want; want = null; setArt(u);         // reload the cover into the newly used renderer
  }
  async function setArt(url) {
    if (url === want) return;
    want = url;
    if (!url) { swirl.clear(); return; }
    useMode(saved());                               // a song that needed the swirl doesn't change the choice
    try {
      if (mode !== 'swirl' && liquid) {
        // the GPU needs a picture it is allowed to read: the app fetches it
        const data = await window.pulse.artData(url);
        if (want !== url) return;
        const img = await loadImg(data || url);
        if (want !== url) return;
        try { liquid.add(img); } catch { useMode('swirl'); swirl.add(img); }
      } else {
        const img = await loadImg(url);
        if (want === url) swirl.add(img);
      }
    } catch {}
  }
  addEventListener('resize', () => { swirl.size(); if (liquid) liquid.size(); });

  // called every frame by the app
  function frame(now, level) {
    lvl = level || 0;
    const b = document.body.classList;
    if (!host.classList.contains('on') || b.contains('video') || b.contains('page-open')) return;
    if (mode === 'swirl') swirl.frame(now);
    else liquid.frame(now, mode === 'still');
  }

  useMode(mode);
  return { setArt, frame, setMode, get mode() { return mode; } };
})();

// Light trails: comets of light that run around the border of a window or a
// screen, in the colours of what is playing. Two slow "cruisers" circle all the
// time (faster and longer when the music is loud) and every strong beat fires a
// pair of quick flashes from the bottom middle that race up both sides.
// Used by the Pulse window and by the screen-edge glow windows.
(function () {
  function PulseTrails(canvas, opts = {}) {
    const ctx = canvas.getContext('2d');
    const inset = opts.inset ?? 1.5, radius = opts.radius ?? 10, scale = opts.scale ?? 1;
    let w = 0, h = 0, dpr = 1, pts = [], N = 0;
    let lvl = 0, lastKick = 0, lastBurst = 0, fade = 0, playing = false;
    let sides = [[255, 138, 61], [255, 138, 61], [255, 138, 61], [255, 138, 61]];
    let only = null;   // 'top' | 'bottom' -> trails along that side only
    const cruisers = [{ u: 0.0, len: 0.14 }, { u: 0.5, len: 0.14 }];
    const bursts = [];
    let t0 = performance.now(), boost = 0;

    function build() {
      dpr = window.devicePixelRatio || 1;
      w = canvas.clientWidth; h = canvas.clientHeight;
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
      // points every ~3px around a rounded rectangle, clockwise from the bottom middle
      const x0 = inset, y0 = inset, x1 = w - inset, y1 = h - inset, r = Math.min(radius, (x1 - x0) / 2, (y1 - y0) / 2);
      const segs = [];
      const line = (ax, ay, bx, by, side) => segs.push({ kind: 'l', ax, ay, bx, by, side, len: Math.hypot(bx - ax, by - ay) });
      const arc = (cx, cy, a0, side, side2) => segs.push({ kind: 'a', cx, cy, a0, side, side2, len: (Math.PI / 2) * r });
      if (only === 'bottom') line(x0, y1, x1, y1, 2);
      else if (only === 'top') line(x0, y0, x1, y0, 0);
      else {
        line(w / 2, y1, x0 + r, y1, 2); arc(x0 + r, y1 - r, Math.PI / 2, 2, 3);
        line(x0, y1 - r, x0, y0 + r, 3); arc(x0 + r, y0 + r, Math.PI, 3, 0);
        line(x0 + r, y0, x1 - r, y0, 0); arc(x1 - r, y0 + r, -Math.PI / 2, 0, 1);
        line(x1, y0 + r, x1, y1 - r, 1); arc(x1 - r, y1 - r, 0, 1, 2);
        line(x1 - r, y1, w / 2, y1, 2);
      }
      const total = segs.reduce((s, g) => s + g.len, 0) || 1;
      const step = 3;
      pts = [];
      for (const g of segs) {
        const n = Math.max(1, Math.round(g.len / step));
        for (let i = 0; i < n; i++) {
          const f = i / n;
          if (g.kind === 'l') pts.push({ x: g.ax + (g.bx - g.ax) * f, y: g.ay + (g.by - g.ay) * f, s: g.side, s2: g.side, m: 0 });
          else { const a = g.a0 + (Math.PI / 2) * f; pts.push({ x: g.cx + Math.cos(a) * r, y: g.cy + Math.sin(a) * r, s: f < 0.5 ? g.side : g.side2, s2: 0, m: 0 }); }
        }
      }
      N = pts.length;
      // soften the colour change around each corner
      const blend = Math.max(2, Math.round(N * 0.05));
      for (const p of pts) { p.s2 = p.s; p.m = 0; }
      if (!only) {
        for (const dir of [1, -1]) {
          let d = 1e9, ns = 0;
          for (let n = 0; n < 2 * N; n++) {
            const i = dir > 0 ? (2 * N - 1 - n) % N : n % N;
            const nb = pts[(i + dir + N) % N];
            if (nb.s !== pts[i].s) { d = 1; ns = nb.s; } else d++;
            if (n >= N && d < blend) { const m = 0.5 * (1 - d / blend); if (m > pts[i].m) { pts[i].m = m; pts[i].s2 = ns; } }
          }
        }
      }
      void total;
    }

    function colourAt(p) {
      const a = sides[p.s] || sides[0], b = sides[p.s2] || a, m = p.m || 0;
      return [a[0] + (b[0] - a[0]) * m, a[1] + (b[1] - a[1]) * m, a[2] + (b[2] - a[2]) * m];
    }

    // one comet: head at u (0..1 around the path), tail behind it of length len
    function comet(u, len, dir, alpha, width) {
      if (!N || alpha < 0.01) return;
      const n = Math.max(4, Math.round(len * N));
      const head = Math.round(((u % 1) + 1) % 1 * N);
      const chunks = 14, per = Math.ceil(n / chunks);
      for (let pass = 0; pass < 3; pass++) {
        const lw = [width * 6, width * 2.4, width][pass] * scale;
        const pa = [0.22, 0.5, 1][pass];
        ctx.lineWidth = lw;
        for (let c = 0; c < chunks; c++) {
          const f = c / chunks;
          const a = Math.pow(1 - f, 1.3) * alpha * pa;
          if (a < 0.008) break;
          const mid = pts[((head - dir * (c * per + (per >> 1))) % N + N * 4) % N];
          let [r, g, b] = colourAt(mid);
          if (pass === 2) { const wh = 0.55 * (1 - f); r += (255 - r) * wh; g += (255 - g) * wh; b += (255 - b) * wh; }
          ctx.strokeStyle = `rgba(${r | 0},${g | 0},${b | 0},${a.toFixed(3)})`;
          ctx.beginPath();
          for (let k = 0; k <= per; k++) {
            const idx = ((head - dir * (c * per + k)) % N + N * 4) % N;
            const p = pts[idx];
            if (k === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y);
          }
          ctx.stroke();
        }
      }
      // bright head
      const hp = pts[head % N];
      const [r, g, b] = colourAt(hp);
      const rad = width * 5 * scale;
      const grd = ctx.createRadialGradient(hp.x, hp.y, 0, hp.x, hp.y, rad);
      grd.addColorStop(0, `rgba(255,255,255,${(0.9 * alpha).toFixed(3)})`);
      grd.addColorStop(0.3, `rgba(${r | 0},${g | 0},${b | 0},${(0.55 * alpha).toFixed(3)})`);
      grd.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = grd;
      ctx.beginPath(); ctx.arc(hp.x, hp.y, rad, 0, Math.PI * 2); ctx.fill();
    }

    // A soft halo of light bleeding in from every edge (each side in the colour
    // of that part of the picture), breathing with the beat, with a few sparks
    // drifting off it. Drawn small and blurred, then stretched: cheap and soft.
    // strokes go on gc unblurred; gb gets one blurred copy of the whole thing
    const gc = document.createElement('canvas'), g = gc.getContext('2d');
    // gb is shown directly and stretched by the GPU (drawing it into the big
    // canvas every frame cost ~7 ms)
    const gb = document.createElement('canvas'), gbx = gb.getContext('2d');
    gb.className = 'trails-halo';
    gb.style.cssText = `position:fixed;left:0;top:0;width:100%;height:100%;pointer-events:none;z-index:${getComputedStyle(canvas).zIndex || 'auto'}`;
    canvas.parentNode.insertBefore(gb, canvas);
    let gbShown = true, visAt = 0;
    const LOW = 0.25;
    const sparks = [];
    function halo(alpha) {
      const gw = Math.max(2, Math.round(w * LOW)), gh = Math.max(2, Math.round(h * LOW));
      if (gc.width !== gw || gc.height !== gh) { gc.width = gb.width = gw; gc.height = gb.height = gh; }
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.clearRect(0, 0, gw, gh);
      g.setTransform(LOW, 0, 0, LOW, 0, 0);
      g.globalCompositeOperation = 'source-over';
      g.lineJoin = 'round'; g.lineCap = 'butt';
      const step = Math.max(8, Math.round(N / 48));
      const passes = [[38 + 26 * lvl, 0.12], [15 + 9 * lvl, 0.26], [4 + 3 * lvl, 0.55]];
      for (const [lw, pa] of passes) {
        g.lineWidth = lw * scale;
        for (let i = 0; i < N; i += step) {
          const p = pts[i + (step >> 1) < N ? i + (step >> 1) : i];
          let [r, gg, b] = colourAt(p);
          if (pa > 0.8) { r += (255 - r) * 0.35; gg += (255 - gg) * 0.35; b += (255 - b) * 0.35; }
          g.strokeStyle = `rgba(${r | 0},${gg | 0},${b | 0},${(pa * alpha).toFixed(3)})`;
          g.beginPath();
          for (let k = i; k <= Math.min(N, i + step); k++) { const q = pts[k % N]; if (k === i) g.moveTo(q.x, q.y); else g.lineTo(q.x, q.y); }
          g.stroke();
        }
      }
      // glows that travel around the border, swelling on every beat
      g.globalCompositeOperation = 'lighter';
      for (const c of cruisers) {
        const n = Math.max(6, Math.round(c.len * N));
        const head = Math.round((((c.u % 1) + 1) % 1) * N);
        const chunks = 18, per = Math.ceil(n / chunks);
        const pulse = 0.75 + 0.9 * lvl + 0.6 * boost;
        for (const [lw, pa] of [[70 + 60 * lvl, 0.30], [30 + 26 * lvl, 0.55], [10 + 8 * lvl, 0.95]]) {
          g.lineWidth = lw * scale;
          for (let k = 0; k < chunks; k++) {
            const f = k / chunks;
            const a = Math.sin(Math.PI * Math.min(1, (1 - f) * 1.15)) ** 1.3 * pa * pulse * alpha;   // soft at both ends
            if (a < 0.01) continue;
            let [r, gg, b] = colourAt(pts[((head - (k * per + (per >> 1))) % N + N) % N]);
            if (pa > 0.9) { r += (255 - r) * 0.45; gg += (255 - gg) * 0.45; b += (255 - b) * 0.45; }
            g.strokeStyle = `rgba(${r | 0},${gg | 0},${b | 0},${Math.min(1, a).toFixed(3)})`;
            g.beginPath();
            for (let j = 0; j <= per; j++) { const q = pts[((head - (k * per + j)) % N + N) % N]; if (j === 0) g.moveTo(q.x, q.y); else g.lineTo(q.x, q.y); }
            g.stroke();
          }
        }
      }
      g.globalCompositeOperation = 'source-over';
      gbx.setTransform(1, 0, 0, 1, 0, 0);
      gbx.clearRect(0, 0, gw, gh);
      gbx.filter = `blur(${((2.5 + 1.5 * lvl) * scale).toFixed(2)}px)`;
      gbx.drawImage(gc, 0, 0);
      gbx.filter = 'none';
      // the crisp bright rim right at the edge
      ctx.lineWidth = (1.6 + 1.2 * lvl) * scale; ctx.lineCap = 'butt'; ctx.lineJoin = 'round';
      for (let i = 0; i < N; i += step) {
        let [r, gg, b] = colourAt(pts[Math.min(N - 1, i + (step >> 1))]);
        r += (255 - r) * 0.55; gg += (255 - gg) * 0.55; b += (255 - b) * 0.55;
        ctx.strokeStyle = `rgba(${r | 0},${gg | 0},${b | 0},${Math.min(1, 0.95 * alpha + 0.1).toFixed(3)})`;
        ctx.beginPath();
        for (let k = i; k <= Math.min(N, i + step); k++) { const q = pts[k % N]; if (k === i) ctx.moveTo(q.x, q.y); else ctx.lineTo(q.x, q.y); }
        ctx.stroke();
      }
    }
    function sparkle(dt, alpha) {
      const want = only ? 6 : 14 + Math.round(14 * lvl);
      if (sparks.length < want && Math.random() < 0.5 + lvl) {
        const p = pts[(Math.random() * N) | 0];
        const cx = w / 2, cy = h / 2, dx = cx - p.x, dy = cy - p.y, d = Math.hypot(dx, dy) || 1;
        // sparks hug the border: they start close to it and mostly drift along it
        const inward = 3 + Math.random() * 12, along = (Math.random() - .5) * 18;
        sparks.push({ x: p.x + dx / d * inward, y: p.y + dy / d * inward, vx: dx / d * (1 + Math.random() * 4) - dy / d * along,
          vy: dy / d * (1 + Math.random() * 4) + dx / d * along, age: 0, life: 2 + Math.random() * 3,
          r: (0.6 + Math.random() * 1.4) * scale, tw: Math.random() * 6, c: colourAt(p) });
      }
      for (let i = sparks.length - 1; i >= 0; i--) {
        const sp = sparks[i];
        sp.age += dt; if (sp.age > sp.life) { sparks.splice(i, 1); continue; }
        sp.x += sp.vx * dt; sp.y += sp.vy * dt;
        const t = sp.age / sp.life, tw = 0.55 + 0.45 * Math.sin(sp.age * 7 + sp.tw);
        const edge = Math.min(sp.x, sp.y, w - sp.x, h - sp.y);    // fade away from the border, never over the controls
        const a = Math.sin(Math.PI * t) * tw * alpha * Math.max(0, 1 - edge / 34);
        if (a <= 0.002) continue;
        const [r, gg, b] = sp.c;
        ctx.fillStyle = `rgba(${(r + 255) >> 1},${(gg + 255) >> 1},${(b + 255) >> 1},${a.toFixed(3)})`;
        ctx.beginPath(); ctx.arc(sp.x, sp.y, sp.r * (1 + lvl * 0.5), 0, Math.PI * 2); ctx.fill();
      }
    }

    function draw() {
      const now = performance.now();
      const dt = Math.min(0.05, (now - t0) / 1000); t0 = now;
      fade += ((playing ? 1 : 0) - fade) * (1 - Math.exp(-dt / 0.6));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      if (now - visAt > 400) { visAt = now; const vis = canvas.offsetWidth > 0; if (vis !== gbShown) { gbShown = vis; gb.style.display = vis ? '' : 'none'; } }
      if (fade < 0.01 || !N) {
        sparks.length = 0;
        if (gb.width) { gbx.setTransform(1, 0, 0, 1, 0, 0); gbx.clearRect(0, 0, gb.width, gb.height); }
        return;
      }
      boost *= Math.exp(-dt / 0.3);
      const speed = (only ? 0.14 : 0.05) + 0.12 * lvl + 0.35 * boost;
      cruisers.forEach((c) => { c.u += speed * dt; c.len += ((0.2 + 0.1 * lvl) - c.len) * Math.min(1, dt * 3); });
      ctx.globalCompositeOperation = 'lighter';
      halo(fade * (0.75 + 0.35 * lvl));
      sparkle(dt, fade * (0.4 + 0.3 * lvl));
      ctx.globalCompositeOperation = 'source-over';
    }

    function frame(f) {
      playing = !!f.playing;
      lvl += ((f.lvl || 0) - lvl) * 0.5;
      if (Array.isArray(f.sides) && f.sides.length === 4) sides = f.sides;
      else if (f.c) sides = [f.c, f.c, f.c, f.c];
      // a strong beat fires a pair of flashes from the bottom middle
      const k = f.lvl || 0, now = performance.now();
      if (playing && k > 0.72 && lastKick < 0.55 && now - lastBurst > 250) { lastBurst = now; boost = Math.min(1, boost + 0.7); }
      if (false) {
        lastBurst = now; boost = Math.min(1, boost + 0.6);
        const start = only ? 0.5 : 0;
        bursts.push({ u: start, dir: 1, v: 0.55, len: 0.09, age: 0, life: 1.3, a: Math.min(1, 0.5 + k * 0.6) });
        bursts.push({ u: start, dir: -1, v: 0.55, len: 0.09, age: 0, life: 1.3, a: Math.min(1, 0.5 + k * 0.6) });
        if (bursts.length > 12) bursts.splice(0, bursts.length - 12);
      }
      lastKick = k;
    }

    function setOnly(v) { only = v || null; build(); }
    build();
    window.addEventListener('resize', build);
    let raf = 0;
    const loop = () => { draw(); raf = requestAnimationFrame(loop); };
    loop();
    return { frame, setOnly, draw, stop: () => cancelAnimationFrame(raf) };
  }
  window.PulseTrails = PulseTrails;
})();

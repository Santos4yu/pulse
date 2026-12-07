// Living background: the cover's colours slowly turning, like ink in water.
//
// It used to be three window-sized blurred copies of the cover spun by CSS,
// which made the graphics card redo an 80px blur on huge images every frame.
// Now the blurring happens once per song on tiny images, everything is drawn
// into a small canvas, and the graphics card stretches that canvas over the
// window (the stretch itself keeps it soft). Songs cross-fade into each other.
const ambient = (() => {
  const host = document.getElementById('bg');
  const cv = document.createElement('canvas');
  cv.id = 'ambient';
  host.appendChild(cv);
  const g = cv.getContext('2d', { alpha: false });
  const PAD = 100;                       // #bg reaches 100px past every window edge
  let W = 0, H = 0, M = 1, VW = 1, VH = 1;
  let layers = [];                       // { base, round, a, dying }
  let want = null, last = 0;
  const t0 = performance.now();

  function size() {
    const w = innerWidth + 2 * PAD, h = innerHeight + 2 * PAD;
    W = 176; H = Math.max(64, Math.round(W * h / w));
    const k = W / w;                     // canvas pixels per window pixel
    M = k * Math.max(innerWidth, innerHeight) / 100;   // 1vmax
    VW = k * innerWidth / 100; VH = k * innerHeight / 100;
    cv.width = W; cv.height = H;
  }
  size();
  addEventListener('resize', size);

  // Everything costly happens here, once per song.
  function prep(img) {
    const iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
    const s = Math.min(iw, ih);
    const sq = document.createElement('canvas'); sq.width = sq.height = 64;
    sq.getContext('2d').drawImage(img, (iw - s) / 2, (ih - s) / 2, s, s, 0, 0, 64, 64);
    // the whole cover, dark and soft, for underneath
    const base = document.createElement('canvas'); base.width = base.height = 64;
    const bx = base.getContext('2d');
    bx.filter = 'blur(3px) saturate(160%) brightness(.5)';
    bx.drawImage(sq, -6, -6, 76, 76);
    // a round piece of it with soft edges, for the turning shapes
    const disc = document.createElement('canvas'); disc.width = disc.height = 64;
    const dx = disc.getContext('2d');
    dx.beginPath(); dx.arc(32, 32, 32, 0, Math.PI * 2); dx.clip(); dx.drawImage(sq, 0, 0);
    const round = document.createElement('canvas'); round.width = round.height = 96;   // 16px of room for the soft edge
    const rx = round.getContext('2d');
    rx.filter = 'blur(4.5px) saturate(210%) brightness(.9)';
    rx.drawImage(disc, 16, 16);
    return { base, round };
  }

  function setArt(url) {
    if (url === want) return;
    want = url;
    if (!url) { layers.forEach((l) => (l.dying = true)); return; }
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      if (want !== url) return;
      try {
        layers.forEach((l) => (l.dying = true));
        layers.push({ ...prep(img), a: 0, dying: false });
      } catch {}
    };
    img.src = url;
  }

  function disc(L, cx, cy, r, turn, a) {
    const k = (2 * r) / 64;              // the disc is 64px wide inside its 96px canvas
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
    const d = 0.5 - 0.5 * Math.cos((t / 23) * Math.PI);    // drifts back and forth, 23 s each way
    disc(L, 18 * VW + 30 * M - d * 18 * VW, 5 * VH + 30 * M + d * 14 * VH, 30 * M * beat, t / 34, a * 0.6);
  }

  // called every frame; draws ~70 times a second while it is on screen
  function frame(now, lvl) {
    const show = host.classList.contains('on') && !document.body.classList.contains('video') &&
      !document.body.classList.contains('page-open');
    if (!show || !layers.length) return;
    const dt = now - last;
    if (dt < 12) return;
    last = now;
    const step = Math.min(0.1, dt / 1000) / 1.6;   // a song change fades over 1.6 s
    let fading = false;
    for (const L of layers) {
      if (L.dying) continue;
      if (L.a < 1) { L.a = Math.min(1, L.a + step); fading = true; }
    }
    // old songs go only once the new one fully covers them
    if (!fading) layers = layers.filter((L) => !L.dying);
    const t = (now - t0) / 1000;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.globalAlpha = 1;
    g.fillStyle = '#06070a';
    g.fillRect(0, 0, W, H);
    const beat = 1 + 0.015 * (lvl || 0);
    for (const L of layers) paint(L, L.dying ? 1 : ease(L.a), t, beat);
  }
  const ease = (x) => x * x * (3 - 2 * x);

  return { setArt, frame };
})();

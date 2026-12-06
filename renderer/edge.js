// Light around the screen edge: colour from the cover, size and brightness from the beat.
const wrap = document.getElementById('wrap');
const strips = [...document.querySelectorAll('.e, .k')];
let color = '';
let idleTimer = null;
const trails = window.PulseTrails(document.getElementById('trails'), { inset: 2, radius: 0, scale: 1.6 });

window.edge.onConfig((c) => {
  ['all', 'bottom', 'top', 'corners'].forEach((p) => document.body.classList.toggle(`p-${p}`, c.pos === p));
  trails.setOnly(c.pos === 'bottom' || c.pos === 'top' ? c.pos : null);
  document.getElementById('trails').style.display = c.pos === 'corners' ? 'none' : '';
});

window.edge.onFrame((f) => {
  const c = (f.c || []).join(', ');
  if (c && c !== color) { color = c; document.documentElement.style.setProperty('--c', c); }
  trails.frame(f);
  const lvl = Math.max(0, Math.min(1, f.lvl || 0));
  const scale = 0.35 + 0.65 * lvl;
  const op = 0.3 + 0.7 * lvl;
  for (const s of strips) {
    const vertical = s.classList.contains('left') || s.classList.contains('right');
    s.style.transform = s.classList.contains('k') ? `scale(${scale})` : vertical ? `scaleX(${scale})` : `scaleY(${scale})`;
    s.style.opacity = op.toFixed(3);
  }
  // fade away when the music stops, come back with the next song
  clearTimeout(idleTimer);
  if (f.playing) wrap.classList.add('on');
  else idleTimer = setTimeout(() => wrap.classList.remove('on'), 600);
});

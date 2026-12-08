// File-by-file updates, the build side.
//
// A build of Pulse's code is a folder holding core.asar and pulse-helper\.
// describe() lists its files with their hashes (that list ships inside the
// installer as core.json). release() turns a build into what a GitHub release
// carries for updates: pulse-manifest.json plus one compressed file
// (<sha256>.gz) for each file no earlier release already carries. Installed
// copies compare hashes and download only what they don't have.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

function walk(dir, rel = '') {
  const out = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...walk(dir, r));
    else if (e.isFile()) out.push(r);
  }
  return out;
}

// [{ path, sha256, size }] for core.asar and everything under pulse-helper/
function describe(coreDir) {
  const rels = ['core.asar', ...walk(coreDir, 'pulse-helper')];
  return rels.sort().map((rel) => {
    const data = fs.readFileSync(path.join(coreDir, ...rel.split('/')));
    return { path: rel, sha256: crypto.createHash('sha256').update(data).digest('hex'), size: data.length };
  });
}

// prev: the previous release's manifest (or null). urlFor(name): where an uploaded file will live.
// Returns { manifest, uploads } where uploads are the .gz files to attach to this release.
function release({ coreDir, files, version, runtime, minLauncher, notes, prev, urlFor, outDir }) {
  fs.mkdirSync(outDir, { recursive: true });
  const known = new Map();
  for (const f of (prev && Array.isArray(prev.files) ? prev.files : [])) {
    if (f && f.url && f.sha256 && !known.has(f.sha256)) known.set(f.sha256, { url: f.url, gz: f.gz });
  }
  const uploads = [];
  const made = new Map();
  const list = files.map((f) => {
    let where = known.get(f.sha256) || made.get(f.sha256);
    if (!where) {
      const name = `${f.sha256}.gz`;
      const dst = path.join(outDir, name);
      const gz = zlib.gzipSync(fs.readFileSync(path.join(coreDir, ...f.path.split('/'))), { level: 9 });
      fs.writeFileSync(dst, gz);
      uploads.push(dst);
      where = { url: urlFor(name), gz: gz.length };
      made.set(f.sha256, where);
    }
    return { path: f.path, sha256: f.sha256, size: f.size, url: where.url, gz: where.gz };
  });
  const manifest = { version, runtime, minLauncher, notes: notes || [], date: new Date().toISOString(), files: list };
  return { manifest, uploads };
}

// "1.0.13: updates download only what changed; new update screen" -> ["Updates download only what changed", "New update screen"]
function notesFrom(message) {
  const lines = String(message || '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^co-authored-by:/i.test(l));
  if (!lines.length) return [];
  const items = lines[0].replace(/^v?\d+\.\d+\.\d+\s*[:\-–]\s*/, '').split(/;\s*/);
  for (const l of lines.slice(1)) if (/^[-*•]\s+/.test(l)) items.push(l.replace(/^[-*•]\s+/, ''));
  return items.map((s) => s.trim()).filter(Boolean).map((s) => s[0].toUpperCase() + s.slice(1)).slice(0, 6);
}

module.exports = { describe, release, notesFrom };

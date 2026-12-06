// Draws the Pulse logo as a PNG (no image files needed).
const zlib = require('zlib');

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
  return Buffer.concat([len, td, c]);
}

function makeIconPng(size = 64) {
  const row = size * 4 + 1;
  const raw = Buffer.alloc(row * size);
  const r = size / 2;
  const ss = 4; // supersampling for smooth edges
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let R = 0, G = 0, B = 0, A = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const d = Math.hypot(x + (sx + 0.5) / ss - r, y + (sy + 0.5) / ss - r);
          if (d >= r * 0.97) continue;
          const t = d / r; // pink centre fading to violet edge
          const white = d < r * 0.26 || (d > r * 0.48 && d < r * 0.6);
          R += white ? 255 : 255 - 90 * t; G += white ? 255 : 61; B += white ? 255 : 139 + 100 * t; A += 255;
        }
      }
      const n = ss * ss, o = y * row + 1 + x * 4;
      const cov = A / 255 || 1;
      raw[o] = R / cov; raw[o + 1] = G / cov; raw[o + 2] = B / cov; raw[o + 3] = A / n;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

module.exports = { makeIconPng };

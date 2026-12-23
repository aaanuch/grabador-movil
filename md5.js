/* MD5 de un ArrayBuffer (RFC 1321). El navegador no lo trae y el script de Drive lo usa para evitar duplicados. */
'use strict';
function md5(buffer) {
  const datos = new Uint8Array(buffer);
  const n = datos.length;
  const total = ((n + 8 >>> 6) + 1) * 64;
  const b = new Uint8Array(total);
  b.set(datos);
  b[n] = 0x80;
  const v = new DataView(b.buffer);
  v.setUint32(total - 8, (n * 8) >>> 0, true);
  v.setUint32(total - 4, Math.floor(n / 0x20000000), true);
  const s = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
  const k = Array.from({ length: 64 }, (_, i) => (Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0);
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const m = new Array(16);
  for (let off = 0; off < total; off += 64) {
    for (let j = 0; j < 16; j++) m[j] = v.getUint32(off + j * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
      else { F = C ^ (B | ~D); g = (7 * i) % 16; }
      const x = (F + A + k[i] + m[g]) >>> 0;
      const r = s[(i >>> 4) * 4 + (i % 4)];
      A = D; D = C; C = B;
      B = (B + ((x << r) | (x >>> (32 - r)))) >>> 0;
    }
    a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
  }
  const salida = new DataView(new ArrayBuffer(16));
  [a0, b0, c0, d0].forEach((x, i) => salida.setUint32(i * 4, x, true));
  return Array.from(new Uint8Array(salida.buffer), x => x.toString(16).padStart(2, '0')).join('');
}

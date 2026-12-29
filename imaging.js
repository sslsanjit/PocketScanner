// Image maths for the scanner. Works on plain pixel arrays; makes no network calls.
// Corners are always [topLeft, topRight, bottomRight, bottomLeft] as {x, y} in source pixels.
const Imaging = (() => {
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

  // Homography that maps the unit square onto quad q.
  function squareToQuad([a, b, c, d]) {
    const sx = a.x - b.x + c.x - d.x, sy = a.y - b.y + c.y - d.y;
    const dx1 = b.x - c.x, dx2 = d.x - c.x, dy1 = b.y - c.y, dy2 = d.y - c.y;
    const det = dx1 * dy2 - dx2 * dy1 || 1e-9;
    const g = (sx * dy2 - dx2 * sy) / det, h = (dx1 * sy - sx * dy1) / det;
    return [b.x - a.x + g * b.x, d.x - a.x + h * d.x, a.x, b.y - a.y + g * b.y, d.y - a.y + h * d.y, a.y, g, h];
  }

  function outputSize(q, maxSide) {
    let w = Math.max(dist(q[0], q[1]), dist(q[3], q[2])), h = Math.max(dist(q[0], q[3]), dist(q[1], q[2]));
    // Camera tilt distorts proportions a little, so snap near-A4 and near-Letter pages.
    const long = Math.max(w, h), ratio = long / Math.max(1, Math.min(w, h));
    const near = [Math.SQRT2, 11 / 8.5].sort((x, y) => Math.abs(x - ratio) - Math.abs(y - ratio))[0];
    if (Math.abs(near - ratio) / near < 0.045) { if (h >= w) w = h / near; else h = w / near; }
    const k = Math.min(1, maxSide / Math.max(w, h));
    return [Math.max(8, Math.round(w * k)), Math.max(8, Math.round(h * k))];
  }

  // Flatten the page: bilinear perspective warp.
  function warp(src, q, maxSide = 2800) {
    // Trim a hair off each side so no sliver of table shows.
    const mx = (q[0].x + q[1].x + q[2].x + q[3].x) / 4, my = (q[0].y + q[1].y + q[2].y + q[3].y) / 4;
    q = q.map(p => ({ x: p.x + (mx - p.x) * 0.007, y: p.y + (my - p.y) * 0.007 }));
    const [W, H] = outputSize(q, maxSide), m = squareToQuad(q), s = src.data, sw = src.width, sh = src.height;
    const out = new Uint8ClampedArray(W * H * 4);
    let o = 0;
    for (let y = 0; y < H; y++) {
      const v = (y + 0.5) / H;
      for (let x = 0; x < W; x++, o += 4) {
        const u = (x + 0.5) / W, z = m[6] * u + m[7] * v + 1;
        let X = (m[0] * u + m[1] * v + m[2]) / z - 0.5, Y = (m[3] * u + m[4] * v + m[5]) / z - 0.5;
        X = X < 0 ? 0 : X > sw - 1.001 ? sw - 1.001 : X; Y = Y < 0 ? 0 : Y > sh - 1.001 ? sh - 1.001 : Y;
        const xi = X | 0, yi = Y | 0, fx = X - xi, fy = Y - yi, p = (yi * sw + xi) * 4, r = p + sw * 4;
        const a = (1 - fx) * (1 - fy), b = fx * (1 - fy), c = (1 - fx) * fy, d = fx * fy;
        out[o] = s[p] * a + s[p + 4] * b + s[r] * c + s[r + 4] * d;
        out[o + 1] = s[p + 1] * a + s[p + 5] * b + s[r + 1] * c + s[r + 5] * d;
        out[o + 2] = s[p + 2] * a + s[p + 6] * b + s[r + 2] * c + s[r + 6] * d;
        out[o + 3] = 255;
      }
    }
    return { data: out, width: W, height: H };
  }

  // Estimate the bare paper colour under each part of the page (its lighting and shadows).
  function paperMap(img) {
    const { data: s, width: W, height: H } = img, cell = Math.max(6, Math.round(Math.max(W, H) / 130));
    const gw = Math.ceil(W / cell), gh = Math.ceil(H / cell), n = gw * gh;
    let g = [0, 1, 2].map(() => new Float32Array(n));
    const step = cell > 12 ? 2 : 1, hist = new Uint16Array(256), lums = [];
    for (let cy = 0; cy < gh; cy++) for (let cx = 0; cx < gw; cx++) {
      hist.fill(0); let cnt = 0;
      const x1 = Math.min(W, (cx + 1) * cell), y1 = Math.min(H, (cy + 1) * cell);
      for (let y = cy * cell; y < y1; y += step) for (let x = cx * cell; x < x1; x += step) {
        const p = (y * W + x) * 4; hist[(s[p] * 77 + s[p + 1] * 150 + s[p + 2] * 29) >> 8]++; cnt++;
      }
      let top = 255, seen = 0; while (top > 0 && (seen += hist[top]) < cnt * 0.15) top--;
      let r = 0, gg = 0, b = 0, k = 0;
      for (let y = cy * cell; y < y1; y += step) for (let x = cx * cell; x < x1; x += step) {
        const p = (y * W + x) * 4;
        if ((s[p] * 77 + s[p + 1] * 150 + s[p + 2] * 29) >> 8 >= top) { r += s[p]; gg += s[p + 1]; b += s[p + 2]; k++; }
      }
      const i = cy * gw + cx; g[0][i] = r / k; g[1][i] = gg / k; g[2][i] = b / k; lums.push(top);
    }
    // Take the brightest neighbour, then the darkest of those. Letters and headings vanish,
    // while the edge of a real shadow stays exactly where it was.
    const pickNear = (idx, sign, R = 3) => {
      const o = new Int32Array(n);
      for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
        let best = idx[y * gw + x];
        for (let j = Math.max(0, y - R); j <= Math.min(gh - 1, y + R); j++) for (let i = Math.max(0, x - R); i <= Math.min(gw - 1, x + R); i++) {
          const c = idx[j * gw + i]; if ((lums[c] - lums[best]) * sign > 0) best = c;
        }
        o[y * gw + x] = best;
      }
      return o;
    };
    const from = pickNear(pickNear(Int32Array.from({ length: n }, (_, i) => i), 1), -1);
    // Large dark areas are pictures, not shadow: don't brighten them all the way.
    const floor = [...lums].sort((a, b) => a - b)[Math.floor(n * 0.85)] * 0.42;
    g = g.map(c => Float32Array.from(from, i => Math.max(c[i], floor, 1)));
    const blur = (a, r) => {
      const t = new Float32Array(n), o = new Float32Array(n);
      for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) { let v = 0, k = 0; for (let i = Math.max(0, x - r); i <= Math.min(gw - 1, x + r); i++) { v += a[y * gw + i]; k++; } t[y * gw + x] = v / k; }
      for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) { let v = 0, k = 0; for (let j = Math.max(0, y - r); j <= Math.min(gh - 1, y + r); j++) { v += t[j * gw + x]; k++; } o[y * gw + x] = v / k; }
      return o;
    };
    return { cell, gw, gh, g: g.map(c => blur(c, 1)) };
  }

  // mode: scan (colour), grey, bw or photo. strength: 0 to 1.
  function clean(img, mode, strength = 0.5) {
    if (mode === 'photo') return img;
    const { data: s, width: W, height: H } = img, { cell, gw, gh, g } = paperMap(img);
    const out = new Uint8ClampedArray(s.length);
    const white = 0.97 - 0.2 * strength, black = 0.05 + 0.26 * strength, span = 1 / (white - black);
    const mid = 0.58 + 0.24 * strength;
    const L = new Float32Array(W * H), row = [0, 1, 2].map(() => new Float32Array(W)), flat = new Float32Array(W * H * 3);
    for (let y = 0; y < H; y++) {
      const fy = Math.min(gh - 1, Math.max(0, (y + 0.5) / cell - 0.5)), y0 = fy | 0, y1 = Math.min(gh - 1, y0 + 1), ty = fy - y0;
      for (let x = 0; x < W; x++) {
        const fx = Math.min(gw - 1, Math.max(0, (x + 0.5) / cell - 0.5)), x0 = fx | 0, x1 = Math.min(gw - 1, x0 + 1), tx = fx - x0;
        for (let c = 0; c < 3; c++) {
          const a = g[c];
          row[c][x] = (a[y0 * gw + x0] * (1 - tx) + a[y0 * gw + x1] * tx) * (1 - ty) + (a[y1 * gw + x0] * (1 - tx) + a[y1 * gw + x1] * tx) * ty;
        }
      }
      for (let x = 0; x < W; x++) {
        const i = y * W + x, p = i * 4, q = i * 3;
        const r = flat[q] = s[p] / row[0][x], gr = flat[q + 1] = s[p + 1] / row[1][x], b = flat[q + 2] = s[p + 2] / row[2][x];
        L[i] = r * 0.3 + gr * 0.59 + b * 0.11;
      }
    }
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x, p = i * 4, l = L[i];
      const around = (L[x ? i - 1 : i] + L[x < W - 1 ? i + 1 : i] + L[y ? i - W : i] + L[y < H - 1 ? i + W : i]) / 4;
      const crisp = (l - around) * 0.7;
      if (mode === 'bw') {
        let t = (l + crisp - mid + 0.09) / 0.18; t = t < 0 ? 0 : t > 1 ? 1 : t;
        out[p] = out[p + 1] = out[p + 2] = 255 * t * t * (3 - 2 * t);
      } else if (mode === 'grey') {
        out[p] = out[p + 1] = out[p + 2] = 255 * (l + crisp - black) * span;
      } else {
        for (let c = 0; c < 3; c++) {
          const v = l + (flat[i * 3 + c] - l) * 1.15 + crisp;
          out[p + c] = 255 * (v - black) * span;
        }
      }
      out[p + 3] = 255;
    }
    return { data: out, width: W, height: H };
  }

  // Slide each side of a rough outline onto the real paper edge nearby.
  function refine(img, quad) {
    const { data: s, width: W, height: H } = img, diag = Math.hypot(W, H), reach = diag * 0.028, N = 48;
    const lum = (x, y) => { const p = (Math.min(H - 1, Math.max(0, Math.round(y))) * W + Math.min(W - 1, Math.max(0, Math.round(x)))) * 4; return s[p] * 0.3 + s[p + 1] * 0.59 + s[p + 2] * 0.11; };
    const lines = quad.map((a, k) => {
      const b = quad[(k + 1) % 4], len = dist(a, b) || 1, ux = (b.x - a.x) / len, uy = (b.y - a.y) / len, nx = -uy, ny = ux, pts = [];
      const rough = { px: a.x, py: a.y, ux, uy };
      for (let i = 0; i < N; i++) {
        const t = (0.06 + 0.88 * i / (N - 1)) * len, x = a.x + ux * t, y = a.y + uy * t;
        let best = 0, at = 0;
        for (let d = -reach; d <= reach; d++) {
          let v = 0; for (let j = 1; j <= 3; j++) v += lum(x + nx * (d + j), y + ny * (d + j)) - lum(x + nx * (d - j), y + ny * (d - j));
          v = Math.abs(v / 3) * (1 - 0.35 * Math.abs(d) / reach);
          if (v > best) { best = v; at = d; }
        }
        if (best > 9) pts.push([t, at]);
      }
      if (pts.length < N * 0.4) return rough;
      let win = [];
      for (let i = 0; i < pts.length; i++) for (let j = i + 6; j < pts.length; j++) {
        const sl = (pts[j][1] - pts[i][1]) / (pts[j][0] - pts[i][0]), c = pts[i][1] - sl * pts[i][0];
        const inl = pts.filter(p => Math.abs(p[1] - sl * p[0] - c) < 1.6);
        if (inl.length > win.length) win = inl;
      }
      if (win.length < N * 0.36) return rough;
      const n = win.length, mt = win.reduce((q, p) => q + p[0], 0) / n, md = win.reduce((q, p) => q + p[1], 0) / n;
      let num = 0, den = 0; for (const [t, d] of win) { num += (t - mt) * (d - md); den += (t - mt) ** 2; }
      const sl = den ? num / den : 0, c = md - sl * mt;
      return { px: a.x + nx * c, py: a.y + ny * c, ux: ux + nx * sl, uy: uy + ny * sl };
    });
    return quad.map((q, k) => {
      const l = lines[(k + 3) % 4], m = lines[k], det = l.ux * m.uy - l.uy * m.ux;
      if (Math.abs(det) < 0.05) return q;
      const t = ((m.px - l.px) * m.uy - (m.py - l.py) * m.ux) / det, p = { x: l.px + l.ux * t, y: l.py + l.uy * t };
      if (dist(p, q) > diag * 0.05) return q;
      return { x: Math.min(W, Math.max(0, p.x)), y: Math.min(H, Math.max(0, p.y)) };
    });
  }

  const enc = new TextEncoder();

  // Minimal PDF: one JPEG per page. pages: [{jpeg: Uint8Array, w, h}]
  function pdf(pages, a4) {
    const parts = [], offs = []; let len = 0;
    const put = d => { const b = typeof d === 'string' ? enc.encode(d) : d; parts.push(b); len += b.length; };
    const obj = (n, f) => { offs[n] = len; put(n + ' 0 obj\n'); f(); put('\nendobj\n'); };
    put('%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n');
    obj(1, () => put('<</Type/Catalog/Pages 2 0 R>>'));
    obj(2, () => put(`<</Type/Pages/Count ${pages.length}/Kids[${pages.map((_, i) => 3 + i * 3 + ' 0 R').join(' ')}]>>`));
    pages.forEach(({ jpeg, w, h }, i) => {
      const n = 3 + i * 3, wide = w > h;
      let PW = 595.28, PH = 841.89; if (wide) [PW, PH] = [PH, PW];
      if (!a4) { const k = 841.89 / Math.max(w, h); PW = w * k; PH = h * k; }
      const k = Math.min(PW / w, PH / h), iw = w * k, ih = h * k;
      const draw = `q ${iw.toFixed(2)} 0 0 ${ih.toFixed(2)} ${((PW - iw) / 2).toFixed(2)} ${((PH - ih) / 2).toFixed(2)} cm /I Do Q`;
      obj(n, () => put(`<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${PW.toFixed(2)} ${PH.toFixed(2)}]/Resources<</XObject<</I ${n + 1} 0 R>>>>/Contents ${n + 2} 0 R>>`));
      obj(n + 1, () => { put(`<</Type/XObject/Subtype/Image/Width ${w}/Height ${h}/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode/Length ${jpeg.length}>>stream\n`); put(jpeg); put('\nendstream'); });
      obj(n + 2, () => put(`<</Length ${draw.length}>>stream\n${draw}\nendstream`));
    });
    const at = len, count = 3 + pages.length * 3;
    put(`xref\n0 ${count}\n0000000000 65535 f \n`);
    for (let i = 1; i < count; i++) put(String(offs[i]).padStart(10, '0') + ' 00000 n \n');
    put(`trailer\n<</Size ${count}/Root 1 0 R>>\nstartxref\n${at}\n%%EOF`);
    return new Blob(parts, { type: 'application/pdf' });
  }

  // Zip without compression (JPEG and PNG are already compressed). files: [{name, data}]
  function zip(files) {
    const table = Uint32Array.from({ length: 256 }, (_, i) => { for (let k = 0; k < 8; k++) i = i & 1 ? 0xedb88320 ^ (i >>> 1) : i >>> 1; return i; });
    const parts = [], dir = []; let at = 0, size = 0;
    const rec = (n, f) => { const v = new DataView(new ArrayBuffer(n)); f(v); return new Uint8Array(v.buffer); };
    const now = new Date(), date = (now.getFullYear() - 1980) << 9 | (now.getMonth() + 1) << 5 | now.getDate(), time = now.getHours() << 11 | now.getMinutes() << 5;
    for (const { name, data } of files) {
      const nm = enc.encode(name); let c = ~0; for (const b of data) c = table[(c ^ b) & 255] ^ (c >>> 8); c = ~c >>> 0;
      const common = (v, o) => { v.setUint16(o, 20, true); v.setUint16(o + 2, 0x800, true); v.setUint16(o + 6, time, true); v.setUint16(o + 8, date, true); v.setUint32(o + 10, c, true); v.setUint32(o + 14, data.length, true); v.setUint32(o + 18, data.length, true); v.setUint16(o + 22, nm.length, true); };
      parts.push(rec(30, v => { v.setUint32(0, 0x04034b50, true); common(v, 4); }), nm, data);
      const start = at; dir.push(rec(46, v => { v.setUint32(0, 0x02014b50, true); v.setUint16(4, 20, true); common(v, 6); v.setUint32(42, start, true); }), nm);
      at += 30 + nm.length + data.length; size += 46 + nm.length;
    }
    return new Blob([...parts, ...dir, rec(22, v => { v.setUint32(0, 0x06054b50, true); v.setUint16(8, files.length, true); v.setUint16(10, files.length, true); v.setUint32(12, size, true); v.setUint32(16, at, true); })], { type: 'application/zip' });
  }

  return { warp, clean, refine, pdf, zip, dist };
})();

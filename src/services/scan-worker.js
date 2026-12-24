// Rechenarbeit des Scanners in einem eigenen Thread, damit die Oberfläche flüssig bleibt.
// Eingabe: Pixel des Fotos + Ecken + Filter, Ausgabe: Pixel der entzerrten, bereinigten Seite.

const MAX_RESULT_SIDE = 3300; // rund 280 dpi bei A4
const A4_RATIO = 297 / 210;
const CELL = 24; // Kantenlänge der Felder für die Papierhelligkeit

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

// ---------- Entzerren ----------

/** Projektive Abbildung vom Einheitsquadrat auf das Viereck. */
function unitToQuad([p0, p1, p2, p3]) {
  const dx1 = p1.x - p2.x;
  const dx2 = p3.x - p2.x;
  const dy1 = p1.y - p2.y;
  const dy2 = p3.y - p2.y;
  const sx = p0.x - p1.x + p2.x - p3.x;
  const sy = p0.y - p1.y + p2.y - p3.y;
  const det = dx1 * dy2 - dx2 * dy1;
  const g = (sx * dy2 - dx2 * sy) / det;
  const h = (dx1 * sy - sx * dy1) / det;
  return [p1.x - p0.x + g * p1.x, p3.x - p0.x + h * p3.x, p0.x, p1.y - p0.y + g * p1.y, p3.y - p0.y + h * p3.y, p0.y, g, h];
}

function resultSize(q) {
  let w = Math.max(dist(q[0], q[1]), dist(q[3], q[2]));
  let h = Math.max(dist(q[0], q[3]), dist(q[1], q[2]));
  // Fast A4? Dann exakt A4, das gleicht den schrägen Blickwinkel der Kamera aus.
  const ratio = Math.max(w, h) / Math.min(w, h);
  if (Math.abs(ratio / A4_RATIO - 1) < 0.1) {
    if (h > w) h = w * A4_RATIO;
    else w = h * A4_RATIO;
  }
  const scale = Math.min(1, MAX_RESULT_SIDE / Math.max(w, h));
  return { w: Math.max(1, Math.round(w * scale)), h: Math.max(1, Math.round(h * scale)) };
}

function warp(src, corners) {
  const { w, h } = resultSize(corners);
  const [a, b, c, d, e, f, g, i] = unitToQuad(corners);
  const out = new ImageData(w, h);
  const s = src.data;
  const o = out.data;
  const sw = src.width;
  const maxX = src.width - 1.001;
  const maxY = src.height - 1.001;
  for (let y = 0, p = 0; y < h; y++) {
    const v = (y + 0.5) / h;
    for (let x = 0; x < w; x++, p += 4) {
      const u = (x + 0.5) / w;
      const k = 1 / (g * u + i * v + 1);
      const fx = Math.min(maxX, Math.max(0, (a * u + b * v + c) * k - 0.5));
      const fy = Math.min(maxY, Math.max(0, (d * u + e * v + f) * k - 0.5));
      const x0 = fx | 0;
      const y0 = fy | 0;
      const tx = fx - x0;
      const ty = fy - y0;
      const q = (y0 * sw + x0) * 4;
      const r = q + sw * 4;
      for (let ch = 0; ch < 3; ch++) {
        const t0 = s[q + ch] + (s[q + 4 + ch] - s[q + ch]) * tx;
        const t1 = s[r + ch] + (s[r + 4 + ch] - s[r + ch]) * tx;
        o[p + ch] = t0 + (t1 - t0) * ty;
      }
      o[p + 3] = 255;
    }
  }
  return out;
}

// ---------- Filter ----------

/** Fasst die Umgebung (Radius 2) jedes Felds zusammen: hellster Wert oder Mittelwert. */
function pool(input, w, h, useMax) {
  const out = new Float32Array(input.length);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      for (let ch = 0; ch < 3; ch++) {
        let max = 0;
        let sum = 0;
        let n = 0;
        for (let yy = Math.max(0, y - 2); yy <= Math.min(h - 1, y + 2); yy++)
          for (let xx = Math.max(0, x - 2); xx <= Math.min(w - 1, x + 2); xx++) {
            const v = input[(yy * w + xx) * 3 + ch];
            if (v > max) max = v;
            sum += v;
            n++;
          }
        out[(y * w + x) * 3 + ch] = useMax ? max : sum / n;
      }
  return out;
}

/** Schätzt die Papierhelligkeit je Bildbereich, damit Schatten und Farbstich verschwinden. */
function estimatePaper({ data, width, height }) {
  const w = Math.max(2, Math.ceil(width / CELL));
  const h = Math.max(2, Math.ceil(height / CELL));
  const sum = new Float32Array(w * h * 3);
  const count = new Uint32Array(w * h);
  for (let y = 0; y < height; y += 2) {
    const cy = Math.min(h - 1, (y / CELL) | 0) * w;
    for (let x = 0; x < width; x += 2) {
      const cell = cy + ((x / CELL) | 0);
      const p = (y * width + x) * 4;
      sum[cell * 3] += data[p];
      sum[cell * 3 + 1] += data[p + 1];
      sum[cell * 3 + 2] += data[p + 2];
      count[cell]++;
    }
  }
  for (let i = 0; i < count.length; i++) for (let ch = 0; ch < 3; ch++) sum[i * 3 + ch] /= count[i] || 1;
  // Erst die hellste Umgebung (Text verschwindet), dann weichzeichnen
  return { w, h, data: pool(pool(sum, w, h, true), w, h, false) };
}

/** Gleitender Mittelwert über (2r+1)² Pixel, in zwei Durchgängen. */
function boxBlur(src, w, h, r) {
  const tmp = new Float32Array(src.length);
  const out = new Float32Array(src.length);
  const n = 2 * r + 1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = 0;
    for (let i = -r; i <= r; i++) sum += src[row + Math.min(w - 1, Math.max(0, i))];
    for (let x = 0; x < w; x++) {
      tmp[row + x] = sum / n;
      sum += src[row + Math.min(w - 1, x + r + 1)] - src[row + Math.max(0, x - r)];
    }
  }
  const sums = new Float32Array(w);
  for (let i = -r; i <= r; i++) {
    const row = Math.min(h - 1, Math.max(0, i)) * w;
    for (let x = 0; x < w; x++) sums[x] += tmp[row + x];
  }
  for (let y = 0; y < h; y++) {
    const add = Math.min(h - 1, y + r + 1) * w;
    const del = Math.max(0, y - r) * w;
    for (let x = 0; x < w; x++) {
      out[y * w + x] = sums[x] / n;
      sums[x] += tmp[add + x] - tmp[del + x];
    }
  }
  return out;
}

function applyFilter(img, filter) {
  if (filter === 'original') return;
  const { data, width, height } = img;
  const paper = estimatePaper(img);
  const lum = new Float32Array(width * height);

  // 1. Schatten und Farbstich entfernen: Papier wird überall gleich weiß
  for (let y = 0, p = 0, i = 0; y < height; y++) {
    const gy = Math.min(paper.h - 1.001, Math.max(0, (y + 0.5) / CELL - 0.5));
    const y0 = gy | 0;
    const ty = gy - y0;
    for (let x = 0; x < width; x++, p += 4, i++) {
      const gx = Math.min(paper.w - 1.001, Math.max(0, (x + 0.5) / CELL - 0.5));
      const x0 = gx | 0;
      const tx = gx - x0;
      const q = (y0 * paper.w + x0) * 3;
      const r = q + paper.w * 3;
      for (let ch = 0; ch < 3; ch++) {
        const t0 = paper.data[q + ch] * (1 - tx) + paper.data[q + 3 + ch] * tx;
        const t1 = paper.data[r + ch] * (1 - tx) + paper.data[r + 3 + ch] * tx;
        data[p + ch] = (data[p + ch] / Math.max(40, t0 * (1 - ty) + t1 * ty)) * 235;
      }
      lum[i] = data[p] * 0.3 + data[p + 1] * 0.59 + data[p + 2] * 0.11;
    }
  }

  // 2. Rauschen glätten, 3. Schrift nachschärfen, 4. Schwarz- und Weißpunkt setzen
  const smooth = boxBlur(lum, width, height, 1);
  const wide = boxBlur(smooth, width, height, Math.max(3, Math.round(Math.max(width, height) / 600)));
  const [lo, hi] = filter === 'bw' ? [135, 185] : [38, 216];
  const amount = filter === 'bw' ? 1 : 0.7;
  for (let i = 0, p = 0; i < lum.length; i++, p += 4) {
    const target = ((smooth[i] + (smooth[i] - wide[i]) * amount - lo) / (hi - lo)) * 255;
    if (filter === 'color') {
      // Farben bleiben erhalten: nur die Helligkeit verschieben
      const gain = 255 / (hi - lo);
      for (let ch = 0; ch < 3; ch++) data[p + ch] = target + (data[p + ch] - lum[i]) * gain;
    } else {
      data[p] = data[p + 1] = data[p + 2] = target;
    }
  }
}

self.onmessage = ({ data: { id, src, corners, filter } }) => {
  try {
    const img = warp(src, corners);
    applyFilter(img, filter);
    self.postMessage({ id, img }, [img.data.buffer]);
  } catch (e) {
    self.postMessage({ id, error: String(e?.message || e) });
  }
};

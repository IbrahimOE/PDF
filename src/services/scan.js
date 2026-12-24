// Dokumenten-Scanner: Blatt erkennen, entzerren, aufhellen und als PDF speichern.
// Läuft komplett im Browser, ohne Zusatzbibliothek und ohne Server.

export const FILTERS = ['color', 'gray', 'bw', 'original'];

const MAX_SOURCE_SIDE = 2800; // Fotos werden für Smartphones auf diese Kante begrenzt
const MAX_RESULT_SIDE = 2200; // entspricht rund 190 dpi bei A4
const DETECT_SIDE = 200;
const A4_RATIO = 297 / 210;

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

/** Ganzes Bild als Auswahl (wenn kein Blatt erkannt wurde). */
export const fullCorners = (w, h) => [
  { x: 0, y: 0 },
  { x: w, y: 0 },
  { x: w, y: h },
  { x: 0, y: h },
];

function quadArea(q) {
  let sum = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    sum += a.x * b.y - b.x * a.y;
  }
  return sum / 2;
}

/** Prüft, ob vier Ecken (im Uhrzeigersinn) ein brauchbares, konvexes Viereck bilden. */
export function isValidQuad(q) {
  for (let i = 0; i < 4; i++) {
    const [a, b, c] = [q[i], q[(i + 1) % 4], q[(i + 2) % 4]];
    if ((b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x) <= 0) return false;
  }
  return true;
}

// ---------- Blatt erkennen ----------

/**
 * Wie deutlich hebt sich das Viereck von der Umgebung ab? Vergleicht entlang jeder Kante innen und
 * außen (relativ, damit Schatten nicht stören) und wertet die schwächste Kante am stärksten.
 */
function edgeContrast(lum, w, h, quad) {
  const at = (x, y) => {
    const xi = Math.round(x);
    const yi = Math.round(y);
    return xi < 0 || yi < 0 || xi >= w || yi >= h ? null : lum[yi * w + xi];
  };
  const sides = quad.map((a, i) => {
    const b = quad[(i + 1) % 4];
    const len = dist(a, b);
    const nx = ((b.y - a.y) / len) * 3; // zeigt nach außen (Ecken im Uhrzeigersinn)
    const ny = ((a.x - b.x) / len) * 3;
    let sum = 0;
    for (let k = 1; k < 20; k++) {
      const x = a.x + ((b.x - a.x) * k) / 20;
      const y = a.y + ((b.y - a.y) * k) / 20;
      const inside = at(x - nx, y - ny);
      const outside = at(x + nx, y + ny);
      if (inside && outside !== null) sum += Math.max(0, Math.min(1, (inside - outside) / inside / 0.3));
    }
    return sum / 19;
  });
  return (Math.min(...sides) + sides.reduce((s, v) => s + v, 0) / 4) / 2;
}

const detectCanvas = document.createElement('canvas');

/**
 * Sucht ein helles Blatt auf dunklerem Untergrund. Dazu wird das verkleinerte Bild mit mehreren
 * Helligkeitsschwellen geprüft und die große Fläche gewählt, die am ehesten ein Viereck ist.
 * @param {CanvasImageSource} source
 * @returns {Array<{x: number, y: number}> | null} Ecken (oben links, im Uhrzeigersinn) in Pixeln der Quelle
 */
export function detectCorners(source, width, height) {
  const scale = DETECT_SIDE / Math.max(width, height);
  const w = Math.max(8, Math.round(width * scale));
  const h = Math.max(8, Math.round(height * scale));
  detectCanvas.width = w;
  detectCanvas.height = h;
  const ctx = detectCanvas.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, w, h);
  const { data } = ctx.getImageData(0, 0, w, h);
  const lum = new Uint8Array(w * h);
  let min = 255;
  let max = 0;
  for (let i = 0; i < lum.length; i++) {
    // Dunkelster Farbkanal: Papier ist neutral und bleibt hell, Holz oder Stoff wird dunkel.
    const v = Math.min(data[i * 4], data[i * 4 + 1], data[i * 4 + 2]);
    lum[i] = v;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (max - min < 40) return null;

  let best = null;
  const label = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  for (let step = 3; step <= 17; step++) {
    const threshold = min + ((max - min) * step) / 20;
    label.fill(0);
    for (let start = 0; start < lum.length; start++) {
      if (label[start] || lum[start] < threshold) continue;
      // Zusammenhängende helle Fläche samt Extrempunkten in acht Richtungen
      let top = 0;
      let count = 0;
      const ext = new Float64Array(8).fill(-Infinity);
      const at = new Int32Array(8);
      stack[top++] = start;
      label[start] = 1;
      while (top) {
        const p = stack[--top];
        const x = p % w;
        const y = (p - x) / w;
        count++;
        const dirs = [-x - y, x - y, x + y, y - x, -y, x, y, -x];
        for (let d = 0; d < 8; d++) {
          if (dirs[d] > ext[d]) {
            ext[d] = dirs[d];
            at[d] = p;
          }
        }
        if (x > 0 && !label[p - 1] && lum[p - 1] >= threshold) (label[p - 1] = 1), (stack[top++] = p - 1);
        if (x < w - 1 && !label[p + 1] && lum[p + 1] >= threshold) (label[p + 1] = 1), (stack[top++] = p + 1);
        if (y > 0 && !label[p - w] && lum[p - w] >= threshold) (label[p - w] = 1), (stack[top++] = p - w);
        if (y < h - 1 && !label[p + w] && lum[p + w] >= threshold) (label[p + w] = 1), (stack[top++] = p + w);
      }
      if (count < w * h * 0.1) continue;
      // Diagonale Extrempunkte passen für gerade, achsenparallele für stark gedrehte Blätter
      for (const offset of [0, 4]) {
        const quad = [0, 1, 2, 3].map((i) => {
          const p = at[offset + i];
          return { x: p % w, y: Math.floor(p / w) };
        });
        if (!isValidQuad(quad)) continue;
        const area = quadArea(quad);
        const share = area / (w * h);
        if (share < 0.12 || share > 0.96) continue;
        const fit = Math.min(count / area, area / count);
        if (fit < 0.8) continue;
        const contrast = edgeContrast(lum, w, h, quad);
        if (contrast < 0.3) continue;
        const score = fit * contrast * (0.6 + 0.4 * share);
        if (!best || score > best.score) best = { score, quad };
      }
    }
  }
  if (!best) return null;
  // Minimal nach innen rücken, damit kein Streifen vom Untergrund am Rand stehen bleibt
  const cx = best.quad.reduce((s, p) => s + p.x, 0) / 4;
  const cy = best.quad.reduce((s, p) => s + p.y, 0) / 4;
  const inset = (v, c) => c + (v - c) * 0.99;
  return best.quad.map((p) => ({
    x: Math.min(width, ((inset(p.x, cx) + 0.5) * width) / w),
    y: Math.min(height, ((inset(p.y, cy) + 0.5) * height) / h),
  }));
}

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

/** Schätzt die Papierhelligkeit je Bildbereich, damit Schatten und Farbstich verschwinden. */
function estimatePaper(canvas) {
  const w = Math.max(2, Math.round(canvas.width / 24));
  const h = Math.max(2, Math.round(canvas.height / 24));
  const small = document.createElement('canvas');
  small.width = w;
  small.height = h;
  const ctx = small.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(canvas, 0, 0, w, h);
  const src = ctx.getImageData(0, 0, w, h).data;
  // Erst die hellste Umgebung (Text verschwindet), dann weichzeichnen
  const pass = (input, radius, pick) => {
    const out = new Float32Array(w * h * 3);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++)
        for (let ch = 0; ch < 3; ch++) {
          let max = 0;
          let sum = 0;
          let n = 0;
          for (let yy = Math.max(0, y - radius); yy <= Math.min(h - 1, y + radius); yy++)
            for (let xx = Math.max(0, x - radius); xx <= Math.min(w - 1, x + radius); xx++) {
              const v = input(yy * w + xx, ch);
              if (v > max) max = v;
              sum += v;
              n++;
            }
          out[(y * w + x) * 3 + ch] = pick === 'max' ? max : sum / n;
        }
    return out;
  };
  const bright = pass((i, ch) => src[i * 4 + ch], 2, 'max');
  return { w, h, data: pass((i, ch) => bright[i * 3 + ch], 2, 'mean') };
}

function applyFilter(canvas, filter) {
  if (filter === 'original') return;
  const paper = estimatePaper(canvas);
  const ctx = canvas.getContext('2d');
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const { data, width, height } = img;
  // Schwarz-/Weißpunkt: Schwarzweiß trennt hart, die anderen Filter behalten Zwischentöne
  const [lo, hi] = filter === 'bw' ? [0.6, 0.76] : [0.12, 0.92];
  const px = [0, 0, 0];
  for (let y = 0, p = 0; y < height; y++) {
    const gy = Math.min(paper.h - 1.001, Math.max(0, ((y + 0.5) / height) * paper.h - 0.5));
    const y0 = gy | 0;
    const ty = gy - y0;
    for (let x = 0; x < width; x++, p += 4) {
      const gx = Math.min(paper.w - 1.001, Math.max(0, ((x + 0.5) / width) * paper.w - 0.5));
      const x0 = gx | 0;
      const tx = gx - x0;
      const q = (y0 * paper.w + x0) * 3;
      const r = q + paper.w * 3;
      for (let ch = 0; ch < 3; ch++) {
        const t0 = paper.data[q + ch] * (1 - tx) + paper.data[q + 3 + ch] * tx;
        const t1 = paper.data[r + ch] * (1 - tx) + paper.data[r + 3 + ch] * tx;
        px[ch] = data[p + ch] / Math.max(60, t0 * (1 - ty) + t1 * ty);
      }
      if (filter !== 'color') px[0] = px[1] = px[2] = px[0] * 0.3 + px[1] * 0.59 + px[2] * 0.11;
      for (let ch = 0; ch < 3; ch++) data[p + ch] = ((px[ch] - lo) / (hi - lo)) * 255;
    }
  }
  ctx.putImageData(img, 0, 0);
}

// ---------- Seiten ----------

const toJpeg = (canvas, quality) =>
  new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('jpeg'))), 'image/jpeg', quality)
  );

/** Übernimmt ein Foto (Kamerabild oder Datei) und schlägt die Ecken des Blatts vor. */
export async function readPhoto(source, width, height) {
  const scale = Math.min(1, MAX_SOURCE_SIDE / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  const corners = detectCorners(canvas, canvas.width, canvas.height);
  return {
    photo: await toJpeg(canvas, 0.93),
    width: canvas.width,
    height: canvas.height,
    corners: corners || fullCorners(canvas.width, canvas.height),
    detected: !!corners,
  };
}

/** Rechnet aus Foto, Ecken, Filter und Drehung die fertige Seite als JPEG. */
export async function renderScan({ photo, corners, filter, rotation }) {
  const bitmap = await createImageBitmap(photo);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  let ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close?.();
  const flat = warp(ctx.getImageData(0, 0, canvas.width, canvas.height), corners);
  canvas.width = flat.width;
  canvas.height = flat.height;
  ctx.putImageData(flat, 0, 0);
  applyFilter(canvas, filter);
  if (!rotation) return toJpeg(canvas, 0.85);

  const turned = document.createElement('canvas');
  const sideways = rotation % 180 !== 0;
  turned.width = sideways ? canvas.height : canvas.width;
  turned.height = sideways ? canvas.width : canvas.height;
  ctx = turned.getContext('2d');
  ctx.translate(turned.width / 2, turned.height / 2);
  ctx.rotate((rotation * Math.PI) / 180);
  ctx.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
  return toJpeg(turned, 0.85);
}

/** Baut aus den fertigen Seiten eine PDF (lange Kante so lang wie A4). */
export async function buildScanPdf(jpegs, title) {
  const { PDFDocument } = await import('pdf-lib');
  const doc = await PDFDocument.create();
  for (const jpeg of jpegs) {
    const image = await doc.embedJpg(await jpeg.arrayBuffer());
    const scale = 841.89 / Math.max(image.width, image.height);
    const size = [image.width * scale, image.height * scale];
    doc.addPage(size).drawImage(image, { x: 0, y: 0, width: size[0], height: size[1] });
  }
  doc.setTitle(title);
  doc.setProducer('PDF Atelier');
  doc.setCreator('PDF Atelier');
  return doc.save();
}

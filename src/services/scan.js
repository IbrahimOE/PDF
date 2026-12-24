// Dokumenten-Scanner: Blatt erkennen, entzerren, aufhellen und als PDF speichern.
// Läuft komplett im Browser, ohne Zusatzbibliothek und ohne Server.

export const FILTERS = ['color', 'gray', 'bw', 'original'];

const MAX_SOURCE_SIDE = 4000; // 12-Megapixel-Fotos bleiben unverkleinert, mehr verkraftet Safari nicht
const DETECT_SIDE = 200;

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

// ---------- Seiten ----------

/** Öffnet ein Foto. Safari kann manche Formate (HEIC) und Größen nur über ein <img> lesen. */
export async function openPhoto(blob) {
  try {
    const bitmap = await createImageBitmap(blob);
    if (bitmap.width && bitmap.height) return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close?.() };
  } catch (e) {
    console.warn('createImageBitmap', e);
  }
  const url = URL.createObjectURL(blob);
  const img = new Image();
  try {
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error(`image ${blob.type || '?'} ${blob.size}`));
      img.src = url;
    });
  } catch (e) {
    URL.revokeObjectURL(url);
    throw e;
  }
  return { source: img, width: img.naturalWidth, height: img.naturalHeight, close: () => URL.revokeObjectURL(url) };
}

let worker = null;
let nextId = 0;
const waiting = new Map();

/** Entzerrt und filtert im Hintergrund-Thread. */
function computePage(src, corners, filter) {
  if (!worker) {
    worker = new Worker(new URL('./scan-worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }) => {
      const job = waiting.get(data.id);
      waiting.delete(data.id);
      if (data.error) job?.reject(new Error(data.error));
      else job?.resolve(data.img);
    };
    worker.onerror = (e) => {
      waiting.forEach((job) => job.reject(new Error(e.message || 'scan worker')));
      waiting.clear();
      worker.terminate();
      worker = null;
    };
  }
  return new Promise((resolve, reject) => {
    const id = nextId++;
    waiting.set(id, { resolve, reject });
    worker.postMessage({ id, src, corners, filter }, [src.data.buffer]);
  });
}

const toJpeg = (canvas, quality) =>
  new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('jpeg'))), 'image/jpeg', quality)
  );

/** Gibt den Bildspeicher sofort frei (Safari auf iPhone/iPad ist hier knapp). */
function release(canvas) {
  canvas.width = canvas.height = 0;
}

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
  const result = {
    photo: await toJpeg(canvas, 0.95),
    width: canvas.width,
    height: canvas.height,
    corners: corners || fullCorners(canvas.width, canvas.height),
    detected: !!corners,
  };
  release(canvas);
  return result;
}

/** Rechnet aus Foto, Ecken, Filter und Drehung die fertige Seite als JPEG. */
export async function renderScan({ photo, corners, filter, rotation }) {
  const image = await openPhoto(photo);
  const canvas = document.createElement('canvas');
  canvas.width = image.width;
  canvas.height = image.height;
  let ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(image.source, 0, 0);
  image.close();
  const src = ctx.getImageData(0, 0, canvas.width, canvas.height);
  release(canvas);
  const flat = await computePage(src, corners, filter);
  canvas.width = flat.width;
  canvas.height = flat.height;
  ctx.putImageData(flat, 0, 0);
  if (!rotation) {
    const blob = await toJpeg(canvas, 0.88);
    release(canvas);
    return blob;
  }

  const turned = document.createElement('canvas');
  const sideways = rotation % 180 !== 0;
  turned.width = sideways ? canvas.height : canvas.width;
  turned.height = sideways ? canvas.width : canvas.height;
  ctx = turned.getContext('2d');
  ctx.translate(turned.width / 2, turned.height / 2);
  ctx.rotate((rotation * Math.PI) / 180);
  ctx.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
  release(canvas);
  const blob = await toJpeg(turned, 0.88);
  release(turned);
  return blob;
}

/**
 * Baut aus den fertigen Seiten eine PDF (lange Kante so lang wie A4).
 * Erkannter Text wird unsichtbar über das Bild gelegt: Die PDF ist damit überall durchsuchbar.
 * @param {Array<{ blob: Blob, text?: { lines: Array } }>} pages
 */
export async function buildScanPdf(pages, title) {
  const pdf = await import('pdf-lib');
  const doc = await pdf.PDFDocument.create();
  const font = await doc.embedFont(pdf.StandardFonts.Helvetica);
  const known = new Set(font.getCharacterSet());
  for (const { blob, text } of pages) {
    const image = await doc.embedJpg(await blob.arrayBuffer());
    const scale = 841.89 / Math.max(image.width, image.height);
    const size = [image.width * scale, image.height * scale];
    const page = doc.addPage(size);
    page.drawImage(image, { x: 0, y: 0, width: size[0], height: size[1] });
    if (!text?.lines.length) continue;

    const key = page.node.newFontDictionary('Scan', font.ref);
    const ops = [pdf.pushGraphicsState(), pdf.beginText(), pdf.setTextRenderingMode(pdf.TextRenderingMode.Invisible)];
    for (const line of text.lines) {
      const fontSize = Math.max(4, Math.round(line.size * scale * 2) / 2);
      ops.push(pdf.setFontAndSize(key, fontSize));
      for (const word of line.words) {
        const str = [...word.text].filter((c) => known.has(c.codePointAt(0))).join('');
        if (!str) continue;
        const natural = font.widthOfTextAtSize(str, fontSize);
        ops.push(
          pdf.setCharacterSqueeze(Math.max(1, (((word.x1 - word.x0) * scale) / natural) * 100)),
          pdf.setTextMatrix(1, 0, 0, 1, word.x0 * scale, size[1] - line.baseline * scale),
          pdf.showText(font.encodeText(`${str} `)) // Leerzeichen, damit Wörter beim Kopieren getrennt bleiben
        );
      }
    }
    ops.push(pdf.endText(), pdf.popGraphicsState());
    page.pushOperators(...ops);
  }
  doc.setTitle(title);
  doc.setProducer('PDF Atelier');
  doc.setCreator('PDF Atelier');
  return doc.save();
}

// Dateien verkleinern, komplett im Browser (kostenlos, ohne Server).
//
// PDF: Es werden nur die eingebetteten Bilder neu komprimiert und unbenutzte Objekte entfernt.
// Text, Links, Formulare und Vektorgrafiken bleiben erhalten (die Seiten werden nicht zu Bildern).
// Word/PowerPoint/Excel: Die Dateien sind ZIP-Archive, verkleinert werden die Bilder darin.
import { openPdf, PdfError } from './pdf.js';

export const LEVELS = ['light', 'medium', 'strong'];

// quality: JPEG/WEBP-Qualität · dpi: Obergrenze für Bilder in PDFs ·
// photo/office: längste Kante in Pixeln · colors: Farben für PNG (0 = verlustfrei)
const SETTINGS = {
  light: { quality: 0.82, dpi: 200, photo: Infinity, office: 2560, colors: 0 },
  medium: { quality: 0.7, dpi: 150, photo: Infinity, office: 1920, colors: 256 },
  strong: { quality: 0.5, dpi: 96, photo: 2000, office: 1280, colors: 128 },
};

const MIME = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
};

export const COMPRESS_ACCEPT = '.pdf,.docx,.pptx,.xlsx,.jpg,.jpeg,.png,.webp';

// Größere Canvas-Flächen bleiben auf iPhones leer.
const MAX_CANVAS_AREA = 16_000_000;
const MAX_SOURCE_AREA = 80_000_000;

/** Liefert 'pdf' | 'docx' | 'pptx' | 'xlsx' | 'jpg' | 'png' | 'webp' oder null. */
export function compressKind(file) {
  const ext = (file.name || '').match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase();
  if (ext === 'jpeg') return 'jpg';
  if (ext && MIME[ext]) return ext;
  return Object.keys(MIME).find((k) => MIME[k] === file.type) || null;
}

const yieldToUi = () => new Promise((r) => setTimeout(r));

// ---------- Bilder ----------

const isJpeg = (b) => b[0] === 0xff && b[1] === 0xd8;
const isPng = (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;

function hasAscii(bytes, text, limit = bytes.length) {
  const end = Math.min(limit, bytes.length) - text.length;
  outer: for (let i = 0; i <= end; i++) {
    for (let k = 0; k < text.length; k++) if (bytes[i + k] !== text.charCodeAt(k)) continue outer;
    return true;
  }
  return false;
}

/** Animierte Bilder würden beim Neuzeichnen alle Bilder bis auf das erste verlieren. */
const isAnimated = (bytes, kind) =>
  (kind === 'webp' && hasAscii(bytes, 'ANIM', 4096)) || (kind === 'png' && hasAscii(bytes, 'acTL', 65536));

/** Zeichnet ein Bild auf eine Canvas, falls nötig verkleinert auf maxSide. */
function drawScaled(bitmap, maxSide) {
  const { width, height } = bitmap;
  const scale = Math.min(1, maxSide / Math.max(width, height), Math.sqrt(MAX_CANVAS_AREA / (width * height)));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  return canvas;
}

async function encodeCanvas(canvas, mime, quality) {
  const blob = await new Promise((r) => canvas.toBlob(r, mime, quality));
  // Manche Browser können kein WEBP schreiben und liefern stattdessen PNG.
  if (!blob || blob.type !== mime) return null;
  return new Uint8Array(await blob.arrayBuffer());
}

async function recompressImage(bytes, kind, { quality, colors }, maxSide) {
  if (isAnimated(bytes, kind)) return null;
  const canvas = drawScaled(await createImageBitmap(new Blob([bytes], { type: MIME[kind] })), maxSide);
  if (kind !== 'png') return encodeCanvas(canvas, MIME[kind], quality);
  const { default: UPNG } = await import('upng-js');
  const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
  return new Uint8Array(UPNG.encode([data.buffer], canvas.width, canvas.height, colors));
}

// ---------- JPEG-Struktur ----------

/**
 * Entfernt EXIF- und ICC-Blöcke und liest die Anzahl der Farbkanäle.
 * PDF und Office ignorieren diese Angaben, der Browser würde das Bild dagegen drehen oder umfärben.
 */
function inspectJpeg(bytes) {
  const keep = [bytes.subarray(0, 2)];
  let components = 0;
  let pos = 2;
  while (pos + 4 <= bytes.length && bytes[pos] === 0xff) {
    const marker = bytes[pos + 1];
    if (marker === 0xff) {
      pos++;
      continue;
    }
    if (marker === 0xda) break;
    const end = pos + 2 + ((bytes[pos + 2] << 8) | bytes[pos + 3]);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) components = bytes[pos + 9];
    if (marker !== 0xe1 && marker !== 0xe2) keep.push(bytes.subarray(pos, end));
    pos = end;
  }
  keep.push(bytes.subarray(pos));
  return { components, blob: new Blob(keep, { type: 'image/jpeg' }) };
}

// ---------- PDF ----------

/** Macht die PNG-/TIFF-Vorhersage von Flate-Bildern rückgängig (8 Bit pro Kanal). */
function undoPredictor(data, predictor, width, height, channels) {
  const row = width * channels;
  if (predictor < 2) return data;
  if (predictor === 2) {
    const out = data.slice(0, row * height);
    for (let y = 0; y < height; y++)
      for (let x = channels; x < row; x++) out[y * row + x] += out[y * row + x - channels];
    return out;
  }
  if (data.length < (row + 1) * height) return null;
  const out = new Uint8Array(row * height);
  for (let y = 0; y < height; y++) {
    const type = data[y * (row + 1)];
    const src = y * (row + 1) + 1;
    const dst = y * row;
    for (let x = 0; x < row; x++) {
      const a = x >= channels ? out[dst + x - channels] : 0;
      const b = y ? out[dst + x - row] : 0;
      const c = y && x >= channels ? out[dst + x - row - channels] : 0;
      let add = 0;
      if (type === 1) add = a;
      else if (type === 2) add = b;
      else if (type === 3) add = (a + b) >> 1;
      else if (type === 4) {
        const pa = Math.abs(b - c);
        const pb = Math.abs(a - c);
        const pc = Math.abs(a + b - 2 * c);
        add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[dst + x] = data[src + x] + add;
    }
  }
  return out;
}

async function compressPdf(bytes, settings, onProgress) {
  const { PDFDocument, PDFName, PDFDict, PDFArray, PDFNumber, PDFRef, PDFRawStream, PDFStream, PDFBool, decodePDFRawStream } = await import('pdf-lib');
  const { unzlibSync, zlibSync } = await import('fflate');
  const N = (s) => PDFName.of(s);

  // Das Original mit pdf.js öffnen: erkennt Passwortschutz und defekte Dateien.
  const pageCount = await countPages(bytes);
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  if (doc.isEncrypted) throw Object.assign(new Error('encrypted'), { code: PdfError.ENCRYPTED });
  const { context } = doc;

  // Unbenutzte Objekte (z. B. alte Versionen nach dem Bearbeiten) entfernen
  const reachable = new Set();
  const stack = Object.values(context.trailerInfo).filter(Boolean);
  while (stack.length) {
    const obj = stack.pop();
    if (obj instanceof PDFRef) {
      if (reachable.has(obj)) continue;
      reachable.add(obj);
      const target = context.lookup(obj);
      if (target) stack.push(target);
    } else if (obj instanceof PDFArray) stack.push(...obj.asArray());
    else if (obj instanceof PDFDict) stack.push(...obj.values());
    else if (obj instanceof PDFStream) stack.push(obj.dict);
  }
  const masks = new Set();
  const streams = [];
  let signed = false;
  for (const [ref, obj] of context.enumerateIndirectObjects()) {
    if (!reachable.has(ref)) {
      context.delete(ref);
      continue;
    }
    if (obj instanceof PDFDict && obj.has(N('ByteRange'))) signed = true;
    if (!(obj instanceof PDFRawStream)) continue;
    for (const key of ['SMask', 'Mask']) if (obj.dict.get(N(key)) instanceof PDFRef) masks.add(obj.dict.get(N(key)));
    streams.push([ref, obj]);
  }

  // Kein Bild braucht mehr Pixel als die größte Seite in der Zielauflösung.
  const pageSide = Math.max(
    1,
    ...doc.getPages().map((p) => {
      const unit = p.node.lookup(N('UserUnit'));
      return Math.max(p.getWidth(), p.getHeight()) * (unit instanceof PDFNumber ? unit.asNumber() : 1);
    })
  );
  const maxSide = Math.ceil((pageSide / 72) * settings.dpi);

  const number = (dict, key) => {
    const v = dict.lookup(N(key));
    return v instanceof PDFNumber ? v.asNumber() : undefined;
  };
  const asList = (v) => (v instanceof PDFArray ? v.asArray().map((x) => context.lookup(x)) : v ? [v] : []);

  /** Anzahl der Farbkanäle für Grau und RGB, sonst 0 (CMYK, Paletten usw. bleiben unverändert). */
  function channelsOf(cs) {
    if (cs === N('DeviceRGB')) return 3;
    if (cs === N('DeviceGray')) return 1;
    if (!(cs instanceof PDFArray)) return 0;
    const type = cs.lookup(0);
    if (type === N('CalRGB')) return 3;
    if (type === N('CalGray')) return 1;
    if (type !== N('ICCBased')) return 0;
    const profile = cs.lookup(1);
    const n = profile instanceof PDFStream ? number(profile.dict, 'N') : 0;
    return n === 3 || n === 1 ? n : 0;
  }

  async function shrinkImage(ref, stream) {
    const { dict } = stream;
    const smask = dict.lookup(N('SMask'));
    if (masks.has(ref) || (smask instanceof PDFStream && smask.dict.has(N('Matte')))) return;
    const imageMask = dict.lookup(N('ImageMask'));
    if (imageMask instanceof PDFBool && imageMask.asBoolean()) return;
    if (dict.lookup(N('Mask')) instanceof PDFArray) return;
    const decode = dict.lookup(N('Decode'));
    if (decode instanceof PDFArray && decode.asArray().some((v, i) => context.lookup(v)?.asNumber?.() !== i % 2)) return;
    const width = number(dict, 'Width');
    const height = number(dict, 'Height');
    const channels = channelsOf(dict.lookup(N('ColorSpace')));
    if (!channels || !width || !height || width * height > MAX_SOURCE_AREA) return;

    const filters = asList(dict.lookup(N('Filter')));
    const parms = asList(dict.lookup(N('DecodeParms')));
    let data = stream.getContents();
    let bitmap;
    for (const [i, filter] of filters.entries()) {
      const parm = parms[i] instanceof PDFDict ? parms[i] : null;
      const last = i === filters.length - 1;
      if (filter === N('FlateDecode')) {
        data = unzlibSync(data);
        const predictor = (parm && number(parm, 'Predictor')) || 1;
        if (predictor > 1) {
          if (!last || number(parm, 'Columns') !== width || (number(parm, 'Colors') || 1) !== channels) return;
          if ((number(parm, 'BitsPerComponent') || 8) !== 8) return;
          data = undoPredictor(data, predictor, width, height, channels);
        }
      } else if (filter === N('DCTDecode') && last) {
        if (parm?.has(N('ColorTransform')) || !isJpeg(data)) return;
        const jpeg = inspectJpeg(data);
        if (jpeg.components !== channels) return;
        bitmap = await createImageBitmap(jpeg.blob);
      } else if (!parm && ['ASCII85Decode', 'ASCIIHexDecode', 'LZWDecode'].some((f) => filter === N(f))) {
        data = decodePDFRawStream(PDFRawStream.of(context.obj({ Filter: filter }), data)).decode();
      } else return;
    }
    if (!bitmap) {
      if (number(dict, 'BitsPerComponent') !== 8 || !data || data.length < width * height * channels) return;
      const rgba = new Uint8ClampedArray(width * height * 4);
      for (let p = 0, s = 0; p < rgba.length; p += 4, s += channels) {
        rgba[p] = data[s];
        rgba[p + 1] = data[channels === 3 ? s + 1 : s];
        rgba[p + 2] = data[channels === 3 ? s + 2 : s];
        rgba[p + 3] = 255;
      }
      bitmap = await createImageBitmap(new ImageData(rgba, width, height));
    }

    const canvas = drawScaled(bitmap, maxSide);
    const out = await encodeCanvas(canvas, 'image/jpeg', settings.quality);
    if (!out || out.length >= stream.getContentsSize() * 0.95) return;
    dict.set(N('Width'), PDFNumber.of(canvas.width));
    dict.set(N('Height'), PDFNumber.of(canvas.height));
    dict.set(N('BitsPerComponent'), PDFNumber.of(8));
    dict.set(N('Filter'), N('DCTDecode'));
    dict.delete(N('DecodeParms'));
    dict.delete(N('Decode'));
    // Die Canvas schreibt immer drei Kanäle, ein Grau-Farbraum würde nicht mehr passen.
    if (channels === 1) dict.set(N('ColorSpace'), N('DeviceRGB'));
    context.assign(ref, PDFRawStream.of(dict, out));
  }

  for (const [i, [ref, stream]] of streams.entries()) {
    const { dict } = stream;
    if (dict.lookup(N('Subtype')) === N('Image')) {
      try {
        await shrinkImage(ref, stream);
      } catch (e) {
        console.warn('Bild bleibt unverändert', e); // z. B. beschädigte Bilddaten
      }
      await yieldToUi();
    } else if (!dict.has(N('Filter')) && dict.lookup(N('Type')) !== N('Metadata')) {
      const packed = zlibSync(stream.getContents(), { level: 9 });
      if (packed.length < stream.getContentsSize()) {
        dict.set(N('Filter'), N('FlateDecode'));
        context.assign(ref, PDFRawStream.of(dict, packed));
      }
    }
    onProgress?.(i + 1, streams.length);
  }

  const out = await doc.save({ updateFieldAppearances: false });
  if ((await countPages(out)) !== pageCount) throw new Error('page count changed');
  return { bytes: out, signed };
}

async function countPages(bytes) {
  const pdf = await openPdf(bytes.slice()); // pdf.js übernimmt den Speicher, daher eine Kopie
  const n = pdf.numPages;
  await pdf.loadingTask.destroy();
  return n;
}

// ---------- Word / PowerPoint / Excel ----------

async function compressOffice(bytes, settings, onProgress) {
  const { unzipSync, zipSync } = await import('fflate');
  const entries = Object.entries(unzipSync(bytes));
  const out = {};
  let signed = false;
  for (const [i, [path, original]] of entries.entries()) {
    let data = original;
    if (path.startsWith('_xmlsignatures/')) signed = true;
    if (/\/media\/[^/]+\.(png|jpe?g)$/i.test(path)) {
      try {
        const kind = isPng(data) ? 'png' : isJpeg(data) ? 'jpg' : null;
        const source = kind === 'jpg' ? new Uint8Array(await inspectJpeg(data).blob.arrayBuffer()) : data;
        const small = kind && (await recompressImage(source, kind, settings, settings.office));
        if (small && small.length < data.length * 0.95) data = small;
      } catch (e) {
        console.warn('Bild bleibt unverändert', path, e);
      }
      await yieldToUi();
    }
    out[path] = data;
    onProgress?.(i + 1, entries.length);
  }
  return { bytes: zipSync(out, { level: 9 }), signed };
}

// ---------- Einstieg ----------

/**
 * Verkleinert eine Datei. Wird sie nicht kleiner, kommt das Original zurück (unchanged: true).
 * @returns {Promise<{ blob: Blob, before: number, after: number, unchanged: boolean, signed: boolean }>}
 */
export async function compressFile(file, level = 'medium', { onProgress } = {}) {
  const kind = compressKind(file);
  const settings = SETTINGS[level];
  if (!kind || !settings) throw new Error('unsupported');
  const input = new Uint8Array(await file.arrayBuffer());
  await yieldToUi();

  let result;
  if (kind === 'pdf') result = await compressPdf(input, settings, onProgress);
  else if (['docx', 'pptx', 'xlsx'].includes(kind)) result = await compressOffice(input, settings, onProgress);
  else result = { bytes: await recompressImage(input, kind, settings, settings.photo), signed: false };

  const { bytes, signed } = result;
  if (!bytes || bytes.length >= input.length * 0.99) {
    return { blob: file, before: input.length, after: input.length, unchanged: true, signed: false };
  }
  return { blob: new Blob([bytes], { type: MIME[kind] }), before: input.length, after: bytes.length, unchanged: false, signed };
}

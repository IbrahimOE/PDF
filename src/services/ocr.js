// Texterkennung (OCR) für eingescannte Seiten ohne Textebene – kostenlos mit Tesseract.js.
// Engine und Sprachdaten (Deutsch + Französisch) liefert die App selbst aus (public/ocr),
// sie werden erst beim ersten Gebrauch geladen und danach offline zwischengespeichert.
import { renderPageImage } from './pdf.js';

let workerPromise = null;

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('OCR timeout')), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

async function getWorker() {
  if (!workerPromise) {
    workerPromise = (async () => {
      const { createWorker } = await import('tesseract.js');
      const base = new URL('/ocr/', window.location.origin).href;
      let failed;
      const failure = new Promise((_, reject) => (failed = reject));
      const worker = createWorker(['deu', 'fra'], 1, {
        workerPath: `${base}worker.min.js`,
        corePath: `${base}core`,
        langPath: `${base}lang`,
        workerBlobURL: false,
        errorHandler: (e) => failed(e instanceof Error ? e : new Error(String(e))),
      });
      // Ein Worker, der nicht lädt (z. B. offline beim ersten Mal), meldet sich sonst nie zurück.
      const ready = await withTimeout(Promise.race([worker, failure]), 90_000);
      // Seitenaufbau automatisch erkennen (Voreinstellung wäre „ein einziger Textblock“)
      await ready.setParameters({ tessedit_pageseg_mode: '3' });
      return ready;
    })();
    workerPromise.catch(() => (workerPromise = null));
  }
  return workerPromise;
}

function headingFromBlocks(blocks, fallbackText) {
  const lines = [];
  for (const b of blocks || []) {
    for (const p of b.paragraphs || []) {
      for (const l of p.lines || []) {
        const text = (l.text || '').replace(/\s+/g, ' ').trim();
        if (text && /[\p{L}\p{N}]/u.test(text) && l.confidence > 40) {
          lines.push({ text, height: l.bbox.y1 - l.bbox.y0, top: l.bbox.y0 });
        }
      }
    }
  }
  if (!lines.length) return (fallbackText || '').split('\n').find((s) => s.trim())?.trim().slice(0, 90) || '';
  lines.sort((a, b) => a.top - b.top);
  const heights = lines.map((l) => l.height).sort((a, b) => a - b);
  const median = heights[Math.floor(heights.length / 2)];
  const max = Math.max(...lines.map((l) => l.height));
  if (max > median * 1.2) return lines.find((l) => l.height >= max * 0.9).text.slice(0, 160);
  return lines[0].text.length <= 90 ? lines[0].text : '';
}

async function recognize(image, output) {
  const worker = await getWorker();
  try {
    return (await withTimeout(worker.recognize(image, {}, output), 180_000)).data;
  } catch (e) {
    terminateOcr();
    throw e;
  }
}

/** Erkennt den Text einer Seite. */
export async function recognizePage(fileId, index) {
  const canvas = await renderPageImage(fileId, index, 2200);
  const data = await recognize(canvas, { text: true, blocks: true });
  const text = (data.text || '').replace(/[ \t]+/g, ' ').trim();
  return { text, heading: headingFromBlocks(data.blocks, text) };
}

/**
 * Beurteilt, ob die Seite richtig herum liegt: Zeichen in glaubwürdigen, waagerechten Wörtern (score)
 * und deren Anteil am gesamten Text (share). Verdrehte Seiten liefern fast nur Buchstabensalat.
 */
function rate(lines) {
  let good = 0;
  let all = 0;
  for (const { words, horizontal } of lines)
    for (const w of words) {
      all += w.text.length;
      if (horizontal && w.confidence > 70 && /^\p{L}?[\p{Ll}\p{N}]{2,}[.,:;!?]?$/u.test(w.text)) good += w.text.length;
    }
  return { score: good, share: all ? good / all : 0 };
}

/**
 * Erkennt den Text eines Bilds mit den Positionen aller Wörter (für die Textebene der PDF).
 * @returns {Promise<{ lines: Array, score: number, share: number }>}
 */
export async function recognizeImage(image) {
  const { blocks } = await recognize(image, { text: false, blocks: true });
  const lines = [];
  for (const block of blocks || [])
    for (const par of block.paragraphs || [])
      for (const line of par.lines || []) {
        const words = (line.words || [])
          .filter((w) => w.confidence > 30 && w.text.trim())
          .map((w) => ({ text: w.text.trim(), x0: w.bbox.x0, x1: w.bbox.x1, confidence: w.confidence }));
        if (!words.length) continue;
        lines.push({
          words,
          horizontal: words.length < 2 || line.bbox.x1 - line.bbox.x0 > line.bbox.y1 - line.bbox.y0,
          size: line.rowAttributes?.rowHeight || line.bbox.y1 - line.bbox.y0,
          baseline: (line.baseline.y0 + line.baseline.y1) / 2,
        });
      }
  return { lines, ...rate(lines) };
}

export async function terminateOcr() {
  if (!workerPromise) return;
  const p = workerPromise;
  workerPromise = null;
  const w = await p.catch(() => null);
  await w?.terminate().catch(() => {});
}

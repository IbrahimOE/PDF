import Sortable from 'sortablejs';
import { h, icon, clear } from './dom.js';
import { t, tn } from '../i18n/index.js';
import * as actions from '../actions.js';
import { FILTERS, detectCorners, fullCorners, isValidQuad, readPhoto, renderScan, buildScanPdf } from '../services/scan.js';
import { downloadBytes } from '../services/share.js';
import { confirmDialog } from './modal.js';
import { toast } from './toast.js';

const SVG = 'http://www.w3.org/2000/svg';
const svg = (tag, attrs = {}) => {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
};
const points = (corners) => corners.map((c) => `${c.x},${c.y}`).join(' ');

function defaultName() {
  const d = new Date();
  const two = (n) => String(n).padStart(2, '0');
  return `Scan_${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}
const cleanName = (name) =>
  name.trim().replace(/\.pdf$/i, '').replace(/[\\/:*?"<>|]+/g, '-').trim().slice(0, 120) || defaultName();

let closeCurrent = null;
let lastFilter = 'color';

/** Schließt einen offenen Scanner ohne Nachfrage (z. B. beim Abmelden). */
export const closeScanner = () => closeCurrent?.();

/** Öffnet den Dokumenten-Scanner (Kamera → Seiten bearbeiten → benennen → speichern). */
export function openScanner() {
  if (closeCurrent) return;
  const previousFocus = document.activeElement;
  const pages = []; // { id, photo, width, height, corners, filter, rotation, blob, url, ready }
  let current = null;
  let name = defaultName();
  let ocr = true;
  let view = null; // 'camera' | 'review' | 'crop'
  let closed = false;
  let saving = false;
  let sortable = null;
  let leaveView = () => {};

  const stage = h('div.scanner-main');
  const root = h('div.scanner', { role: 'dialog', 'aria-modal': 'true', 'aria-label': t('scan.title') }, stage);

  const fileInput = (id, extra) =>
    h('input', {
      type: 'file',
      id,
      accept: 'image/*',
      hidden: true,
      ...extra,
      onchange: async (e) => {
        const files = [...e.target.files];
        e.target.value = '';
        await addPhotos(files);
      },
    });
  const gallery = fileInput('scan-gallery', { multiple: true });
  const nativeCamera = fileInput('scan-native', { capture: 'environment' });
  root.append(gallery, nativeCamera);

  // ---------- Seiten ----------

  function process(page) {
    const version = (page.version = (page.version || 0) + 1);
    page.ready = renderScan(page).then((blob) => {
      if (page.version !== version || closed) return;
      if (page.url) URL.revokeObjectURL(page.url);
      page.blob = blob;
      page.url = URL.createObjectURL(blob);
      if (view === 'review') renderReviewImages();
    });
    page.ready.catch((e) => {
      console.error(e);
      if (!closed) toast(t('scan.photoFailed'), 'error');
    });
    return page.ready;
  }

  async function addPage(source, width, height) {
    const photo = await readPhoto(source, width, height);
    if (closed) return null;
    const page = { id: `p${Math.random().toString(36).slice(2)}`, ...photo, filter: lastFilter, rotation: 0 };
    pages.push(page);
    current = page;
    await process(page).catch(() => pages.splice(pages.indexOf(page), 1));
    if (!pages.includes(page)) current = pages.at(-1) || null;
    return page;
  }

  async function addPhotos(files) {
    let added = 0;
    for (const file of files) {
      try {
        const bitmap = await createImageBitmap(file);
        await addPage(bitmap, bitmap.width, bitmap.height);
        bitmap.close?.();
        added++;
      } catch (e) {
        console.error(e);
        toast(t('library.broken', { name: file.name }), 'error');
      }
    }
    if (added && pages.length && !closed) show('review');
  }

  function show(next) {
    if (closed) return;
    leaveView();
    leaveView = () => {};
    sortable?.destroy();
    sortable = null;
    view = next;
    root.dataset.view = next;
    clear(stage);
    ({ camera: showCamera, review: showReview, crop: showCrop })[next]();
  }

  // ---------- Kamera ----------

  function showCamera() {
    const video = h('video', { muted: true, autoplay: true });
    video.setAttribute('playsinline', '');
    const outline = svg('polygon', { class: 'scan-outline' });
    const overlay = svg('svg', { class: 'scan-overlay', 'aria-hidden': 'true' });
    overlay.append(outline);
    const hint = h('p.scan-hint', { 'aria-live': 'polite' }, t('scan.starting'));
    const flash = h('div.scan-flash', { 'aria-hidden': 'true' });
    const shutter = h('button.scan-shutter', { type: 'button', id: 'scan-shutter', 'aria-label': t('scan.capture'), disabled: true, onclick: capture });
    const torch = h('button.icon-btn.on-dark', { type: 'button', hidden: true, 'aria-label': t('scan.torch'), title: t('scan.torch'), 'aria-pressed': 'false', onclick: toggleTorch }, icon('torch', 22));
    const doneSlot = h('div.scan-done');
    const frame = h('div.scan-frame', {}, video, overlay, hint, flash);

    let stream = null;
    let timer = null;
    let left = false;
    let busy = false;
    let torchOn = false;

    stage.append(
      h(
        'div.scan-bar',
        {},
        h('button.icon-btn.on-dark', { type: 'button', 'aria-label': t('common.close'), onclick: requestClose }, icon('x', 22)),
        h('strong', {}, t('scan.title')),
        torch
      ),
      frame,
      h(
        'div.scan-controls',
        {},
        h('button.scan-side-btn', { type: 'button', onclick: () => gallery.click() }, icon('image', 24), h('span', {}, t('scan.gallery'))),
        shutter,
        doneSlot
      )
    );
    renderDone();
    start();
    document.addEventListener('visibilitychange', onVisible);
    leaveView = () => {
      left = true;
      document.removeEventListener('visibilitychange', onVisible);
      stop();
    };

    function renderDone() {
      clear(doneSlot);
      if (!pages.length) return;
      doneSlot.append(
        h(
          'button.scan-side-btn',
          { type: 'button', id: 'scan-done', onclick: () => show('review') },
          h('span.scan-stack', {}, pages.at(-1).url && h('img', { src: pages.at(-1).url, alt: '' }), h('b', {}, String(pages.length))),
          h('span', {}, t('scan.next'))
        )
      );
    }

    function stop() {
      clearTimeout(timer);
      stream?.getTracks().forEach((track) => track.stop());
      stream = null;
    }

    async function start() {
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error('no camera api');
        const next = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 3840 }, height: { ideal: 2160 } },
        });
        if (left) {
          next.getTracks().forEach((track) => track.stop());
          return;
        }
        stream = next;
        video.srcObject = stream;
        await video.play();
        if (left) return;
        shutter.disabled = false;
        hint.textContent = t('scan.hint');
        torchOn = false;
        torch.hidden = !stream.getVideoTracks()[0].getCapabilities?.().torch;
        watch();
      } catch (e) {
        if (!left) showCameraError(e);
      }
    }

    function showCameraError(e) {
      console.warn('Kamera nicht verfügbar', e);
      stop();
      shutter.disabled = true;
      const denied = e?.name === 'NotAllowedError';
      clear(frame).append(
        h(
          'div.scan-error',
          {},
          icon('camera', 40),
          h('strong', {}, t(denied ? 'scan.deniedTitle' : 'scan.noCameraTitle')),
          h('p', {}, t(denied ? 'scan.deniedText' : 'scan.noCameraText')),
          h('button.btn.primary', { type: 'button', onclick: () => nativeCamera.click() }, icon('camera', 18), t('scan.takePhoto')),
          h('button.btn.secondary', { type: 'button', onclick: () => gallery.click() }, icon('image', 18), t('scan.choosePhotos'))
        )
      );
    }

    /** Zeigt laufend, welches Blatt gerade erkannt wird. */
    function watch() {
      if (left || !stream) return;
      if (!busy && video.videoWidth) {
        overlay.setAttribute('viewBox', `0 0 ${video.videoWidth} ${video.videoHeight}`);
        const corners = detectCorners(video, video.videoWidth, video.videoHeight);
        outline.setAttribute('points', corners ? points(corners) : '');
        hint.textContent = t(corners ? 'scan.found' : 'scan.hint');
      }
      timer = setTimeout(watch, 250);
    }

    // Beim Wechsel in eine andere App beendet das Smartphone die Kamera.
    function onVisible() {
      if (document.hidden) {
        shutter.disabled = true;
        stop();
      } else if (!stream && video.isConnected) start();
    }

    async function toggleTorch() {
      try {
        await stream.getVideoTracks()[0].applyConstraints({ advanced: [{ torch: !torchOn }] });
        torchOn = !torchOn;
        torch.setAttribute('aria-pressed', String(torchOn));
      } catch (e) {
        console.warn(e);
      }
    }

    async function capture() {
      if (busy || !video.videoWidth) return;
      busy = true;
      shutter.disabled = true;
      flash.classList.remove('on');
      void flash.offsetWidth;
      flash.classList.add('on');
      navigator.vibrate?.(30);
      try {
        await addPage(video, video.videoWidth, video.videoHeight);
      } catch (e) {
        console.error(e);
        toast(t('scan.photoFailed'), 'error');
      }
      busy = false;
      if (left) return;
      shutter.disabled = !stream;
      renderDone();
    }
  }

  // ---------- Bearbeiten ----------

  let preview;
  let strip;

  function renderReviewImages() {
    if (current?.url) {
      preview.src = current.url;
      preview.hidden = false;
    } else preview.hidden = true;
    for (const page of pages) {
      const img = strip.querySelector(`[data-id="${page.id}"] img`);
      if (img && page.url) img.src = page.url;
    }
  }

  function showReview() {
    if (!pages.includes(current)) current = pages[0];
    preview = h('img', { alt: t('scan.preview') });
    strip = h('div.scan-strip-pages');
    const position = h('span.muted.small');
    const filters = h('div.scan-filters', { role: 'radiogroup', 'aria-label': t('scan.filter') });
    const nameInput = h('input.input', {
      id: 'scan-name',
      type: 'text',
      value: name,
      maxLength: 120,
      autocomplete: 'off',
      spellcheck: false,
      oninput: (e) => (name = e.target.value),
      onfocus: (e) => e.target.select(),
      onkeydown: (e) => {
        if (e.key === 'Enter') finish('save');
      },
    });
    const saveBtn = h('button.btn.primary.lg', { type: 'button', id: 'scan-save', onclick: () => finish('save') }, icon('check', 20), t('scan.save'));
    const downloadBtn = h('button.btn.secondary.lg', { type: 'button', id: 'scan-download', onclick: () => finish('download') }, icon('download', 20), t('export.download'));
    const tool = (ic, label, fn, cls = '') =>
      h(`button.scan-tool${cls}`, { type: 'button', onclick: fn }, icon(ic, 20), h('span', {}, label));

    stage.append(
      h(
        'div.scan-bar.light',
        {},
        h('button.icon-btn.ghost', { type: 'button', 'aria-label': t('common.close'), onclick: requestClose }, icon('x', 22)),
        h('strong', {}, t('scan.reviewTitle')),
        position
      ),
      h(
        'div.scan-review',
        {},
        h('div.scan-preview', {}, preview),
        h(
          'div.scan-panel',
          {},
          h('div.scan-strip', {}, strip, h('button.scan-add', { type: 'button', id: 'scan-add', onclick: () => show('camera') }, icon('plus', 22), h('span', {}, t('scan.addPage')))),
          filters,
          h(
            'div.scan-tools',
            {},
            tool('crop', t('scan.crop'), () => show('crop')),
            tool('rotate', t('tray.rotate'), () => {
              current.rotation = (current.rotation + 90) % 360;
              process(current).catch(() => {});
            }),
            tool('trash', t('common.delete'), removeCurrent, '.danger-hover')
          ),
          h('label.field', { for: 'scan-name' }, h('span.field-label', {}, t('scan.name')), h('div.input-wrap.suffix', {}, nameInput, h('span.input-suffix', {}, '.pdf'))),
          h(
            'label.scan-ocr',
            {},
            h('input', { type: 'checkbox', checked: ocr, onchange: (e) => (ocr = e.target.checked) }),
            h('span', {}, h('strong', {}, t('library.ocr')), h('span.muted.small', {}, t('scan.ocrText')))
          ),
          h('div.scan-actions', {}, downloadBtn, saveBtn)
        )
      )
    );
    renderPages();

    sortable = Sortable.create(strip, {
      animation: 180,
      delay: 180,
      delayOnTouchOnly: true,
      onEnd: () => {
        const order = [...strip.children].map((el) => el.dataset.id);
        pages.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
        renderPages();
      },
    });

    function renderPages() {
      position.textContent = tn(pages.length, 'library.pages', 'library.page');
      clear(strip).append(
        ...pages.map((page, i) =>
          h(
            `button.scan-thumb${page === current ? '.active' : ''}`,
            {
              type: 'button',
              dataset: { id: page.id },
              'aria-label': t('viewer.page', { n: i + 1, total: pages.length }),
              'aria-current': page === current ? 'true' : null,
              onclick: () => {
                current = page;
                renderPages();
              },
            },
            h('img', { alt: '', draggable: false }),
            h('b', {}, String(i + 1))
          )
        )
      );
      clear(filters).append(
        ...FILTERS.map((f) =>
          h(
            'button.scan-filter',
            {
              type: 'button',
              role: 'radio',
              dataset: { filter: f },
              'aria-checked': String(current.filter === f),
              onclick: () => {
                if (current.filter === f) return;
                current.filter = lastFilter = f;
                renderPages();
                filters.querySelector(`[data-filter="${f}"]`).focus();
                process(current).catch(() => {});
              },
            },
            t(`scan.filter.${f}`)
          )
        )
      );
      renderReviewImages();
    }

    function removeCurrent() {
      const i = pages.indexOf(current);
      pages.splice(i, 1);
      if (current.url) URL.revokeObjectURL(current.url);
      current = pages[Math.min(i, pages.length - 1)] || null;
      if (current) renderPages();
      else show('camera');
    }

    async function finish(mode) {
      if (saving) return;
      saving = true;
      stage.inert = true;
      const btn = mode === 'save' ? saveBtn : downloadBtn;
      const label = [...btn.childNodes];
      btn.replaceChildren(h('span.spinner'), t('scan.saving'));
      try {
        await Promise.all(pages.map((p) => p.ready));
        const base = cleanName(name);
        const bytes = await buildScanPdf(pages.map((p) => p.blob), base);
        if (closed) return;
        if (mode === 'download') {
          downloadBytes(bytes, `${base}.pdf`);
          return;
        }
        const [file] = await actions.importFiles([new File([bytes], `${base}.pdf`, { type: 'application/pdf' })]);
        if (!file) return; // Fehlermeldung kam schon, die Seiten bleiben erhalten
        close();
        if (ocr) actions.runOcr(file.id);
      } catch (e) {
        console.error(e);
        toast(t('export.failed'), 'error');
      } finally {
        saving = false;
        stage.inert = false;
        btn.replaceChildren(...label);
      }
    }
  }

  // ---------- Zuschneiden ----------

  function showCrop() {
    const page = current;
    const { width, height } = page;
    let corners = page.corners.map((c) => ({ ...c }));
    const url = URL.createObjectURL(page.photo);
    const overlay = svg('svg', { class: 'scan-overlay', viewBox: `0 0 ${width} ${height}` });
    const outline = svg('polygon', { class: 'scan-outline' });
    overlay.append(outline);
    const handles = ['scan.cornerTl', 'scan.cornerTr', 'scan.cornerBr', 'scan.cornerBl'].map((key, i) => {
      const g = svg('g', { class: 'scan-handle', tabindex: '0', role: 'button', 'aria-label': t(key) });
      g.append(svg('circle', { class: 'hit' }), svg('circle', { class: 'dot' }));
      let grab = null;
      const toImage = (e) => new DOMPoint(e.clientX, e.clientY).matrixTransform(overlay.getScreenCTM().inverse());
      g.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        g.setPointerCapture(e.pointerId);
        const p = toImage(e);
        grab = { x: corners[i].x - p.x, y: corners[i].y - p.y };
      });
      g.addEventListener('pointermove', (e) => {
        if (!grab) return;
        const p = toImage(e);
        move(i, p.x + grab.x, p.y + grab.y);
      });
      for (const type of ['pointerup', 'pointercancel']) g.addEventListener(type, () => (grab = null));
      g.addEventListener('keydown', (e) => {
        const dir = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
        if (!dir) return;
        e.preventDefault();
        const by = Math.max(width, height) / (e.shiftKey ? 40 : 200);
        move(i, corners[i].x + dir[0] * by, corners[i].y + dir[1] * by);
      });
      overlay.append(g);
      return g;
    });

    function move(i, x, y) {
      const next = corners.map((c) => ({ ...c }));
      next[i] = { x: Math.min(width, Math.max(0, x)), y: Math.min(height, Math.max(0, y)) };
      if (!isValidQuad(next)) return; // Ecken dürfen sich nicht überkreuzen
      corners = next;
      draw();
    }

    function draw() {
      const scale = overlay.getScreenCTM()?.a || 1; // Griffe unabhängig von der Bildgröße gleich groß
      outline.setAttribute('points', points(corners));
      handles.forEach((g, i) => {
        g.setAttribute('transform', `translate(${corners[i].x} ${corners[i].y})`);
        g.querySelector('.hit').setAttribute('r', 26 / scale);
        g.querySelector('.dot').setAttribute('r', 11 / scale);
      });
    }

    const setCorners = (next) => {
      corners = next;
      draw();
    };
    const img = h('img', { src: url, alt: '', draggable: false });
    stage.append(
      h(
        'div.scan-bar',
        {},
        h('button.icon-btn.on-dark', { type: 'button', 'aria-label': t('common.cancel'), onclick: () => show('review') }, icon('back', 22)),
        h('strong', {}, t('scan.crop')),
        h('span')
      ),
      h('div.scan-frame.crop', {}, h('div.scan-crop-area', {}, img, overlay)),
      h(
        'div.scan-crop-actions',
        {},
        h(
          'button.btn.secondary',
          {
            type: 'button',
            onclick: async () => {
              await img.decode();
              const found = detectCorners(img, width, height);
              if (found) setCorners(found);
              else toast(t('scan.notFound'), 'warn');
            },
          },
          icon('magic', 18),
          t('scan.auto')
        ),
        h('button.btn.secondary', { type: 'button', id: 'scan-full', onclick: () => setCorners(fullCorners(width, height)) }, t('scan.full')),
        h(
          'button.btn.primary',
          {
            type: 'button',
            id: 'scan-apply',
            onclick: () => {
              page.corners = corners;
              process(page).catch(() => {});
              show('review');
            },
          },
          icon('check', 18),
          t('scan.apply')
        )
      )
    );
    const observer = new ResizeObserver(draw);
    observer.observe(overlay);
    draw();
    leaveView = () => {
      observer.disconnect();
      URL.revokeObjectURL(url);
    };
  }

  // ---------- Öffnen & Schließen ----------

  const onKey = (e) => {
    if (document.querySelector('.modal-backdrop')) return;
    if (e.key === 'Escape') {
      if (view === 'crop') show('review');
      else requestClose();
    } else if (e.key === 'Tab') {
      const items = [...stage.querySelectorAll('button, input, [tabindex="0"]')].filter((el) => !el.disabled && el.getClientRects().length);
      const edge = e.shiftKey ? items[0] : items.at(-1);
      if (items.length && (document.activeElement === edge || !root.contains(document.activeElement))) {
        e.preventDefault();
        (e.shiftKey ? items.at(-1) : items[0]).focus();
      }
    }
  };

  async function requestClose() {
    if (saving) return;
    if (pages.length) {
      const ok = await confirmDialog({
        title: t('scan.discardTitle'),
        text: t('scan.discardText'),
        confirmLabel: t('scan.discard'),
        danger: true,
      });
      if (!ok) return;
    }
    close();
  }

  function close() {
    if (closed) return;
    closed = true;
    closeCurrent = null;
    leaveView();
    sortable?.destroy();
    document.removeEventListener('keydown', onKey);
    pages.forEach((p) => p.url && URL.revokeObjectURL(p.url));
    root.remove();
    document.body.classList.remove('no-scroll');
    previousFocus?.focus?.({ preventScroll: true });
  }

  closeCurrent = close;
  document.addEventListener('keydown', onKey);
  document.body.append(root);
  document.body.classList.add('no-scroll');
  show('camera');
  stage.querySelector('button')?.focus({ preventScroll: true });
}

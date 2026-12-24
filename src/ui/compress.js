import { h, icon, clear } from './dom.js';
import { t, formatBytes, onLangChange } from '../i18n/index.js';
import { state, on } from '../state.js';
import * as actions from '../actions.js';
import { LEVELS, COMPRESS_ACCEPT, compressKind, compressFile } from '../services/compress.js';
import { baseName } from '../services/convert.js';
import { downloadBlob } from '../services/share.js';
import { getBlob } from '../services/db.js';
import { PdfError } from '../services/pdf.js';
import { toast } from './toast.js';

const jobs = []; // { id, file, status: 'ready'|'working'|'done'|'error', progress, result, error }
let level = 'medium';
const listeners = new Set();
const changed = () => listeners.forEach((fn) => fn());
const isBusy = () => jobs.some((j) => j.status === 'working');

/** Dateien zum Komprimieren hinzufügen (auch von außerhalb, z. B. per Drag & Drop). */
export function addCompressFiles(fileList) {
  let added = 0;
  for (const file of fileList) {
    if (!compressKind(file)) {
      toast(t('compress.unsupported', { name: file.name }), 'warn');
      continue;
    }
    jobs.push({ id: crypto.randomUUID?.() || String(Math.random()), file, status: 'ready', progress: 0 });
    added++;
  }
  if (added) changed();
  return added;
}

async function runJobs(list) {
  if (isBusy()) return;
  for (const job of list) {
    if (!jobs.includes(job)) continue; // inzwischen entfernt
    job.status = 'working';
    job.progress = 0;
    changed();
    try {
      job.result = await compressFile(job.file, level, {
        onProgress: (done, total) => {
          job.progress = done / total;
          const bar = document.querySelector(`.compress-view [data-id="${job.id}"] .progress i`);
          if (bar) bar.style.width = barWidth(job);
        },
      });
      job.status = 'done';
    } catch (e) {
      console.error(e);
      job.status = 'error';
      job.error = e.code === PdfError.ENCRYPTED ? 'compress.encrypted' : 'compress.failed';
    }
    changed();
  }
}

const barWidth = (job) => `${Math.max(6, job.progress * 100)}%`;
const resultName = (job) =>
  job.result.unchanged ? job.file.name : `${baseName(job.file.name)}_${t('compress.suffix')}.${compressKind(job.file)}`;

function sizeInfo(job) {
  if (job.status !== 'done') return h('span.muted.small', {}, formatBytes(job.file.size));
  const { before, after, unchanged, signed } = job.result;
  if (unchanged) return h('span.muted.small', {}, `${formatBytes(before)} · ${t('compress.unchanged')}`);
  return [
    h(
      'span.small.job-saving',
      {},
      h('span.muted', {}, `${formatBytes(before)} → `),
      h('strong', {}, formatBytes(after)),
      h('span.saving-badge', {}, `−${Math.round((1 - after / before) * 100)} %`)
    ),
    signed && h('span.small.job-warning', {}, icon('warn', 14), t('compress.signed')),
  ];
}

function jobActions(job) {
  if (job.status === 'working') {
    return h('div.job-working', {}, h('span.spinner.dark'), h('div.progress', {}, h('i', { style: { width: barWidth(job) } })));
  }
  if (job.status === 'done') {
    if (job.result.unchanged) return h('div.job-actions', {}, icon('check', 18));
    return h(
      'div.job-actions',
      {},
      h(
        'button.btn.primary.sm',
        { type: 'button', onclick: () => downloadBlob(job.result.blob, resultName(job)) },
        icon('download', 16),
        h('span', {}, t('export.download'))
      ),
      compressKind(job.file) === 'pdf' &&
        h(
          'button.btn.secondary.sm',
          {
            type: 'button',
            title: t('convert.toLibrary'),
            'aria-label': t('convert.toLibrary'),
            onclick: async (e) => {
              e.currentTarget.disabled = true;
              await actions.importFiles([new File([job.result.blob], resultName(job), { type: 'application/pdf' })]);
            },
          },
          icon('plus', 16),
          h('span.hide-sm', {}, t('convert.toLibrary'))
        )
    );
  }
  return h(
    'div.job-actions',
    {},
    job.status === 'error' && h('span.job-error', {}, icon('warn', 16), t(job.error)),
    h(
      'button.btn.secondary.sm',
      { type: 'button', disabled: isBusy(), onclick: () => runJobs([job]) },
      icon('compress', 16),
      h('span', {}, t('compress.run'))
    )
  );
}

function jobRow(job) {
  const kind = compressKind(job.file);
  return h(
    `div.job-row.compress-row.status-${job.status}`,
    { dataset: { id: job.id } },
    h(`span.ext-badge.kind-${['jpg', 'png', 'webp'].includes(kind) ? 'image' : kind}`, {}, kind.toUpperCase()),
    h('div.job-info', {}, h('strong.job-name', { title: job.file.name }, job.file.name), sizeInfo(job)),
    jobActions(job),
    h(
      'button.icon-btn.ghost.sm.danger-hover',
      {
        type: 'button',
        'aria-label': t('tray.remove'),
        title: t('tray.remove'),
        disabled: job.status === 'working',
        onclick: () => {
          jobs.splice(jobs.indexOf(job), 1);
          changed();
        },
      },
      icon('x', 16)
    )
  );
}

/** Reiter „Komprimieren“. */
export function mountCompress(container) {
  const input = h('input', {
    type: 'file',
    id: 'compress-input',
    multiple: true,
    accept: COMPRESS_ACCEPT,
    hidden: true,
    onchange: (e) => {
      addCompressFiles([...e.target.files]);
      e.target.value = '';
    },
  });
  const list = h('div.job-list', { hidden: true });
  const levels = h('fieldset.level-picker');

  function renderList() {
    levels.disabled = isBusy();
    list.hidden = !jobs.length;
    const ready = jobs.filter((j) => j.status === 'ready' || j.status === 'error');
    clear(list).append(
      h(
        'div.job-list-head',
        {},
        h('strong', {}, t('convert.queue', { n: jobs.length })),
        h(
          'div.job-list-actions',
          {},
          h(
            'button.btn.ghost.sm',
            {
              type: 'button',
              disabled: isBusy(),
              onclick: () => {
                jobs.length = 0;
                changed();
              },
            },
            t('tray.clear')
          ),
          h(
            'button.btn.primary.sm',
            { type: 'button', id: 'compress-all', disabled: isBusy() || !ready.length, onclick: () => runJobs(ready) },
            icon('compress', 16),
            t('compress.runAll')
          )
        )
      ),
      ...jobs.map(jobRow)
    );
  }

  function renderLevels() {
    clear(levels).append(
      h('legend', {}, t('compress.level')),
      ...LEVELS.map((value) =>
        h(
          'label.level-option',
          {},
          h('input', {
            type: 'radio',
            name: 'compress-level',
            value,
            checked: value === level,
            onchange: () => {
              level = value;
              // Neue Stufe: fertige Dateien können erneut komprimiert werden (immer vom Original aus).
              for (const job of jobs) Object.assign(job, { status: 'ready', result: null });
              changed();
            },
          }),
          h('span', {}, h('strong', {}, t(`compress.${value}`)), h('span.muted.small', {}, t(`compress.${value}Text`)))
        )
      )
    );
  }

  function render() {
    const libraryPicker =
      state.files.length > 0 &&
      h(
        'select.input.select.library-pick',
        {
          'aria-label': t('convert.fromLibrary'),
          onchange: async (e) => {
            const file = state.files.find((f) => f.id === e.target.value);
            e.target.value = '';
            const blob = file && (await getBlob(file.id));
            if (blob) addCompressFiles([new File([blob], file.name, { type: 'application/pdf' })]);
          },
        },
        h('option', { value: '' }, t('convert.fromLibrary')),
        state.files.map((f) => h('option', { value: f.id }, f.name))
      );
    const drop = h(
      'div.convert-drop',
      {
        role: 'button',
        tabindex: '0',
        onclick: (e) => {
          if (!e.target.closest('select')) input.click();
        },
        onkeydown: (e) => {
          if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            input.click();
          }
        },
      },
      h('div.convert-drop-icon', {}, icon('compress', 30)),
      h('strong', {}, t('convert.dropTitle')),
      h('span.muted.small', {}, t('compress.dropText')),
      h('div.convert-drop-actions', {}, h('span.btn.primary', {}, icon('upload', 18), t('convert.choose')), libraryPicker)
    );
    renderLevels();
    renderList();
    clear(container).append(
      h(
        'div.convert-view.compress-view',
        {},
        h('div.convert-head', {}, h('h1.lib-title', {}, t('compress.title')), h('p.muted', {}, t('compress.subtitle'))),
        drop,
        levels,
        list,
        h(
          'div.convert-info',
          {},
          h('p.muted.small', {}, icon('info', 14), h('span', {}, t('compress.hint'))),
          h('p.muted.small', {}, icon('shield', 14), h('span', {}, t('convert.privacy')))
        ),
        input
      )
    );
  }

  listeners.add(renderList);
  const offs = [on('files', render), onLangChange(render)];
  render();
  return {
    destroy() {
      listeners.delete(renderList);
      offs.forEach((off) => off());
    },
  };
}

// Query Coder UI. Plain ES modules, no build step.
// All config/user text reaches the DOM via textContent (never innerHTML).

import { loadConfig, serializeConfig, BLANK_TEMPLATE_CSV } from '../core/config.js';
import { parseCsv } from '../core/csv.js';
import { buildQuery, compactSpec, normalizeSpec, specProblems, QueryError, placeholderSlots, formatValue } from '../core/query.js';

const UPLOADS_KEY = 'querycoder.uploads';
const LAST_KEY = 'querycoder.lastConfig';
const LEGACY_KEY = 'parsed_config'; // Query Coder 1.x stored the parsed config here
const DND_TYPE = 'application/x-querycoder';

const $ = (id) => document.getElementById(id);

const state = {
  manifest: { configs: [], queries: [], writable: false },
  sources: [], // { id, name, kind: 'local'|'example'|'upload' }
  current: null, // { id, name, kind, config, issues, byName }
  select: [], // { key, field, as, orderBy: false|'asc'|'desc' }
  where: [], // { key, filter, values: [one per placeholder slot] }
  extraOrderBy: [],
  queryUrl: '',
  tab: 'sql',
  search: '',
};

let keySeq = 0;
const nextKey = () => ++keySeq;

// ------------------------------------------------------------------ helpers

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'value') el.value = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : String(c));
  }
  return el;
}

function toast(message, kind = 'info') {
  const t = $('toast');
  t.textContent = message;
  t.dataset.kind = kind;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), 2600);
}

async function copyText(text, label = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = h('textarea', { style: 'position:fixed;opacity:0' });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  toast(label);
}

function download(filename, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = h('a', { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function b64urlEncode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(s) {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

function readUploads() {
  try {
    const v = JSON.parse(localStorage.getItem(UPLOADS_KEY) ?? '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function writeUploads(list) {
  localStorage.setItem(UPLOADS_KEY, JSON.stringify(list));
}

async function fetchText(url) {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
}

// ------------------------------------------------------------------ sources & loading

async function loadManifest() {
  try {
    state.manifest = JSON.parse(await fetchText('querycoder.manifest.json'));
  } catch (err) {
    state.manifest = { configs: [], queries: [], writable: false };
    showBanner(
      location.protocol === 'file:'
        ? 'Query Coder must be served over HTTP. Run "npm start" in the querycoder folder and open the printed URL.'
        : `Could not load the config list: ${err.message}`,
      'error',
    );
  }
  rebuildSources();
}

function rebuildSources() {
  const fromServer = state.manifest.configs.map((c) => ({ id: c.url, name: c.name, kind: c.source }));
  const uploads = readUploads().map((u) => ({ id: u.id, name: u.name, kind: 'upload' }));
  state.sources = [...fromServer.filter((s) => s.kind === 'local'), ...uploads, ...fromServer.filter((s) => s.kind === 'example')];
  renderSourcePicker();
  renderQueryPicker();
}

async function migrateLegacyStorage() {
  const raw = localStorage.getItem(LEGACY_KEY);
  if (raw === null) return;
  try {
    const rows = JSON.parse(raw);
    if (!Array.isArray(rows) || !Array.isArray(rows[0])) return;
    // 1.x always cached the bundled Information Schema config; only keep real uploads.
    let isDefault = false;
    try {
      const bundled = parseCsv(await fetchText('examples/information-schema.csv')).filter((r) => r.length > 1);
      isDefault = JSON.stringify(bundled.map((r) => r[0])) === JSON.stringify(rows.map((r) => r[0]));
    } catch {}
    if (!isDefault) {
      const text = rows.map((r) => r.map((c) => (/[",\r\n]/.test(c) ? `"${String(c).replace(/"/g, '""')}"` : c)).join(',')).join('\r\n');
      const uploads = readUploads().filter((u) => u.id !== 'upload:migrated');
      uploads.push({ id: 'upload:migrated', name: 'Previously uploaded config', filename: 'migrated.csv', text });
      writeUploads(uploads);
    }
  } finally {
    localStorage.removeItem(LEGACY_KEY);
  }
}

async function sourceText(id) {
  if (id.startsWith('upload:')) {
    const u = readUploads().find((x) => x.id === id);
    if (!u) throw new Error('That uploaded config is no longer stored in this browser.');
    return { text: u.text, filename: u.filename };
  }
  return { text: await fetchText(id), filename: id };
}

/** Load a config by id; keeps or resets the current selection. */
async function selectSource(id, { keepSpec = false } = {}) {
  const source = state.sources.find((s) => s.id === id);
  if (!source) throw new Error(`Config "${id}" not found.`);
  const { text, filename } = await sourceText(id);
  let loaded;
  try {
    loaded = loadConfig(text, { filename });
  } catch (err) {
    showBanner(`${source.name}: ${err.message}`, 'error');
    return false;
  }
  const { config, issues } = loaded;
  state.current = {
    id,
    name: config.name || source.name,
    kind: source.kind,
    config,
    issues,
    byName: new Map(config.fields.map((f) => [f.select_as, f])),
  };
  localStorage.setItem(LAST_KEY, id);
  if (!keepSpec) {
    state.select = [];
    state.where = [];
    state.extraOrderBy = [];
    state.queryUrl = '';
  }
  $('config-select').value = id;
  $('remove-upload-btn').hidden = source.kind !== 'upload';
  renderIssues();
  renderPalette();
  renderGlossary();
  update();
  return true;
}

function applySpec(spec) {
  const byName = state.current.byName;
  const { select, where, orderBy } = normalizeSpec(spec);
  const dropped = [];
  state.select = select
    .filter((s) => (byName.get(s.field) && !byName.get(s.field).where_only) || (dropped.push(s.field), false))
    .map((s) => ({ key: nextKey(), field: s.field, as: s.as ?? s.field, orderBy: s.orderBy ? (s.orderBy === 'desc' ? 'desc' : 'asc') : false }));
  state.where = where
    .filter((w) => byName.get(w.filter)?.where_clause || (dropped.push(w.filter), false))
    .map((w) => {
      const values = Array.isArray(w.values) ? w.values : w.value === undefined ? [] : [w.value];
      return { key: nextKey(), filter: w.filter, values: Array.from(values, (v) => (v === undefined || v === null ? '' : String(v))) };
    });
  state.extraOrderBy = orderBy.filter((o) => byName.has(o.field));
  if (dropped.length) toast(`Skipped unknown names: ${dropped.join(', ')}`, 'warn');
}

async function openSavedQuery(url) {
  const entry = state.manifest.queries.find((q) => q.url === url);
  if (!entry) return;
  try {
    const spec = JSON.parse(await fetchText(url));
    // Refuse a file with unknown keys, as `querycoder build` does, rather than quietly dropping a misspelled "where".
    const problems = specProblems(spec);
    if (problems.length) throw new Error(problems.join(' '));
    if (entry.config && entry.config !== state.current?.id) {
      if (!state.sources.some((s) => s.id === entry.config)) throw new Error(`Its config (${entry.config}) is not available.`);
      if (!(await selectSource(entry.config))) return;
    }
    applySpec(spec);
    state.queryUrl = url;
    update();
    toast(`Opened "${entry.name}"`);
  } catch (err) {
    toast(`Could not open query: ${err.message}`, 'error');
  }
}

// ------------------------------------------------------------------ state changes

function addSelect(field, index = state.select.length) {
  state.select.splice(index, 0, { key: nextKey(), field, as: field, orderBy: false });
  update();
}

function addWhere(filter, index = state.where.length) {
  state.where.splice(index, 0, { key: nextKey(), filter, values: [] });
  update();
}

function moveRow(list, from, to) {
  const arr = state[list];
  if (to < 0 || to > arr.length) return;
  const [item] = arr.splice(from, 1);
  arr.splice(to > from ? to - 1 : to, 0, item);
  update();
}

function removeRow(list, index) {
  state[list].splice(index, 1);
  update();
}

function currentSpec() {
  return compactSpec({
    select: state.select.map((s) => ({ field: s.field, as: s.as, orderBy: s.orderBy || undefined })),
    where: state.where.map((w) => ({ filter: w.filter, values: w.values })),
    orderBy: state.extraOrderBy,
  });
}

function update({ rows = true } = {}) {
  if (rows) renderRows();
  renderOutput();
  syncUrl();
}

function syncUrl() {
  if (!state.current) return;
  const url = new URL(location.href);
  url.search = '';
  url.searchParams.set('config', state.current.id);
  const spec = currentSpec();
  url.hash = Object.keys(spec).length ? `q=${b64urlEncode(JSON.stringify(spec))}` : '';
  history.replaceState(null, '', url);
  $('query-select').value = state.queryUrl;
}

// ------------------------------------------------------------------ rendering

function showBanner(message, level = 'error') {
  const el = $('issues');
  el.replaceChildren(h('p', {}, message));
  el.dataset.level = level;
  el.hidden = false;
}

function renderIssues() {
  const el = $('issues');
  const issues = state.current?.issues ?? [];
  if (!issues.length) {
    el.hidden = true;
    el.replaceChildren();
    return;
  }
  const errors = issues.filter((i) => i.level === 'error').length;
  const warnings = issues.length - errors;
  const summary = [errors && `${errors} error${errors > 1 ? 's' : ''}`, warnings && `${warnings} warning${warnings > 1 ? 's' : ''}`].filter(Boolean).join(', ');
  el.dataset.level = errors ? 'error' : 'warning';
  el.replaceChildren(
    h(
      'details',
      {},
      h('summary', {}, `This config has ${summary}. Run "querycoder validate" for details.`),
      h(
        'ul',
        {},
        issues.map((i) => h('li', { class: i.level }, `${i.row ? `row ${i.row}: ` : ''}${i.field ? `${i.field}: ` : ''}${i.message}`)),
      ),
    ),
  );
  el.hidden = false;
}

function renderSourcePicker() {
  const sel = $('config-select');
  const groups = [
    ['Your configs', 'local'],
    ['Uploaded in this browser', 'upload'],
    ['Examples', 'example'],
  ];
  sel.replaceChildren(
    ...groups
      .map(([label, kind]) => {
        const items = state.sources.filter((s) => s.kind === kind);
        return items.length ? h('optgroup', { label }, items.map((s) => h('option', { value: s.id }, s.name))) : null;
      })
      .filter(Boolean),
  );
  if (state.current) sel.value = state.current.id;
}

function renderQueryPicker() {
  const sel = $('query-select');
  const qs = state.manifest.queries;
  sel.replaceChildren(h('option', { value: '' }, qs.length ? '—' : 'None saved'), ...qs.map((q) => h('option', { value: q.url, title: q.description }, q.name)));
  sel.disabled = qs.length === 0;
  sel.value = state.queryUrl;
}

function paletteItem(f, kind) {
  const label = kind === 'filter' ? f.where_clause : f.select_as;
  return h(
    'li',
    {},
    h(
      'button',
      {
        type: 'button',
        class: `chip ${kind}${f.requires_group_by ? ' aggregate' : ''}`,
        draggable: 'true',
        title: [f.description, kind === 'filter' ? '' : f.query_select].filter(Boolean).join('\n\n'),
        dataset: { name: f.select_as },
        onclick: () => (kind === 'filter' ? addWhere(f.select_as) : addSelect(f.select_as)),
        ondragstart: (e) => {
          e.dataTransfer.effectAllowed = 'copyMove';
          e.dataTransfer.setData(DND_TYPE, JSON.stringify({ type: kind, name: f.select_as }));
          e.dataTransfer.setData('text/plain', f.select_as);
        },
      },
      h('span', { class: 'chip-label' }, label),
      f.requires_group_by ? h('span', { class: 'tag' }, 'agg') : null,
    ),
  );
}

function renderPalette() {
  const q = state.search.trim().toLowerCase();
  const fields = state.current?.config.fields ?? [];
  const match = (f) => !q || `${f.select_as}\n${f.description}\n${f.where_clause}\n${f.table_name}`.toLowerCase().includes(q);
  const selectable = fields.filter((f) => !f.where_only);
  const filters = fields.filter((f) => f.where_only);
  const shownFields = selectable.filter(match);
  const shownFilters = filters.filter(match);
  $('field-list').replaceChildren(...shownFields.map((f) => paletteItem(f, 'field')));
  $('filter-list').replaceChildren(...shownFilters.map((f) => paletteItem(f, 'filter')));
  $('field-count').textContent = q ? `${shownFields.length}/${selectable.length}` : String(selectable.length);
  $('filter-count').textContent = q ? `${shownFilters.length}/${filters.length}` : String(filters.length);
}

function rowControls(list, index, length) {
  return h(
    'div',
    { class: 'row-controls' },
    h('button', { type: 'button', class: 'icon', title: 'Move up', 'aria-label': 'Move up', disabled: index === 0, onclick: () => moveRow(list, index, index - 1) }, '↑'),
    h('button', { type: 'button', class: 'icon', title: 'Move down', 'aria-label': 'Move down', disabled: index === length - 1, onclick: () => moveRow(list, index, index + 2) }, '↓'),
    h('button', { type: 'button', class: 'icon danger', title: 'Remove', 'aria-label': 'Remove', onclick: () => removeRow(list, index) }, '×'),
  );
}

function dragHandle(list, index) {
  return h(
    'span',
    {
      class: 'handle',
      draggable: 'true',
      title: 'Drag to reorder',
      'aria-hidden': 'true',
      ondragstart: (e) => {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData(DND_TYPE, JSON.stringify({ type: 'move', list, index }));
        e.dataTransfer.setDragImage(e.target.closest('li'), 12, 12);
      },
    },
    '⠿',
  );
}

const ORDER_CYCLE = { false: 'asc', asc: 'desc', desc: false };
const ORDER_LABEL = { false: 'Order: —', asc: 'Order: ASC', desc: 'Order: DESC' };

function renderRows() {
  const byName = state.current?.byName ?? new Map();

  $('select-rows').replaceChildren(
    ...state.select.map((s, i) => {
      const f = byName.get(s.field);
      return h(
        'li',
        { class: 'row', dataset: { index: i } },
        dragHandle('select', i),
        h('code', { class: 'expr', title: f.query_select }, f.query_select),
        h('span', { class: 'kw' }, 'AS'),
        h('input', {
          class: 'alias',
          value: s.as,
          'aria-label': `Alias for ${s.field}`,
          spellcheck: 'false',
          oninput: (e) => {
            s.as = e.target.value;
            update({ rows: false });
          },
        }),
        h(
          'button',
          {
            type: 'button',
            class: `toggle${s.orderBy ? ' on' : ''}`,
            'aria-pressed': String(Boolean(s.orderBy)),
            title: 'Cycle ORDER BY: off, ascending, descending',
            onclick: () => {
              s.orderBy = ORDER_CYCLE[s.orderBy];
              update();
            },
          },
          ORDER_LABEL[s.orderBy],
        ),
        rowControls('select', i, state.select.length),
      );
    }),
  );

  $('where-rows').replaceChildren(
    ...state.where.map((w, i) => {
      const f = byName.get(w.filter);
      const slots = placeholderSlots(f.where_clause);
      const hint = VALUE_HINTS[f.value_type] ?? '';
      const input = (slot, j) => {
        const el = h('input', {
          class: 'value',
          value: w.values[j] ?? '',
          placeholder: slots.length > 1 ? `${slot}${hint ? `: ${hint}` : ''}` : hint || 'value for ?  (blank keeps ? as a parameter)',
          title: `Value for ${slot}${hint ? ` (${hint})` : ''}. Leave blank to keep ? as a bind parameter.`,
          'aria-label': `Value for ${slot} in ${w.filter}`,
          spellcheck: 'false',
          oninput: (e) => {
            w.values[j] = e.target.value;
            markValue(el, f, e.target.value);
            update({ rows: false });
          },
        });
        markValue(el, f, el.value);
        return el;
      };
      return h(
        'li',
        { class: 'row', dataset: { index: i } },
        dragHandle('where', i),
        h('code', { class: 'expr', title: f.description || f.where_clause }, f.where_clause),
        slots.length === 0
          ? h('span', { class: 'muted' }, 'no value needed')
          : slots.length === 1
            ? input(slots[0], 0)
            : h('div', { class: 'values' }, slots.map(input)),
        rowControls('where', i, state.where.length),
      );
    }),
  );

  $('select-drop').classList.toggle('compact', state.select.length > 0);
  $('where-drop').classList.toggle('compact', state.where.length > 0);
}

// Placeholder text for typed filter inputs (value_type). Typed values are quoted for you.
const VALUE_HINTS = {
  text: 'text (quoted for you)',
  number: 'number',
  date: 'YYYY-MM-DD',
  text_list: 'a, b, c (quoted for you)',
  number_list: '1, 2, 3',
  date_list: 'YYYY-MM-DD, YYYY-MM-DD',
};

// Flag a typed value that will not build, without waiting for the SQL panel.
function markValue(el, f, raw) {
  const error = f.value_type && raw !== '' ? formatValue(raw, f.value_type, state.current?.config.dialect).error : undefined;
  el.classList.toggle('invalid', Boolean(error));
  if (error) el.setAttribute('aria-invalid', 'true');
  else el.removeAttribute('aria-invalid');
}

function renderOutput() {
  const out = $('output');
  const err = $('output-error');
  err.hidden = true;
  if (!state.current) {
    out.textContent = '';
    return;
  }
  const spec = currentSpec();
  if (state.tab === 'spec') {
    // Shown as it would be saved in configs/queries/<name>.json, where "config" is relative to the query file.
    const id = state.current.id;
    const config = state.current.kind === 'upload' ? `<path to ${state.current.name}>` : id.startsWith('configs/') ? `../${id.slice('configs/'.length)}` : `../../${id}`;
    const doc = { $schema: '../../schema/query.schema.json', name: 'Untitled query', config, ...spec };
    out.textContent = JSON.stringify(doc, null, 2);
    return;
  }
  if (state.tab === 'cli') {
    const configArg = state.current.kind === 'upload' ? '<path-to-config>' : state.current.id;
    const json = JSON.stringify(spec).replace(/'/g, `'\\''`);
    out.textContent = `npx github:tconwell/querycoder build --config ${configArg} --spec '${json}'`;
    return;
  }
  try {
    out.textContent = buildQuery(state.current.config, spec).sql;
  } catch (e) {
    out.textContent = '';
    err.textContent = e instanceof QueryError ? e.messages.join('\n') : e.message;
    err.hidden = false;
  }
}

function renderGlossary() {
  const q = $('glossary-search').value.trim().toLowerCase();
  const fields = state.current?.config.fields ?? [];
  $('glossary-body').replaceChildren(
    ...fields
      .filter((f) => !q || `${f.select_as}\n${f.description}\n${f.table_name}`.toLowerCase().includes(q))
      .map((f) =>
        h(
          'tr',
          {},
          h('td', {}, h('code', {}, f.select_as)),
          h('td', {}, f.where_only ? 'filter' : f.requires_group_by ? 'aggregate' : 'field'),
          h('td', {}, [f.schema_name, f.table_name].filter(Boolean).join('.')),
          h('td', {}, f.description),
        ),
      ),
  );
}

// ------------------------------------------------------------------ drag & drop

function parseDrag(e) {
  try {
    return JSON.parse(e.dataTransfer.getData(DND_TYPE));
  } catch {
    return null;
  }
}

function wireDropTargets() {
  for (const list of ['select', 'where']) {
    const rows = $(`${list}-rows`);
    const zone = $(`${list}-drop`);
    const accepts = list === 'select' ? 'field' : 'filter';

    const handle = (e, index) => {
      const d = parseDrag(e);
      if (!d) return;
      e.preventDefault();
      if (d.type === 'move' && d.list === list) moveRow(list, d.index, index);
      else if (d.type === accepts) (list === 'select' ? addSelect : addWhere)(d.name, index);
    };

    for (const el of [rows, zone]) {
      el.addEventListener('dragover', (e) => {
        if (![...e.dataTransfer.types].includes(DND_TYPE)) return;
        e.preventDefault();
        el.classList.add('over');
      });
      el.addEventListener('dragleave', () => el.classList.remove('over'));
    }
    rows.addEventListener('drop', (e) => {
      rows.classList.remove('over');
      const li = e.target.closest('li.row');
      handle(e, li ? Number(li.dataset.index) : state[list].length);
    });
    zone.addEventListener('drop', (e) => {
      zone.classList.remove('over');
      handle(e, state[list].length);
    });
  }
}

// ------------------------------------------------------------------ events

function wireEvents() {
  $('config-select').addEventListener('change', (e) => selectSource(e.target.value).catch((err) => toast(err.message, 'error')));
  $('query-select').addEventListener('change', (e) => {
    if (e.target.value) openSavedQuery(e.target.value);
    else state.queryUrl = '';
  });

  $('search').addEventListener('input', (e) => {
    state.search = e.target.value;
    renderPalette();
  });

  $('clear-btn').addEventListener('click', () => {
    state.select = [];
    state.where = [];
    state.extraOrderBy = [];
    state.queryUrl = '';
    update();
  });

  for (const tab of document.querySelectorAll('[role="tab"]')) {
    tab.addEventListener('click', () => {
      state.tab = tab.dataset.tab;
      for (const t of document.querySelectorAll('[role="tab"]')) t.setAttribute('aria-selected', String(t === tab));
      renderOutput();
    });
  }

  $('copy-btn').addEventListener('click', () => copyText($('output').textContent, state.tab === 'sql' ? 'SQL copied' : 'Copied'));
  $('link-btn').addEventListener('click', () => copyText(location.href, 'Link copied'));

  // Glossary
  $('glossary-btn').addEventListener('click', () => $('glossary').showModal());
  $('glossary-search').addEventListener('input', renderGlossary);

  // Dialog close buttons and backdrop clicks
  for (const dlg of document.querySelectorAll('dialog')) {
    dlg.addEventListener('click', (e) => {
      if (e.target === dlg || e.target.closest('[data-close]')) dlg.close();
    });
  }

  // File menu
  const menu = $('file-menu');
  document.addEventListener('click', (e) => {
    if (menu.open && !menu.contains(e.target)) menu.open = false;
  });
  menu.addEventListener('click', (e) => {
    if (e.target.closest('button')) menu.open = false;
  });
  $('upload-btn').addEventListener('click', () => $('upload-input').click());
  $('upload-input').addEventListener('change', onUpload);
  $('download-csv-btn').addEventListener('click', () => {
    if (state.current) download(`${state.current.name}.csv`, serializeConfig(state.current.config, 'csv'), 'text/csv');
  });
  $('download-json-btn').addEventListener('click', () => {
    if (state.current) download(`${state.current.name}.json`, serializeConfig(state.current.config, 'json'), 'application/json');
  });
  $('template-btn').addEventListener('click', () => download('querycoder-template.csv', BLANK_TEMPLATE_CSV, 'text/csv'));
  $('remove-upload-btn').addEventListener('click', async () => {
    if (state.current?.kind !== 'upload') return;
    writeUploads(readUploads().filter((u) => u.id !== state.current.id));
    rebuildSources();
    if (state.sources[0]) await selectSource(state.sources[0].id);
    toast('Removed');
  });

  // Save
  $('save-btn').addEventListener('click', () => {
    const form = $('save-form');
    form.reset();
    const entry = state.manifest.queries.find((q) => q.url === state.queryUrl);
    if (entry) {
      form.elements.name.value = entry.name;
      form.elements.description.value = entry.description;
    }
    $('save-error').hidden = true;
    $('save-dialog').showModal();
  });
  $('save-form').addEventListener('submit', onSave);
}

async function onUpload(e) {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  const text = await file.text();
  let name;
  try {
    name = loadConfig(text, { filename: file.name }).config.name;
  } catch (err) {
    toast(`${file.name}: ${err.message}`, 'error');
    return;
  }
  const id = `upload:${file.name}`;
  const uploads = readUploads().filter((u) => u.id !== id);
  uploads.push({ id, name, filename: file.name, text });
  try {
    writeUploads(uploads);
  } catch {
    toast('This config is too large to keep in browser storage.', 'error');
    return;
  }
  rebuildSources();
  await selectSource(id);
  toast(`Loaded ${file.name}`);
}

async function onSave(e) {
  e.preventDefault();
  const form = e.target;
  const errEl = $('save-error');
  errEl.hidden = true;
  if (state.current.kind === 'upload') {
    errEl.textContent = 'Uploaded configs live only in this browser. Copy the file into your configs folder and reload to save queries against it.';
    errEl.hidden = false;
    return;
  }
  const body = {
    name: form.elements.name.value.trim(),
    description: form.elements.description.value.trim(),
    config: state.current.id,
    spec: currentSpec(),
  };
  const post = (overwrite) =>
    fetch('api/queries', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, overwrite }) });
  try {
    let res = await post(false);
    if (res.status === 409 && confirm(`A query named "${body.name}" already exists. Replace it?`)) res = await post(true);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
    await loadManifest();
    state.queryUrl = data.url;
    renderQueryPicker();
    $('save-dialog').close();
    toast(`Saved ${data.url}`);
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
  }
}

// ------------------------------------------------------------------ boot

async function boot() {
  wireEvents();
  wireDropTargets();
  await migrateLegacyStorage();
  await loadManifest();
  $('save-btn').hidden = !state.manifest.writable;

  const params = new URLSearchParams(location.search);
  const hashSpec = (() => {
    const m = location.hash.match(/^#q=([\w-]+)/);
    if (!m) return null;
    try {
      return JSON.parse(b64urlDecode(m[1]));
    } catch {
      return null;
    }
  })();

  const queryParam = params.get('query');
  const wanted = [params.get('config'), localStorage.getItem(LAST_KEY)].find((id) => id && state.sources.some((s) => s.id === id));
  const fallback = state.sources.find((s) => s.kind === 'local') ?? state.sources.find((s) => s.id.endsWith('information-schema.csv')) ?? state.sources[0];
  const initial = wanted ?? fallback?.id;

  if (!initial) {
    if (!state.manifest.configs.length && $('issues').hidden) showBanner('No configs found. Open a config file from the "Config file" menu.', 'warning');
    return;
  }
  if (!(await selectSource(initial).catch((err) => (showBanner(err.message), false)))) return;

  if (queryParam && state.manifest.queries.some((q) => q.url === queryParam)) {
    await openSavedQuery(queryParam);
  } else if (hashSpec) {
    applySpec(hashSpec);
    update();
  }
}

boot();

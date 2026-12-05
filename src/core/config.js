// Config loading, normalization and validation.
//
// A config is a list of "fields". Each field is either a selectable expression
// (a column, a computed value or an aggregate) or a filter (where_only = 1).
// Every field says which join it needs; the query builder pulls in only the
// joins required by the fields and filters a user picks.
//
// The same column names are used in CSV and JSON configs. See docs/config-reference.md.

import { parseCsv, stringifyCsv } from './csv.js';
import { VALUE_TYPES, placeholderSlots } from './query.js';

/** Column names, in canonical CSV order. */
export const COLUMNS = Object.freeze([
  'select_as',
  'description',
  'query_select',
  'requires_group_by',
  'query_group_by',
  'where_only',
  'where_clause',
  'schema_name',
  'table_name',
  'join_statement',
  'join_num_order',
  'depends_on_join_num',
  'value_type',
]);

// Columns added after 2.0. A CSV without them is complete, and CSV output leaves them out when unused.
const OPTIONAL_COLUMNS = new Set(['value_type']);

const BOOLEAN_COLUMNS = new Set(['requires_group_by', 'where_only']);
const TRUE_VALUES = new Set(['1', 'true', 'yes', 'y']);
const FALSE_VALUES = new Set(['', '0', 'false', 'no', 'n']);

/**
 * @typedef {object} Field
 * @property {string} select_as            Unique name; the default column alias for selectable fields.
 * @property {string} description
 * @property {string} query_select         SQL expression placed in SELECT.
 * @property {boolean} requires_group_by   True when query_select is an aggregate.
 * @property {string} query_group_by       Expression to GROUP BY when another selected field aggregates.
 * @property {boolean} where_only          True for filters.
 * @property {string} where_clause         SQL predicate; '?' is replaced by the user's value.
 * @property {string} schema_name
 * @property {string} table_name
 * @property {string} join_statement       FROM/JOIN text for join_num_order.
 * @property {number|null} join_num_order  Join this field needs. 0 is the base table.
 * @property {number[]} depends_on_join_num Other joins that must be present.
 * @property {string} value_type           Filters only: '' or one of VALUE_TYPES; checks and quotes typed values.
 *
 * @typedef {object} Config
 * @property {string} name
 * @property {string} [description]
 * @property {string} [dialect]
 * @property {Field[]} fields
 *
 * @typedef {object} Issue
 * @property {'error'|'warning'} level
 * @property {string} message
 * @property {number} [row]    1-based position in the source (CSV line of the record, or JSON fields index + 1).
 * @property {string} [field]  select_as of the offending field.
 */

/**
 * Detect the format of config text.
 * @param {string} text
 * @param {string} [filename]
 * @returns {'json'|'csv'}
 */
export function detectFormat(text, filename = '') {
  if (/\.json$/i.test(filename)) return 'json';
  if (/\.csv$/i.test(filename)) return 'csv';
  const head = text.replace(/^﻿/, '').trimStart();
  return head.startsWith('{') || head.startsWith('[') ? 'json' : 'csv';
}

/**
 * Parse, normalize and validate a config.
 * Throws only when the text cannot be read at all (bad JSON, unterminated CSV quote, no header).
 * Problems with individual fields are returned as issues.
 *
 * @param {string} text
 * @param {{ filename?: string, format?: 'json'|'csv' }} [options]
 * @returns {{ config: Config, issues: Issue[] }}
 */
export function loadConfig(text, options = {}) {
  const filename = options.filename ?? '';
  const format = options.format ?? detectFormat(text, filename);
  const fallbackName = prettyName(filename);
  const issues = [];

  let meta = {};
  let records;
  if (format === 'json') {
    let data;
    try {
      data = JSON.parse(text.replace(/^﻿/, ''));
    } catch (err) {
      throw new Error(`Invalid JSON: ${err.message}`);
    }
    if (Array.isArray(data)) {
      records = data;
    } else if (data && typeof data === 'object' && Array.isArray(data.fields)) {
      records = data.fields;
      meta = data;
    } else {
      throw new Error('JSON config must be an object with a "fields" array, or an array of fields.');
    }
    records = records.map((r, i) => ({ record: r, row: i + 1 }));
    for (const { record, row } of records) {
      if (!record || typeof record !== 'object') continue;
      for (const k of Object.keys(record)) {
        if (!COLUMNS.includes(k)) issues.push({ level: 'warning', row, field: str(record.select_as) || undefined, message: `Unknown key "${k}" is ignored.` });
      }
    }
  } else {
    const rows = parseCsv(text);
    if (rows.length === 0) throw new Error('CSV config is empty.');
    const header = rows[0].map((h) => h.trim());
    if (!header.includes('select_as')) {
      throw new Error(`CSV header must include "select_as". Expected columns: ${COLUMNS.join(',')}`);
    }
    for (const h of header) {
      if (h && !COLUMNS.includes(h)) issues.push({ level: 'warning', message: `Unknown column "${h}" is ignored.` });
    }
    for (const c of COLUMNS) {
      if (!header.includes(c) && !OPTIONAL_COLUMNS.has(c)) issues.push({ level: 'warning', message: `Missing column "${c}"; treated as empty.` });
    }
    records = rows.slice(1).map((cells, i) => {
      const record = {};
      header.forEach((h, j) => {
        if (h) record[h] = cells[j] ?? '';
      });
      return { record, row: i + 2 };
    });
  }

  const fields = [];
  for (const { record, row } of records) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      issues.push({ level: 'error', row, message: 'Field must be an object.' });
      continue;
    }
    if (COLUMNS.every((c) => isBlank(record[c]))) continue; // spreadsheet padding
    fields.push(normalizeField(record, row, issues));
  }

  const config = {
    name: typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : fallbackName,
    description: typeof meta.description === 'string' ? meta.description : '',
    dialect: typeof meta.dialect === 'string' ? meta.dialect : '',
    fields,
  };
  issues.push(...validateConfig(config));
  return { config, issues };
}

function prettyName(filename) {
  const base = filename
    .replace(/^.*[\\/]/, '')
    .replace(/\.(csv|json)$/i, '')
    .replace(/[-_]+/g, ' ')
    .trim();
  return base ? base[0].toUpperCase() + base.slice(1) : 'Untitled config';
}

function isBlank(v) {
  return v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
}

function normalizeField(record, row, issues) {
  const field = { _row: row };
  for (const col of COLUMNS) {
    const raw = record[col];
    if (BOOLEAN_COLUMNS.has(col)) {
      field[col] = toBoolean(raw, (msg) => issues.push({ level: 'error', row, field: str(record.select_as), message: `${col}: ${msg}` }));
    } else if (col === 'join_num_order') {
      field[col] = toInt(raw, (msg) => issues.push({ level: 'error', row, field: str(record.select_as), message: `${col}: ${msg}` }));
    } else if (col === 'depends_on_join_num') {
      field[col] = toIntList(raw, (msg) => issues.push({ level: 'error', row, field: str(record.select_as), message: `${col}: ${msg}` }));
    } else {
      field[col] = str(raw);
    }
  }
  field.select_as = field.select_as.trim();
  field.value_type = field.value_type.trim().toLowerCase();
  return field;
}

function str(v) {
  if (v === undefined || v === null) return '';
  return String(v).replace(/\r\n?/g, '\n');
}

function toBoolean(v, fail) {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  const s = str(v).trim().toLowerCase();
  if (TRUE_VALUES.has(s)) return true;
  if (FALSE_VALUES.has(s)) return false;
  fail(`expected 0/1 or true/false, got "${v}"`);
  return false;
}

function toInt(v, fail) {
  if (typeof v === 'number') {
    if (Number.isInteger(v)) return v;
    fail(`expected an integer, got ${v}`);
    return null;
  }
  const s = str(v).trim();
  if (s === '') return null;
  if (/^-?\d+$/.test(s)) return Number(s);
  fail(`expected an integer, got "${s}"`);
  return null;
}

function toIntList(v, fail) {
  if (Array.isArray(v)) return v.map((x) => toInt(x, fail)).filter((x) => x !== null);
  if (typeof v === 'number') return [toInt(v, fail)].filter((x) => x !== null);
  const s = str(v).trim();
  if (s === '') return [];
  return s
    .split(/[,;\s]+/)
    .filter(Boolean)
    .map((x) => toInt(x, fail))
    .filter((x) => x !== null);
}

/**
 * Check a normalized config for structural problems.
 * @param {Config} config
 * @returns {Issue[]}
 */
export function validateConfig(config) {
  const issues = [];
  const add = (level, f, message) => issues.push({ level, row: f?._row, field: f?.select_as || undefined, message });
  const fields = config.fields;

  if (fields.length === 0) {
    issues.push({ level: 'error', message: 'Config has no fields.' });
    return issues;
  }

  const seen = new Map();
  const joins = new Map(); // join number -> first field that defines a join_statement
  for (const f of fields) {
    if (!f.select_as) add('error', f, 'select_as is required.');
    else if (seen.has(f.select_as)) add('error', f, `Duplicate select_as "${f.select_as}" (first seen at row ${seen.get(f.select_as)}).`);
    else seen.set(f.select_as, f._row);

    if (f.where_only) {
      if (!f.where_clause.trim()) add('error', f, 'Filters (where_only = 1) need a where_clause.');
      const slots = placeholderSlots(f.where_clause);
      if (slots.length > 1 || slots[0]?.length > 1) {
        if (/\?(?!\d)/.test(f.where_clause)) add('error', f, 'where_clause mixes ? with numbered ?1, ?2 placeholders; use one style.');
        const gaps = slots.some((s, i) => s !== `?${i + 1}`);
        if (gaps) add('error', f, `Numbered placeholders must run ?1, ?2, ... without gaps; found ${slots.join(', ')}.`);
      }
      if (f.value_type && !VALUE_TYPES.includes(f.value_type)) {
        add('error', f, `value_type must be one of ${VALUE_TYPES.join(', ')}; got "${f.value_type}".`);
      } else if (f.value_type && slots.length === 0) {
        add('warning', f, 'value_type is set but the where_clause has no ? placeholder.');
      }
    } else if (!f.query_select.trim()) {
      add('error', f, 'query_select is required unless where_only = 1.');
    } else if (f.value_type) {
      add('warning', f, 'value_type only applies to filters (where_only = 1); it is ignored here.');
    }

    if (f.join_num_order === null) add('error', f, 'join_num_order is required (use 0 for the base table).');

    if (!f.where_only && !f.requires_group_by && !f.query_group_by.trim()) {
      add('warning', f, 'query_group_by is empty; queries that mix this field with an aggregate will be missing it from GROUP BY.');
    }

    if (f.join_num_order !== null && f.join_statement.trim()) {
      const prior = joins.get(f.join_num_order);
      if (!prior) joins.set(f.join_num_order, f);
      else if (normalizeSql(prior.join_statement) !== normalizeSql(f.join_statement)) {
        add('warning', f, `join_statement for join ${f.join_num_order} differs from row ${prior._row}; the first one is used.`);
      }
    }
  }

  const used = new Set();
  for (const f of fields) {
    if (f.join_num_order !== null) used.add(f.join_num_order);
    f.depends_on_join_num.forEach((d) => used.add(d));
  }
  for (const j of [...used].sort((a, b) => a - b)) {
    if (!joins.has(j)) issues.push({ level: 'error', message: `Join ${j} is referenced but no field defines its join_statement.` });
  }

  const nums = [...joins.keys()].sort((a, b) => a - b);
  if (nums.length) {
    const base = nums[0];
    const baseStmt = joins.get(base).join_statement.trim();
    if (/^((left|right|full|inner|outer|cross|natural)\s+)*join\b/i.test(baseStmt)) {
      add('warning', joins.get(base), `The base join (${base}) should name a table, not start with JOIN.`);
    }
    for (const j of nums.slice(1)) {
      if (!/\bjoin\b/i.test(joins.get(j).join_statement)) {
        add('warning', joins.get(j), `join_statement for join ${j} does not contain JOIN.`);
      }
    }
  }

  // Joins are emitted in ascending number order, so a join can only depend on lower-numbered joins.
  // Otherwise its ON clause would reference a table that hasn't been joined yet.
  const reported = new Set();
  for (const f of fields) {
    if (f.join_num_order === null) continue;
    for (const d of f.depends_on_join_num) {
      const key = `${f.join_num_order}>${d}`;
      if (d <= f.join_num_order || reported.has(key)) continue;
      reported.add(key);
      add('error', f, `Join ${f.join_num_order} depends on join ${d}, which comes after it (joins are emitted in ascending number order). Renumber so every join is higher than the joins it depends on.`);
    }
  }

  // Dependencies must not form cycles.
  const deps = new Map();
  for (const f of fields) {
    if (f.join_num_order === null) continue;
    const set = deps.get(f.join_num_order) ?? new Set();
    f.depends_on_join_num.forEach((d) => d !== f.join_num_order && set.add(d));
    deps.set(f.join_num_order, set);
  }
  const state = new Map();
  const visit = (j, trail) => {
    if (state.get(j) === 'done') return;
    if (state.get(j) === 'active') {
      issues.push({ level: 'error', message: `Join dependency cycle: ${[...trail, j].join(' -> ')}` });
      return;
    }
    state.set(j, 'active');
    for (const d of deps.get(j) ?? []) visit(d, [...trail, j]);
    state.set(j, 'done');
  };
  for (const j of deps.keys()) visit(j, []);

  return issues;
}

function normalizeSql(s) {
  return s.replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Serialize a config back to text.
 * @param {Config} config
 * @param {'csv'|'json'} format
 */
export function serializeConfig(config, format) {
  const plain = config.fields.map((f) => {
    const o = {};
    for (const c of COLUMNS) o[c] = f[c];
    return o;
  });
  if (format === 'json') {
    const out = { $schema: 'https://raw.githubusercontent.com/tconwell/querycoder/main/schema/config.schema.json', name: config.name };
    if (config.description) out.description = config.description;
    if (config.dialect) out.dialect = config.dialect;
    out.fields = plain.map((o) => {
      const r = {};
      for (const c of COLUMNS) {
        const v = o[c];
        if (v === '' || v === false || v === null || (Array.isArray(v) && v.length === 0)) continue;
        r[c] = v;
      }
      return r;
    });
    return JSON.stringify(out, null, 2) + '\n';
  }
  const columns = COLUMNS.filter((c) => !OPTIONAL_COLUMNS.has(c) || plain.some((o) => o[c]));
  const rows = [columns];
  for (const o of plain) {
    rows.push(
      columns.map((c) => {
        const v = o[c];
        if (typeof v === 'boolean') return v ? '1' : '0';
        if (Array.isArray(v)) return v.join(',');
        return v ?? '';
      }),
    );
  }
  return stringifyCsv(rows);
}

/** Header-only CSV template. */
export const BLANK_TEMPLATE_CSV = COLUMNS.join(',') + '\r\n';

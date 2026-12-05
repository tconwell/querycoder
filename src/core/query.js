// Turns a config plus a query spec into SQL.
//
// A query spec is plain JSON, so a query can be saved, committed and rebuilt
// later from the CLI or reopened in the UI. See schema/query.schema.json.
//
//   {
//     "select": ["TABLE_NAME", { "field": "TABLE_SCHEMA", "as": "schema", "orderBy": "asc" }],
//     "where":  [{ "filter": "WHERE_TABLE_TYPE = ?", "value": "'BASE TABLE'" }],
//     "orderBy": ["TABLE_NAME"]
//   }

export class QueryError extends Error {
  constructor(messages) {
    super(messages.join('\n'));
    this.name = 'QueryError';
    this.messages = messages;
  }
}

/**
 * @typedef {{ field: string, as?: string, orderBy?: boolean|'asc'|'desc' }} SelectItem
 * @typedef {{ filter: string, value?: string|number|null, values?: Array<string|number|null> }} WhereItem
 *   value fills a plain ? (or ?1); values fills ?1, ?2, ... in order.
 * @typedef {{ select?: Array<string|SelectItem>, where?: Array<string|WhereItem>, orderBy?: Array<string|{field: string, dir?: 'asc'|'desc'}> }} QuerySpec
 */

const SPEC_KEYS = ['$schema', 'name', 'description', 'config', 'select', 'where', 'orderBy'];
const ITEM_KEYS = { select: ['field', 'as', 'orderBy'], where: ['filter', 'value', 'values'], orderBy: ['field', 'dir'] };

/**
 * Problems with a spec's shape: unknown keys (a misspelled "wher" would otherwise drop every filter) and
 * lists that aren't arrays. Matches the additionalProperties rules in schema/query.schema.json.
 * @param {unknown} spec
 * @returns {string[]}
 */
export function specProblems(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return ['A query must be a JSON object.'];
  const problems = [];
  for (const key of Object.keys(spec)) {
    if (!SPEC_KEYS.includes(key)) problems.push(`Unknown key "${key}" in the query; expected ${SPEC_KEYS.join(', ')}.`);
  }
  for (const [list, keys] of Object.entries(ITEM_KEYS)) {
    if (spec[list] === undefined) continue;
    if (!Array.isArray(spec[list])) {
      problems.push(`"${list}" must be an array.`);
      continue;
    }
    spec[list].forEach((item, i) => {
      if (typeof item === 'string') return;
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        problems.push(`${list} item ${i + 1} must be a name or an object.`);
        return;
      }
      for (const key of Object.keys(item)) {
        if (!keys.includes(key)) problems.push(`Unknown key "${key}" in ${list} item ${i + 1}; expected ${keys.join(', ')}.`);
      }
    });
  }
  return problems;
}

/** Normalize the loose spec forms (bare strings) into objects. */
export function normalizeSpec(spec = {}) {
  const select = (spec.select ?? []).map((s) => (typeof s === 'string' ? { field: s } : { ...s }));
  const where = (spec.where ?? []).map((w) => (typeof w === 'string' ? { filter: w } : { ...w }));
  const orderBy = (spec.orderBy ?? []).map((o) => (typeof o === 'string' ? { field: o } : { ...o }));
  return { select, where, orderBy };
}

/**
 * Build SQL for a spec.
 * With an empty select list, every non-filter field is selected (the original Query Coder behaviour).
 *
 * @param {import('./config.js').Config} config
 * @param {QuerySpec} [spec]
 * @returns {{ sql: string, joins: number[] }}
 * @throws {QueryError} when the spec has unknown keys, or names fields that do not exist or are used in the wrong place.
 */
export function buildQuery(config, spec = {}) {
  const problems = specProblems(spec);
  if (problems.length) throw new QueryError(problems);
  const { select, where, orderBy } = normalizeSpec(spec);
  const byName = new Map(config.fields.map((f) => [f.select_as, f]));
  const errors = [];

  const lookup = (name, role) => {
    const f = byName.get(name);
    if (!f) {
      errors.push(`Unknown ${role} "${name}".`);
      return null;
    }
    return f;
  };

  // SELECT
  let picks = select;
  if (picks.length === 0) {
    picks = config.fields.filter((f) => !f.where_only).map((f) => ({ field: f.select_as }));
  }
  const selectSql = [];
  const groupBy = [];
  const orderSql = [];
  const needed = new Set();
  let aggregate = false;

  for (const item of picks) {
    const f = lookup(item.field, 'field');
    if (!f) continue;
    if (f.where_only) {
      errors.push(`"${item.field}" is a filter; put it under "where", not "select".`);
      continue;
    }
    const alias = (item.as ?? f.select_as).trim();
    if (!alias) {
      errors.push(`Field "${item.field}" needs a non-empty alias.`);
      continue;
    }
    selectSql.push(needsAlias(f, alias) ? `${f.query_select} AS ${quoteAlias(alias, config.dialect)}` : f.query_select);
    if (f.requires_group_by) aggregate = true;
    else if (f.query_group_by.trim()) groupBy.push(f.query_group_by);
    addJoin(f, needed);
    if (item.orderBy) orderSql.push(orderTerm(f, item.orderBy));
  }

  // Sort fields that aren't selected still take part in grouping: sorting on an aggregate makes the query
  // grouped, and in a grouped query a plain sort field must be in GROUP BY.
  const sortOnly = [];
  for (const item of orderBy) {
    const f = lookup(item.field, 'order-by field');
    if (!f) continue;
    if (f.where_only) {
      errors.push(`"${item.field}" is a filter and cannot be used in ORDER BY.`);
      continue;
    }
    orderSql.push(orderTerm(f, item.dir ?? true));
    addJoin(f, needed);
    sortOnly.push(f);
  }
  if (sortOnly.some((f) => f.requires_group_by)) aggregate = true;
  for (const f of sortOnly) if (!f.requires_group_by && f.query_group_by.trim()) groupBy.push(f.query_group_by);

  // WHERE
  const whereSql = [];
  for (const item of where) {
    const f = lookup(item.filter, 'filter');
    if (!f) continue;
    if (!f.where_clause.trim()) {
      errors.push(`"${item.filter}" has no where_clause, so it cannot be used as a filter.`);
      continue;
    }
    const filled = fillClause(f, valuesOf(item), config.dialect);
    if (filled.errors.length) {
      errors.push(...filled.errors.map((e) => `Filter "${item.filter}": ${e}`));
      continue;
    }
    whereSql.push(filled.sql);
    addJoin(f, needed);
  }

  if (errors.length) throw new QueryError(errors);

  // FROM: base table, every needed join, and their dependencies (transitively).
  const statements = joinStatements(config);
  const base = Math.min(...statements.keys());
  if (Number.isFinite(base)) needed.add(base);
  const deps = joinDependencies(config);
  const queue = [...needed];
  while (queue.length) {
    const j = queue.pop();
    for (const d of deps.get(j) ?? []) {
      if (!needed.has(d)) {
        needed.add(d);
        queue.push(d);
      }
    }
  }
  const joins = [...needed].sort((a, b) => a - b);
  const missing = joins.filter((j) => !statements.has(j));
  if (missing.length) throw new QueryError(missing.map((j) => `Join ${j} is needed but no field defines its join_statement.`));
  const fromSql = joins.map((j) => statements.get(j));

  let sql = 'SELECT\n' + selectSql.join(',\n') + '\nFROM\n' + fromSql.join('\n');
  const w = unique(whereSql.filter((s) => s.trim()));
  if (w.length) sql += '\nWHERE\n' + w.join('\nAND ');
  const g = unique(groupBy);
  if (aggregate && g.length) sql += '\nGROUP BY\n' + g.join(',\n');
  const o = unique(orderSql);
  if (o.length) sql += '\nORDER BY\n' + o.join(',\n');
  return { sql: sql + ';', joins };
}

// "tables.TABLE_NAME AS TABLE_NAME" is redundant; skip AS when the alias equals the column name.
function needsAlias(f, alias) {
  if (f.requires_group_by) return true;
  const segments = f.query_select.trim().split('.');
  return segments[segments.length - 1] !== alias;
}

// ------------------------------------------------------------------ filter values
//
// A where_clause takes values in one of two styles:
//   ?            one value, pasted in place of every ? (the original behaviour)
//   ?1, ?2, ...  one value per number, e.g. "orders.ordered_at BETWEEN ?1 AND ?2"
// A placeholder left blank stays in the SQL as a bind parameter (?).
//
// A filter may set value_type. Typed values are checked and quoted for the config's dialect, so people type
// paid or 2026-01-31 instead of 'paid' or DATE '2026-01-31'. A value already written as a SQL literal is
// used as typed, so saved queries from before a config gained value_type still build the same SQL.

/** Allowed value_type values. */
export const VALUE_TYPES = Object.freeze(['text', 'number', 'date', 'text_list', 'number_list', 'date_list']);

/**
 * The value inputs a filter takes: [] for none, ['?'] for one value, or ['?1', '?2', ...].
 * @param {string} clause
 */
export function placeholderSlots(clause) {
  const numbered = new Set();
  let plain = false;
  for (const m of String(clause).matchAll(/\?(\d*)/g)) {
    if (m[1]) numbered.add(Number(m[1]));
    else plain = true;
  }
  if (numbered.size) return [...numbered].sort((a, b) => a - b).map((n) => `?${n}`);
  return plain ? ['?'] : [];
}

function valuesOf(item) {
  const list = Array.isArray(item.values) ? item.values : item.value === undefined ? [] : [item.value];
  return Array.from(list, (v) => (v === undefined || v === null ? '' : String(v)));
}

function fillClause(f, values, dialect) {
  const type = f.value_type ?? '';
  const errors = [];
  const render = (raw, label) => {
    if (raw === '') return '?';
    if (!type) return raw;
    const r = formatValue(raw, type, dialect);
    if (r.error) errors.push(label ? `${label} ${r.error}` : r.error);
    return r.sql;
  };
  if (/\?\d/.test(f.where_clause)) {
    const done = new Map();
    const sql = f.where_clause.replace(/\?(\d+)/g, (_, n) => {
      if (!done.has(n)) done.set(n, render(values[Number(n) - 1] ?? '', `?${n}`));
      return done.get(n);
    });
    return { sql, errors };
  }
  const value = values[0] ?? '';
  if (value === '') return { sql: f.where_clause, errors };
  const sql = render(value);
  return { sql: f.where_clause.replaceAll('?', () => sql), errors };
}

const NUMBER = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
const DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])([ T]([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,9})?)?)?$/;
const STRING_LITERAL = /^'(?:[^']|'')*'$/s;
const STRING_LITERAL_LIST = /^'(?:[^']|'')*'(\s*,\s*'(?:[^']|'')*')*$/s;
const DATE_LITERAL = /^((DATE|TIMESTAMP)\s*)?'[^']*'$/i;

/**
 * Check and quote one value typed for a filter.
 * @param {string} raw
 * @param {string} type  one of VALUE_TYPES
 * @param {string} [dialect]
 * @returns {{ sql: string, error?: string }}
 */
export function formatValue(raw, type, dialect = '') {
  if (!type.endsWith('_list')) return formatOne(raw, type, dialect);
  const base = type.slice(0, -'_list'.length);
  const s = raw.trim();
  if (base !== 'number' && STRING_LITERAL_LIST.test(s)) return { sql: s };
  const items = s.split(',').map((x) => x.trim()).filter(Boolean);
  if (!items.length) return { sql: raw, error: 'expects one or more values separated by commas' };
  const out = items.map((x) => formatOne(x, base, dialect));
  const bad = out.find((r) => r.error);
  return bad ? { sql: raw, error: bad.error } : { sql: out.map((r) => r.sql).join(', ') };
}

function formatOne(raw, type, dialect) {
  const s = raw.trim();
  if (type === 'number') return NUMBER.test(s) ? { sql: s } : { sql: raw, error: `expects a number, got "${s}"` };
  if (type === 'date') {
    if (DATE_LITERAL.test(s)) return { sql: s };
    if (!DATE.test(s)) return { sql: raw, error: `expects a date like 2026-01-31 (optionally with a time), got "${s}"` };
    if (family(dialect) === 'oracle') return { sql: s.length > 10 ? `TIMESTAMP '${s.replace('T', ' ')}'` : `DATE '${s}'` };
    return { sql: `'${s}'` };
  }
  // text: used exactly as typed, inside quotes, unless it is already one string literal.
  if (STRING_LITERAL.test(s)) return { sql: s };
  if (family(dialect) === 'backtick') return { sql: `'${raw.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'` };
  return { sql: `'${raw.replaceAll("'", "''")}'` };
}

/** Group dialect names by how they quote. */
function family(dialect) {
  const d = String(dialect).toLowerCase().replace(/[^a-z]/g, '');
  if (/postgres|^pg$/.test(d)) return 'postgres';
  if (/mysql|mariadb|bigquery|databricks|spark|hive/.test(d)) return 'backtick';
  if (/tsql|sqlserver|mssql|azuresql|synapse|sybase/.test(d)) return 'tsql';
  if (/oracle/.test(d)) return 'oracle';
  return 'ansi';
}

// Words most databases refuse as a bare alias. PostgreSQL accepts any keyword after AS, so it is exempt.
const RESERVED = new Set(
  `ALL ALTER AND ANY AS ASC BETWEEN BY CASE CAST CHECK COLUMN CONSTRAINT CREATE CROSS CURRENT_DATE
  CURRENT_TIME CURRENT_TIMESTAMP CURRENT_USER DEFAULT DELETE DESC DISTINCT DROP ELSE END EXCEPT EXISTS
  FALSE FETCH FOR FOREIGN FROM FULL GRANT GROUP HAVING IN INNER INSERT INTERSECT INTO IS JOIN KEY LEFT
  LIKE LIMIT NATURAL NOT NULL OF OFFSET ON OR ORDER OUTER PRIMARY REFERENCES RIGHT SELECT SESSION_USER
  SET SOME TABLE THEN TO TRUE UNION UNIQUE UPDATE USER USING VALUES WHEN WHERE WITH`.split(/\s+/),
);

// Plain identifiers are written as typed, so existing SQL stays byte-for-byte the same. Anything else
// (spaces, punctuation, a leading digit, a reserved word) is quoted in the config's dialect, keeping the
// alias's case. An alias the user already wrapped in quotes, backticks or brackets is left alone.
function quoteAlias(alias, dialect = '') {
  if (/^(".*"|`.*`|\[.*\])$/s.test(alias)) return alias;
  const fam = family(dialect);
  const plain = /^[\p{L}_][\p{L}\p{N}_$]*$/u.test(alias);
  const reserved = RESERVED.has(alias.toUpperCase()) && fam !== 'postgres';
  if (plain && !reserved) return alias;
  if (fam === 'backtick') return '`' + alias.replaceAll('`', '``') + '`';
  if (fam === 'tsql') return '[' + alias.replaceAll(']', ']]') + ']';
  return '"' + alias.replaceAll('"', '""') + '"';
}

function orderTerm(f, dir) {
  return typeof dir === 'string' && dir.toLowerCase() === 'desc' ? `${f.query_select} DESC` : f.query_select;
}

function addJoin(f, needed) {
  if (f.join_num_order !== null) needed.add(f.join_num_order);
  f.depends_on_join_num.forEach((d) => needed.add(d));
}

function joinStatements(config) {
  const map = new Map();
  for (const f of config.fields) {
    if (f.join_num_order !== null && f.join_statement.trim() && !map.has(f.join_num_order)) {
      map.set(f.join_num_order, f.join_statement);
    }
  }
  return map;
}

function joinDependencies(config) {
  const map = new Map();
  for (const f of config.fields) {
    if (f.join_num_order === null) continue;
    const set = map.get(f.join_num_order) ?? new Set();
    f.depends_on_join_num.forEach((d) => d !== f.join_num_order && set.add(d));
    map.set(f.join_num_order, set);
  }
  return map;
}

function unique(arr) {
  return [...new Set(arr)];
}

/**
 * Produce the compact, canonical form of a spec (used for saving and URLs).
 * @param {QuerySpec} spec
 */
export function compactSpec(spec) {
  const { select, where, orderBy } = normalizeSpec(spec);
  const out = {};
  if (select.length) {
    out.select = select.map((s) => {
      const hasAlias = s.as !== undefined && s.as !== s.field;
      if (!hasAlias && !s.orderBy) return s.field;
      const o = { field: s.field };
      if (hasAlias) o.as = s.as;
      if (s.orderBy) o.orderBy = s.orderBy === true ? 'asc' : s.orderBy;
      return o;
    });
  }
  if (where.length) {
    out.where = where.map((w) => {
      const values = valuesOf(w);
      while (values.length && values.at(-1) === '') values.pop();
      if (values.length === 0) return w.filter;
      if (values.length === 1) return { filter: w.filter, value: values[0] };
      return { filter: w.filter, values };
    });
  }
  if (orderBy.length) out.orderBy = orderBy.map((o) => (o.dir && o.dir !== 'asc' ? { field: o.field, dir: o.dir } : o.field));
  return out;
}

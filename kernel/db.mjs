// kernel/db.mjs — D1 query builder
// SQL is generated with bound parameters; identifiers are quoted.
// Raw fragments (selectRaw/whereRaw/havingRaw) accept explicit bindings — the
// caller owns their safety (documented trust boundary).

// The operators Laravel accepts (Query/Builder.php:249-253 - `$operators`):
// '<=>' and 'IS'/'IS NOT' are in that list, so a rule with them is a legal
// query there. The 2-ARGUMENT form is different: Laravel's
// prepareValueAndOperator() makes the operator '=' and the given operator the
// VALUE (`where('c', 'IS')` is `c = 'IS'`).
const ALLOWED_OPS = new Set([
  '=', '!=', '<>', '<', '>', '<=', '>=', '<=>', 'LIKE', 'NOT LIKE', 'IS', 'IS NOT',
]);
const ALLOWED_JOIN_OPS = new Set(['=', '!=', '<>', '<', '>', '<=', '>=']);

/**
 * A JS Date as the grammar's date format, 'Y-m-d H:i:s' — the exact text a
 * SQLite/D1 TEXT column stores. Laravel's Connection::prepareBindings() binds a
 * DateTimeInterface this way; an ISO string ('2024-01-02T03:04:05.000Z') never
 * matches the stored column. The rule was written 13 times across the ports and
 * this module; a fix to one copy silently missed the others (#697).
 */
export function dateToSqlite(d) {
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * A nullable date input as 'Y-m-d H:i:s', or null when absent/unparseable —
 * the shape a webhook payload's timestamp field takes before it is bound.
 * Written byte-identically in cashier-paddle.mjs and lemonsqueezy.mjs.
 */
export function sqliteOrNull(v) {
  if (!v) return null;
  const d = new Date(v);
  return isNaN(d.getTime()) ? null : dateToSqlite(d);
}

// D1/SQLite only bind null | number | string | ArrayBuffer. Normalize the JS
// values the builder accepts so callers can pass idiomatic JS: booleans become
// 1/0 (a raw JS boolean throws in node:sqlite and is rejected by D1), Dates
// become ISO strings, undefined becomes null. An int64 that the compiled
// runtime carries as BigInt is bound as its decimal string (SQLite's numeric
// affinity parses it back to the exact INTEGER).
function bindValue(value) {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'bigint') return value.toString();
  // A date attribute READ is a Carbon value: Laravel's
  // `Connection::prepareBindings()` binds a DateTimeInterface with the
  // grammar's date format ('Y-m-d H:i:s'), which is exactly the stored text.
  if (value && typeof value === 'object' && value.__lwDateValue === true) return value._raw;
  if (value instanceof Date) return dateToSqlite(value);
  if (value === undefined) return null;
  return value;
}

// D1 hands every SQLite INTEGER column to JS as a Number, which silently
// rounds values above 2^53. SQLite's own CAST(col AS TEXT) keeps the exact
// digits, so schema-aware reads select integer-affinity columns as TEXT and
// decode them here: safe integers become Numbers (matching PDO), larger ones
// stay BigInt for exact PHP string cast / arithmetic / JSON.
const schemaCache = new WeakMap();
function decodeSqlInt(text) {
  if (typeof text !== 'string') return text;
  if (!/^-?\d+$/.test(text)) return text;
  const bi = BigInt(text);
  const n = Number(bi);
  if (Number.isSafeInteger(n) && BigInt(n) === bi) return n;
  return bi;
}
async function tableColumns(db, table) {
  if (!db || typeof db.prepare !== 'function') return null;
  let byTable = schemaCache.get(db);
  if (!byTable) { byTable = new Map(); schemaCache.set(db, byTable); }
  if (byTable.has(table)) return byTable.get(table);
  const p = (async () => {
    try {
      const stmt = db.prepare(`PRAGMA table_info(${quoteIdent(table)})`);
      const res = await stmt.all();
      const rows = Array.isArray(res) ? res : (res && Array.isArray(res.results) ? res.results : null);
      if (!rows || !rows.length) return null;
      return rows.map((r) => ({ name: r.name, integer: /INT/i.test(String(r.type || '')) }));
    } catch {
      return null;
    }
  })();
  byTable.set(table, p);
  return p;
}
function quoteIdent(name) {
  // Supports `table.column` dot notation → `"table"."column"`.
  return String(name)
    .split('.')
    .map((part) => '"' + part.replace(/"/g, '""') + '"')
    .join('.');
}

/**
 * `is_numeric($amount)` for the increment guard: an int/float (`NAN`/`INF` are
 * PHP floats too, and the value is bound as-is) or a numeric STRING - leading
 * and trailing whitespace allowed, one sign, a decimal point, an exponent. No
 * hex (`is_numeric('0x1A')` is false in PHP 8), no separator, `''` no.
 */
const NUMERIC_AMOUNT = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function assertNumericAmount(amount, method = 'increment') {
  if (typeof amount === 'number' || typeof amount === 'bigint') return;
  if (typeof amount === 'string' && NUMERIC_AMOUNT.test(amount.trim())) return;
  const err = new Error(`Non-numeric value passed to ${method} method.`);
  err.name = 'InvalidArgumentException';
  err.phpClass = 'InvalidArgumentException';
  throw err;
}

function isPlainObject(v) {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

// PHP truthiness for a scalar a database driver can hand back ('0', 0, 0.0,
// '', null, false are falsy; NaN and every other value are truthy). Used where
// Laravel applies a PHP `?:` to a raw driver value (Query/Builder::sum()).
function phpFalsyScalar(value) {
  if (value === null || value === undefined || value === false) return true;
  if (typeof value === 'number') return value === 0;
  return value === '' || value === '0';
}

// Normalize the (column, operatorOrValue, value) trio used by where-like APIs.
function normalizeOp(operatorOrValue, value) {
  let operator = '=';
  let val = operatorOrValue;
  if (value !== undefined) {
    operator = String(operatorOrValue).toUpperCase();
    val = value;
    if (!ALLOWED_OPS.has(operator)) throw new Error('unsupported operator: ' + operator);
  }
  return { operator, val };
}

export class QueryBuilder {
  constructor(db, table) {
    this.db = db;
    this.table = String(table);
    this.columns = ['*'];
    this.wheres = [];
    this.joins = [];
    this.groups = [];
    this.havings = [];
    this.order = [];
    this.distinctValue = false;
    this.limitValue = null;
    this.offsetValue = null;
    this.model = null;
    this._hasSelect = false;
    this._unions = [];
    this._unionTail = null;
  }

  select(...columns) {
    this.columns = columns.length ? columns.map((c) => String(c)) : ['*'];
    this._hasSelect = true;
    return this;
  }

  selectRaw(sql, params = []) {
    if (!this._hasSelect && this.columns.length === 1 && this.columns[0] === '*') this.columns = [];
    this.columns.push({ raw: String(sql), params: [...params] });
    this._hasSelect = true;
    return this;
  }

  from(table) {
    this.table = String(table);
    return this;
  }

  distinct() {
    this.distinctValue = true;
    return this;
  }

  where(column, operatorOrValue, value) {
    // where(fn) → nested group, mirroring Laravel's closure grouping.
    if (typeof column === 'function') return this.whereGroup(column, 'and');
    return this._whereBasic('and', column, operatorOrValue, value);
  }
  orWhere(column, operatorOrValue, value) {
    if (typeof column === 'function') return this.whereGroup(column, 'or');
    return this._whereBasic('or', column, operatorOrValue, value);
  }
  _whereBasic(boolean, column, operatorOrValue, value) {
    let operator = '=';
    let val = operatorOrValue;
    if (value !== undefined) {
      operator = String(operatorOrValue).toUpperCase();
      val = value;
      if (!ALLOWED_OPS.has(operator)) throw new Error('unsupported where operator: ' + operator);
    }
    // Laravel's where() (Query/Builder.php:988-991): a NULL value is not a
    // comparison - `col = NULL` never matches a row - it is a where-null
    // clause, and '!=' / '<>' make it `IS NOT NULL`. An operator that cannot
    // compare with NULL at all is an illegal combination
    // (InvalidArgumentException).
    if (val === null) {
      // Laravel's invalidOperatorAndValue() (Query/Builder.php:1083-1087): a
      // NULL value with an operator outside ['=', '<=>', '<>', '!='] is an
      // illegal combination (Laravel throws).
      if (operator !== '=' && operator !== '<=>' && operator !== '!=' && operator !== '<>') {
        throw new Error('Illegal operator and value combination.');
      }
      return this._whereNull(boolean, operator === '!=' || operator === '<>' ? 'notNull' : 'null', column);
    }
    this.wheres.push({ type: 'basic', boolean, column: String(column), operator, value: val });
    return this;
  }

  whereIn(column, values) {
    return this._whereIn('and', column, values);
  }
  orWhereIn(column, values) {
    return this._whereIn('or', column, values);
  }
  whereNotIn(column, values) {
    return this._whereNotIn('and', column, values);
  }
  orWhereNotIn(column, values) {
    return this._whereNotIn('or', column, values);
  }
  _whereIn(boolean, column, values) {
    if (!Array.isArray(values)) throw new Error('whereIn expects an array');
    this.wheres.push({ type: 'in', boolean, column: String(column), values: [...values] });
    return this;
  }
  _whereNotIn(boolean, column, values) {
    if (!Array.isArray(values)) throw new Error('whereNotIn expects an array');
    this.wheres.push({ type: 'notIn', boolean, column: String(column), values: [...values] });
    return this;
  }

  whereNull(column) {
    return this._whereNull('and', 'null', column);
  }
  orWhereNull(column) {
    return this._whereNull('or', 'null', column);
  }
  whereNotNull(column) {
    return this._whereNull('and', 'notNull', column);
  }
  orWhereNotNull(column) {
    return this._whereNull('or', 'notNull', column);
  }
  _whereNull(boolean, type, column) {
    this.wheres.push({ type, boolean, column: String(column) });
    return this;
  }

  whereLike(column, value) {
    return this._whereBasic('and', column, 'LIKE', value);
  }
  whereNotLike(column, value) {
    return this._whereBasic('and', column, 'NOT LIKE', value);
  }

  // Date-part filters. SQLite has no YEAR()/MONTH(); use date()/strftime().
  // date()/time()/strftime() return TEXT, so a bound JS number must be bound as
  // a string: drivers may bind numbers as REAL/INTEGER and `'2024' = 2024.0`
  // never matches (verified against node:sqlite/D1 semantics).
  whereDate(column, operatorOrValue, value) {
    return this._whereDatePart('and', (c) => `date(${quoteIdent(c)})`, column, operatorOrValue, value);
  }
  orWhereDate(column, operatorOrValue, value) {
    return this._whereDatePart('or', (c) => `date(${quoteIdent(c)})`, column, operatorOrValue, value);
  }
  whereYear(column, operatorOrValue, value) {
    return this._whereDatePart('and', (c) => `strftime('%Y', ${quoteIdent(c)})`, column, operatorOrValue, value, 4);
  }
  whereMonth(column, operatorOrValue, value) {
    return this._whereDatePart('and', (c) => `strftime('%m', ${quoteIdent(c)})`, column, operatorOrValue, value, 2);
  }
  whereDay(column, operatorOrValue, value) {
    return this._whereDatePart('and', (c) => `strftime('%d', ${quoteIdent(c)})`, column, operatorOrValue, value, 2);
  }
  whereTime(column, operatorOrValue, value) {
    return this._whereDatePart('and', (c) => `time(${quoteIdent(c)})`, column, operatorOrValue, value);
  }
  _whereDatePart(boolean, fn, column, operatorOrValue, value, pad = 0) {
    const { operator, val } = normalizeOp(operatorOrValue, value);
    // Stringify + zero-pad the bound value: date()/strftime()/time() return
    // TEXT (`%m`/`%d` are zero-padded), and some drivers (node:sqlite; D1
    // historically) bind JS numbers as REAL, which would make CAST(? AS TEXT)
    // yield '2024.0'/'2' and never match '2024'/'02'.
    const bound = pad > 0 && val != null && val !== '' ? String(val).padStart(pad, '0') : val;
    this.wheres.push({ type: 'raw', boolean, sql: `${fn(column)} ${operator} CAST(? AS TEXT)`, params: [bound] });
    return this;
  }

  // PHP's `whereBetween($col, $values)` pushes `cleanBindings($values)`, so a
  // SHORT list is legal: `whereBetween('id', [1])` binds ONE value for
  // `between ? and ?`, and SQLite reads the missing parameter as NULL - the
  // query matches nothing (probed on PHP 8.3 + SQLite: `[1]` -> 0 rows, `[]` ->
  // 0 rows, `[1,2,3]` -> the first two). The executor binds an absent bound as
  // null (`bindValue`), which reproduces exactly that.
  whereBetween(column, [min, max]) {
    this.wheres.push({ type: 'between', boolean: 'and', column: String(column), min, max });
    return this;
  }
  whereNotBetween(column, [min, max]) {
    this.wheres.push({ type: 'notBetween', boolean: 'and', column: String(column), min, max });
    return this;
  }

  whereColumn(first, operator = '=', second) {
    if (second === undefined) { second = operator; operator = '='; }
    const op = String(operator).toUpperCase();
    if (!ALLOWED_JOIN_OPS.has(op)) throw new Error('unsupported whereColumn operator: ' + op);
    this.wheres.push({ type: 'column', boolean: 'and', first: String(first), operator: op, second: String(second) });
    return this;
  }

  whereRaw(sql, params = []) {
    this.wheres.push({ type: 'raw', boolean: 'and', sql: String(sql), params: [...params] });
    return this;
  }
  orWhereRaw(sql, params = []) {
    this.wheres.push({ type: 'raw', boolean: 'or', sql: String(sql), params: [...params] });
    return this;
  }

  whereExists(term, boolean = 'and') {
    if (typeof term !== 'function') throw new Error('whereExists expects a function');
    const sub = new QueryBuilder(this.db, this.table);
    term(sub);
    this.wheres.push({ type: 'exists', boolean, query: sub, not: false });
    return this;
  }
  whereNotExists(term, boolean = 'and') {
    if (typeof term !== 'function') throw new Error('whereNotExists expects a function');
    const sub = new QueryBuilder(this.db, this.table);
    term(sub);
    this.wheres.push({ type: 'exists', boolean, query: sub, not: true });
    return this;
  }
  orWhereExists(term) {
    return this.whereExists(term, 'or');
  }
  orWhereNotExists(term) {
    return this.whereNotExists(term, 'or');
  }

  union(other) {
    if (!(other instanceof QueryBuilder)) throw new Error('union expects a QueryBuilder');
    this._unionTail ??= { order: [], limitValue: null, offsetValue: null };
    this._unions.push({ query: other, all: false });
    return this;
  }
  unionAll(other) {
    if (!(other instanceof QueryBuilder)) throw new Error('unionAll expects a QueryBuilder');
    this._unionTail ??= { order: [], limitValue: null, offsetValue: null };
    this._unions.push({ query: other, all: true });
    return this;
  }

  whereGroup(cb, boolean = 'and') {
    const sub = new QueryBuilder(this.db, this.table);
    cb(sub);
    this.wheres.push({ type: 'group', boolean, wheres: sub.wheres });
    return this;
  }
  orWhereGroup(cb) {
    return this.whereGroup(cb, 'or');
  }

  join(table, first, operator, second) {
    return this._join('INNER', table, first, operator, second);
  }
  innerJoin(table, first, operator, second) {
    return this._join('INNER', table, first, operator, second);
  }
  leftJoin(table, first, operator, second) {
    return this._join('LEFT', table, first, operator, second);
  }
  rightJoin(table, first, operator, second) {
    return this._join('RIGHT', table, first, operator, second);
  }
  _join(kind, table, first, operator, second) {
    const op = String(operator).toUpperCase();
    if (!ALLOWED_JOIN_OPS.has(op)) throw new Error('unsupported join operator: ' + op);
    this.joins.push({ kind, table: String(table), first: String(first), operator: op, second: String(second) });
    return this;
  }

  groupBy(...columns) {
    for (const c of columns) {
      if (Array.isArray(c)) this.groups.push(...c.map(String));
      else this.groups.push(String(c));
    }
    return this;
  }

  having(column, operatorOrValue, value) {
    let operator = '=';
    let val = operatorOrValue;
    if (value !== undefined) {
      operator = String(operatorOrValue).toUpperCase();
      val = value;
      if (!ALLOWED_OPS.has(operator)) throw new Error('unsupported having operator: ' + operator);
    }
    this.havings.push({ type: 'basic', boolean: 'and', column: String(column), operator, value: val });
    return this;
  }
  havingRaw(sql, params = []) {
    this.havings.push({ type: 'raw', boolean: 'and', sql: String(sql), params: [...params] });
    return this;
  }

  orderBy(column, direction = 'asc') {
    // Laravel's orderBy (Query/Builder.php:3042-3062): the direction must be
    // 'asc' or 'desc' - anything else is an InvalidArgumentException (a 500
    // there). The edge used to answer ANY direction as ASC: a different row
    // order, silently.
    const dir = String(direction).toLowerCase();
    if (dir !== 'asc' && dir !== 'desc') {
      throw new Error('Order direction must be "asc" or "desc".');
    }
    (this._unionTail ?? this).order.push({ column: String(column), direction: dir.toUpperCase() });
    return this;
  }
  orderByDesc(column) { return this.orderBy(column, 'desc'); }
  latest(column = 'created_at') { return this.orderByDesc(column); }
  oldest(column = 'created_at') { return this.orderBy(column, 'asc'); }

  limit(n) {
    (this._unionTail ?? this).limitValue = Number(n);
    return this;
  }
  offset(n) {
    (this._unionTail ?? this).offsetValue = Number(n);
    return this;
  }

  asModel(model) {
    this.model = model;
    return this;
  }

  clone() {
    const c = new QueryBuilder(this.db, this.table);
    c.columns = this.columns.map((col) => (isPlainObject(col) ? { raw: col.raw, params: [...col.params] } : col));
    c.wheres = cloneWheres(this.wheres);
    c.joins = this.joins.map((j) => ({ ...j }));
    c.groups = [...this.groups];
    c.havings = cloneWheres(this.havings);
    c.order = this.order.map((o) => ({ ...o }));
    c.distinctValue = this.distinctValue;
    c.limitValue = this.limitValue;
    c.offsetValue = this.offsetValue;
    c.model = this.model;
    c._hasSelect = this._hasSelect;
    c._unions = (this._unions || []).map((u) => ({ query: u.query.clone(), all: u.all }));
    if (this._unionTail) {
      c._unionTail = { ...this._unionTail, order: this._unionTail.order.map((o) => ({ ...o })) };
    }
    return c;
  }

  _whereSql(params) {
    return renderClauses(this.wheres, params);
  }

  _havingSql(params) {
    return renderClauses(this.havings, params, 'HAVING');
  }

  _joinSql() {
    if (!this.joins.length) return '';
    return this.joins
      .map((j) => ` ${j.kind} JOIN ${quoteIdent(j.table)} ON ${quoteIdent(j.first)} ${j.operator} ${quoteIdent(j.second)}`)
      .join('');
  }

  _columnsSql(params) {
    const cols = [];
    for (const c of this.columns) {
      if (isPlainObject(c)) {
        for (const p of c.params) params.push(p);
        cols.push(c.raw);
      } else if (c === '*') {
        cols.push('*');
      } else {
        cols.push(quoteIdent(c));
      }
    }
    return cols.join(', ');
  }

  _groupSql() {
    if (!this.groups.length) return '';
    return ' GROUP BY ' + this.groups.map(quoteIdent).join(', ');
  }

  _tailSql(params, { order, limitValue, offsetValue } = this) {
    let sql = '';
    if (order.length) {
      sql += ' ORDER BY ' + order.map((o) => `${quoteIdent(o.column)} ${o.direction}`).join(', ');
    }
    if (limitValue != null) {
      sql += ' LIMIT ?';
      params.push(limitValue);
    } else if (offsetValue != null) {
      sql += ' LIMIT -1';
    }
    if (offsetValue != null) {
      sql += ' OFFSET ?';
      params.push(offsetValue);
    }
    return sql;
  }

  toSql() {
    const params = [];
    const cols = this._columnsSql(params);
    let sql = `SELECT ${this.distinctValue ? 'DISTINCT ' : ''}${cols} FROM ${quoteIdent(this.table)}`;
    sql += this._joinSql();
    sql += renderClauses(this.wheres, params);
    sql += this._groupSql();
    sql += renderClauses(this.havings, params, 'HAVING');
    sql += this._tailSql(params);
    if (this._unions && this._unions.length) {
      const parts = [`SELECT * FROM (${sql})`];
      for (const u of this._unions) {
        const sub = u.query.toSql();
        params.push(...sub.params);
        parts.push((u.all ? ' UNION ALL ' : ' UNION ') + `SELECT * FROM (${sub.sql})`);
      }
      sql = parts.join('') + this._tailSql(params, this._unionTail);
    }
    return { sql, params };
  }

  _prepare(sql, params) {
    const stmt = this.db.prepare(sql);
    const bound = params.map(bindValue);
    return bound.length ? stmt.bind(...bound) : stmt;
  }

  async _exactSelect() {
    if (this.joins.length || this._unions.length || this.groups.length || this.havings.length) return null;
    const cols = await tableColumns(this.db, this.table);
    if (!cols || !cols.some((c) => c.integer)) return null;
    const byName = new Map(cols.map((c) => [c.name, c]));
    const selectList = [];
    const castNames = [];
    const castExpr = (name) => {
      const c = byName.get(name);
      if (c && c.integer) {
        castNames.push(name);
        return `CAST(${quoteIdent(name)} AS TEXT) AS ${quoteIdent(name)}`;
      }
      return quoteIdent(name);
    };
    for (const col of this.columns) {
      if (col === '*') {
        for (const c of cols) selectList.push(castExpr(c.name));
      } else if (isPlainObject(col)) {
        return null;
      } else {
        if (!byName.has(col)) return null;
        selectList.push(castExpr(col));
      }
    }
    if (!castNames.length) return null;
    const params = [];
    const colsSql = selectList.join(', ');
    let sql = `SELECT ${this.distinctValue ? 'DISTINCT ' : ''}${colsSql} FROM ${quoteIdent(this.table)}`;
    sql += renderClauses(this.wheres, params);
    sql += this._tailSql(params);
    return { sql, params, castNames };
  }

  _decodeRows(rows, castNames) {
    if (!castNames || !castNames.length) return rows;
    const castSet = new Set(castNames);
    const decodeRow = (row) => {
      if (!row || typeof row !== 'object') return row;
      const out = {};
      for (const [k, v] of Object.entries(row)) {
        out[k] = castSet.has(k) ? decodeSqlInt(v) : v;
      }
      return out;
    };
    if (this.model) return rows.map((row) => new this.model(decodeRow(row)));
    return rows.map(decodeRow);
  }

  async get() {
    let exact = null;
    try { exact = await this._exactSelect(); } catch { exact = null; }
    const { sql, params } = exact || this.toSql();
    const stmt = this._prepare(sql, params);
    const res = await stmt.all();
    const rows = (res && Array.isArray(res.results)) ? res.results : [];
    const decoded = exact ? this._decodeRows(rows, exact.castNames) : rows;
    if (exact) return decoded;
    if (this.model) return rows.map((row) => new this.model(row));
    return rows;
  }

  async first() {
    const rows = await this.clone().limit(1).get();
    return rows.length ? rows[0] : null;
  }

  async count(column = '*') {
    const params = [];
    const agg = column === '*' ? '*' : quoteIdent(column);
    let sql = `SELECT COUNT(${agg}) AS "aggregate" FROM ${quoteIdent(this.table)}`;
    sql += this._joinSql();
    sql += renderClauses(this.wheres, params);
    sql += this._groupSql();
    sql += renderClauses(this.havings, params, 'HAVING');
    const stmt = this._prepare(sql, params);
    const res = await stmt.first();
    const row = res || {};
    return Number(row.aggregate ?? row['COUNT(*)'] ?? 0);
  }

  async _aggregate(fn, column) {
    const params = [];
    const colName = column === undefined || column === '*' ? '*' : String(column);
    let agg = colName === '*' ? '*' : quoteIdent(colName);
    let exactInt = false;
    if (colName !== '*' && (fn === 'MIN' || fn === 'MAX' || fn === 'SUM')) {
      try {
        const cols = await tableColumns(this.db, this.table);
        const c = cols && cols.find((x) => x.name === colName);
        if (c && c.integer) {
          exactInt = true;
        }
      } catch { /* schema unavailable: normal path */ }
    }
    const aggExpr = exactInt ? `CAST(${fn}(${agg}) AS TEXT)` : `${fn}(${agg})`;
    let sql = `SELECT ${aggExpr} AS "aggregate" FROM ${quoteIdent(this.table)}`;
    sql += this._joinSql();
    sql += renderClauses(this.wheres, params);
    sql += this._groupSql();
    sql += renderClauses(this.havings, params, 'HAVING');
    const stmt = this._prepare(sql, params);
    const res = await stmt.first();
    const row = res || {};
    // Laravel's aggregate() answers the driver value verbatim (Builder::aggregate
    // -> `$results[0]->aggregate`), so MIN/MAX over a TEXT column stays the raw
    // string ('007' stays '007', not 7) and an all-text SUM keeps SQLite's 0.
    // Number() here used to turn every non-numeric MIN/MAX into NaN.
    if (row.aggregate == null) return null;
    return exactInt ? decodeSqlInt(row.aggregate) : row.aggregate;
  }

  async sum(column) {
    // Laravel's sum() (Query/Builder.php:4099-4104): `$result = $this->aggregate(
    // __FUNCTION__, [$column]); return $result ?: 0;` - the driver value comes
    // back verbatim and only a PHP-falsy result ('0', 0, 0.0, null, '') becomes
    // the integer 0.
    const value = await this._aggregate('SUM', column);
    return phpFalsyScalar(value) ? 0 : value;
  }
  async avg(column) { return this._aggregate('AVG', column); }
  async min(column) { return this._aggregate('MIN', column); }
  async max(column) { return this._aggregate('MAX', column); }

  async exists() {
    const params = [];
    let sql = `SELECT 1 AS "e" FROM ${quoteIdent(this.table)}`;
    sql += this._joinSql();
    sql += renderClauses(this.wheres, params);
    sql += this._groupSql();
    sql += renderClauses(this.havings, params, 'HAVING');
    sql += ' LIMIT 1';
    const stmt = this._prepare(sql, params);
    const res = await stmt.first();
    return !!res;
  }

  async value(column) {
    const b = this.clone().select(String(column)).limit(1);
    let exact = null;
    try { exact = await b._exactSelect(); } catch { exact = null; }
    const { sql, params } = exact || b.toSql();
    const stmt = this._prepare(sql, params);
    const res = await stmt.first();
    if (!res) return null;
    const row = exact ? b._decodeRows([res], exact.castNames)[0] : res;
    if (this.model && typeof row.get === 'function') return row.get(column);
    return row[column];
  }

  async pluck(column) {
    const rows = await this.clone().select(String(column)).get();
    return rows.map((r) => (this.model && typeof r.get === 'function' ? r.get(column) : r[column]));
  }

  async insert(data) {
    if (!isPlainObject(data) || !Object.keys(data).length) throw new Error('insert expects a non-empty object');
    const columns = Object.keys(data);
    const sql = `INSERT INTO ${quoteIdent(this.table)} (${columns.map(quoteIdent).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`;
    const stmt = this._prepare(sql, Object.values(data));
    const res = await stmt.run();
    return { success: !!(res && res.success), changes: res?.meta?.changes ?? 0, lastInsertRowid: res?.meta?.last_row_id ?? null, meta: res?.meta ?? {} };
  }

  async update(data) {
    if (!isPlainObject(data) || !Object.keys(data).length) throw new Error('update expects a non-empty object');
    const columns = Object.keys(data);
    const params = Object.values(data);
    let sql = `UPDATE ${quoteIdent(this.table)} SET ${columns.map((c) => `${quoteIdent(c)} = ?`).join(', ')}`;
    if (this.limitValue != null && !this._unions.length) {
      // Laravel's SQLite grammar applies a limited update through a rowid subquery.
      const query = this.clone().select('rowid').toSql();
      sql += ` WHERE "rowid" IN (${query.sql})`;
      params.push(...query.params);
    } else {
      sql += renderClauses(this.wheres, params);
    }
    const stmt = this._prepare(sql, params);
    const res = await stmt.run();
    return { success: !!(res && res.success), changes: res?.meta?.changes ?? 0, meta: res?.meta ?? {} };
  }

  async delete() {
    const params = [];
    let sql = `DELETE FROM ${quoteIdent(this.table)}`;
    sql += renderClauses(this.wheres, params);
    const stmt = this._prepare(sql, params);
    const res = await stmt.run();
    return { success: !!(res && res.success), changes: res?.meta?.changes ?? 0, meta: res?.meta ?? {} };
  }

  async truncate() {
    const stmt = this.db.prepare(`DELETE FROM ${quoteIdent(this.table)}`);
    const res = await stmt.run();
    return { success: !!(res && res.success), changes: res?.meta?.changes ?? 0, meta: res?.meta ?? {} };
  }

  async insertGetId(data) {
    const res = await this.insert(data);
    return res.lastInsertRowid;
  }

  // SQLite/D1 upsert: multi-row INSERT ... ON CONFLICT (unique) DO UPDATE|NOTHING.
  async upsert(rows, uniqueBy, updateColumns) {
    const list = Array.isArray(rows) ? rows : [rows];
    if (!list.length) throw new Error('upsert expects at least one row');
    const columns = Object.keys(list[0]);
    const unique = Array.isArray(uniqueBy) ? uniqueBy.map(String) : [String(uniqueBy)];
    const update = (updateColumns == null ? [] : (Array.isArray(updateColumns) ? updateColumns : [updateColumns]))
      .map(String)
      .filter((c) => !unique.includes(c));
    const params = [];
    const tuples = list.map((row) => '(' + columns.map((c) => { params.push(row[c] ?? null); return '?'; }).join(', ') + ')');
    let sql = `INSERT INTO ${quoteIdent(this.table)} (${columns.map(quoteIdent).join(', ')}) VALUES ${tuples.join(', ')}`;
    sql += ` ON CONFLICT (${unique.map(quoteIdent).join(', ')}) `;
    if (update.length) sql += `DO UPDATE SET ${update.map((c) => `${quoteIdent(c)} = excluded.${quoteIdent(c)}`).join(', ')}`;
    else sql += 'DO NOTHING';
    const stmt = this._prepare(sql, params);
    const res = await stmt.run();
    return { success: !!(res && res.success), changes: res?.meta?.changes ?? 0, meta: res?.meta ?? {} };
  }

  // Laravel's base builder (`Query\Builder::increment()` :4495-4502 ->
  // `incrementEach()` :4513-4526): the column becomes `col = col + N` and the
  // `extra` values are ordinary bound SET entries. The BASE builder knows no
  // model, so it never adds a timestamp - the Eloquent builder does
  // (model.mjs, `Builder::addUpdatedAtColumn()`).
  // Laravel's `incrementOrDecrement()` (`Query\Builder::incrementOrDecrement()`
  // :4528-4560) opens with
  // `if (! is_numeric($amount)) throw new InvalidArgumentException('Non-numeric
  // value passed to increment method.')` - and `decrement()` (:4537-4544) throws
  // the same guard with ITS OWN message ('Non-numeric value passed to decrement
  // method.', probed on PHP 8.3 + 13.37). The kernel coerced with `Number()`, so
  // a bad amount bound `NaN` and the row took NULL where PHP failed loud (#885).
  async increment(column, amount = 1, extra = {}) {
    assertNumericAmount(amount, 'increment');
    const params = [typeof amount === 'bigint' ? amount : Number(amount)];
    let sql = `UPDATE ${quoteIdent(this.table)} SET ${quoteIdent(column)} = ${quoteIdent(column)} + ?`;
    for (const [key, value] of Object.entries(extra || {})) {
      // The assignment TARGET is the last dot segment - SQLite's own grammar
      // (`SQLiteGrammar::compileUpdateColumns()` :330-346 takes
      // `last(explode('.', $key))`), so the Eloquent builder's qualified
      // `posts.updated_at` renders as `"updated_at" = ?` (a qualified target is
      // a syntax error in SQLite).
      sql += `, ${quoteIdent(String(key).split('.').pop())} = ?`;
      params.push(value ?? null);
    }
    sql += renderClauses(this.wheres, params);
    const stmt = this._prepare(sql, params);
    const res = await stmt.run();
    return { success: !!(res && res.success), changes: res?.meta?.changes ?? 0, meta: res?.meta ?? {} };
  }

  async decrement(column, amount = 1, extra = {}) {
    // The guard runs BEFORE the negation: `-Number('abc')` is a number, so the
    // throw inside increment() would never see the bad input - and PHP's message
    // names the direction the CALLER used (`decrement`, probe on 8.3 + 13.37).
    assertNumericAmount(amount, 'decrement');
    return this.increment(column, typeof amount === 'bigint' ? -amount : -Number(amount), extra);
  }

  async updateOrInsert(where, values) {
    const q = new QueryBuilder(this.db, this.table);
    for (const [k, v] of Object.entries(where || {})) q.where(k, v);
    const existing = await q.clone().first();
    if (existing) return q.limit(1).update(values);
    return this.insert({ ...(where || {}), ...(values || {}) });
  }

  async chunk(size, cb) {
    const n = Math.max(1, Number(size) || 1);
    for (let page = 1; ; page++) {
      const rows = await this.clone().limit(n).offset((page - 1) * n).get();
      if (!rows.length) return;
      const stop = await cb(rows, page);
      if (rows.length < n || stop === false) return;
    }
  }

  async paginate(perPage = 15, page = 1) {
    const p = Math.max(1, Number(page) || 1);
    const size = Math.max(1, Number(perPage) || 15);
    let total;
    if (this.groups.length || this.havings.length || this.distinctValue || this._unions.length) {
      const countQuery = this.clone();
      const tail = countQuery._unionTail ?? countQuery;
      tail.order = [];
      tail.limitValue = null;
      tail.offsetValue = null;
      const { sql, params } = countQuery.toSql();
      const row = await this._prepare(`SELECT COUNT(*) AS "aggregate" FROM (${sql})`, params).first();
      total = Number(row?.aggregate ?? 0);
    } else {
      total = await this.count();
    }
    const data = await this.clone().limit(size).offset((p - 1) * size).get();
    return {
      data,
      total,
      per_page: size,
      current_page: p,
      last_page: Math.max(1, Math.ceil(total / size)),
    };
  }
}

function cloneWheres(wheres) {
  return wheres.map((w) => {
    const copy = { ...w };
    if (w.values) copy.values = [...w.values];
    if (w.params) copy.params = [...w.params];
    if (w.wheres) copy.wheres = cloneWheres(w.wheres);
    if (w.type === 'exists' && w.query && typeof w.query.clone === 'function') copy.query = w.query.clone();
    return copy;
  });
}

// Render a list of where-like clauses with AND/OR booleans. Flat list → the
// first clause has no connector, the rest are prefixed by their boolean.
function renderClauses(clauses, params, keyword = 'WHERE') {
  if (!clauses.length) return '';
  const parts = clauses.map((w) => {
    let chunk;
    if (w.type === 'basic') {
      params.push(w.value);
      chunk = `${quoteIdent(w.column)} ${w.operator} ?`;
    } else if (w.type === 'in') {
      if (!w.values.length) chunk = '1 = 0';
      else {
        for (const v of w.values) params.push(v);
        chunk = `${quoteIdent(w.column)} IN (${w.values.map(() => '?').join(', ')})`;
      }
    } else if (w.type === 'notIn') {
      if (!w.values.length) chunk = '1 = 1';
      else {
        for (const v of w.values) params.push(v);
        chunk = `${quoteIdent(w.column)} NOT IN (${w.values.map(() => '?').join(', ')})`;
      }
    } else if (w.type === 'null') {
      chunk = `${quoteIdent(w.column)} IS NULL`;
    } else if (w.type === 'notNull') {
      chunk = `${quoteIdent(w.column)} IS NOT NULL`;
    } else if (w.type === 'between') {
      params.push(w.min, w.max);
      chunk = `${quoteIdent(w.column)} BETWEEN ? AND ?`;
    } else if (w.type === 'notBetween') {
      params.push(w.min, w.max);
      chunk = `${quoteIdent(w.column)} NOT BETWEEN ? AND ?`;
    } else if (w.type === 'column') {
      chunk = `${quoteIdent(w.first)} ${w.operator} ${quoteIdent(w.second)}`;
    } else if (w.type === 'raw') {
      for (const p of w.params) params.push(p);
      chunk = w.sql;
    } else if (w.type === 'group') {
      const inner = renderClauses(w.wheres, params);
      chunk = '(' + inner.replace(/^ (WHERE|HAVING) /, '').replace(/^ (AND|OR) /, '') + ')';
    } else if (w.type === 'exists') {
      const sub = w.query.toSql();
      for (const p2 of sub.params) params.push(p2);
      chunk = (w.not ? 'NOT EXISTS (' : 'EXISTS (') + sub.sql + ')';
    } else {
      throw new Error('unknown where type: ' + w.type);
    }
    return { boolean: w.boolean || 'and', chunk };
  });
  let sql = '';
  parts.forEach((p, i) => {
    if (i === 0) sql += p.chunk;
    else sql += ' ' + p.boolean.toUpperCase() + ' ' + p.chunk;
  });
  return ' ' + keyword + ' ' + sql;
}

export function table(db, name) {
  return new QueryBuilder(db, name);
}

export const DB = { table };
export default { QueryBuilder, table, DB, dateToSqlite, sqliteOrNull };

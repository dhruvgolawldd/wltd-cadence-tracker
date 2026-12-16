/**
 * Storage backends.
 *   SheetsStore — Google Sheets via the Sheets REST API and a service account.
 *   MemoryStore — in-memory, for local preview and tests.
 * Both expose: ensureSetup(), load() → snapshot, apply(ops), url.
 */
const { SCHEMA } = require('./runtime');

const TABLES = Object.keys(SCHEMA.schema);
const DATE_COLS = ['start', 'end', 'date'];
const TIME_COLS = ['submitted_at', 'created_at'];

/** Google Sheets serial number → 'yyyy-MM-dd' or 'yyyy-MM-dd HH:mm:ss'. */
function fromSerial(n, withTime) {
  const ms = Math.round((n - 25569) * 86400000);
  const iso = new Date(ms).toISOString();
  return withTime ? iso.slice(0, 10) + ' ' + iso.slice(11, 19) : iso.slice(0, 10);
}

function cell(v, col) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number' && (DATE_COLS.includes(col) || TIME_COLS.includes(col))) return fromSerial(v, TIME_COLS.includes(col));
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  return String(v).trim();
}

/** Rows of values (header first) → array of objects with the schema's columns. */
function toObjects(name, values) {
  const cols = SCHEMA.schema[name];
  if (!values || !values.length) return [];
  const header = values[0].map((h) => String(h).trim());
  const idx = cols.map((c) => header.indexOf(c));
  const out = [];
  for (let r = 1; r < values.length; r++) {
    const line = values[r] || [];
    const o = {};
    let empty = true;
    cols.forEach((c, i) => { o[c] = idx[i] >= 0 ? cell(line[idx[i]], c) : ''; if (o[c] !== '') empty = false; });
    if (!empty) out.push(o);
  }
  return out;
}

function rowValues(header, obj) {
  return header.map((h) => (obj[h] === undefined ? '' : obj[h]));
}

// ------------------------------------------------------------------ memory --
class MemoryStore {
  constructor() { this.sheets = {}; this.url = ''; }
  async ensureSetup() {
    for (const name of TABLES) {
      if (!this.sheets[name]) this.sheets[name] = [SCHEMA.schema[name].slice()];
      const header = this.sheets[name][0];
      for (const c of SCHEMA.schema[name]) if (!header.includes(c)) header.push(c);
    }
    const keys = this.sheets.config.slice(1).map((r) => r[0]);
    for (const d of SCHEMA.configDefaults) if (!keys.includes(d[0])) this.sheets.config.push(d.slice());
  }
  async load() {
    await this.ensureSetup();
    const snap = {};
    for (const name of TABLES) snap[name] = toObjects(name, this.sheets[name]);
    return snap;
  }
  async apply(ops) {
    for (const op of ops) {
      const sh = this.sheets[op.table];
      const header = sh[0];
      const idCol = header.indexOf('id');
      if (op.op === 'insert') op.rows.forEach((r) => sh.push(rowValues(header, r)));
      else if (op.op === 'update') {
        const i = sh.findIndex((l, n) => n > 0 && l[idCol] === op.id);
        if (i > 0) sh[i] = rowValues(header, op.row);
      } else if (op.op === 'delete') {
        this.sheets[op.table] = sh.filter((l, n) => n === 0 || !op.ids.includes(l[idCol]));
      }
    }
  }
}

// ------------------------------------------------------------------ sheets --
class SheetsStore {
  /** getToken: async () => OAuth access token. fetchImpl: optional fetch (tests). */
  constructor({ spreadsheetId, getToken, fetchImpl }) {
    this.id = spreadsheetId;
    this.getToken = getToken;
    this.fetch = fetchImpl || ((...a) => fetch(...a));
    this.url = 'https://docs.google.com/spreadsheets/d/' + spreadsheetId + '/edit';
    this.sheetIds = null;
    this.headers = {};
    this.setupDone = null;
  }

  async req(method, path, body) {
    const token = await this.getToken();
    const res = await this.fetch('https://sheets.googleapis.com/v4/spreadsheets/' + this.id + path, {
      method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await res.text();
    if (!res.ok) {
      let msg = text;
      try { msg = JSON.parse(text).error.message; } catch (e) { /* keep text */ }
      if (res.status === 403 || res.status === 404) msg += ' — check GOOGLE_SHEET_ID and that the Sheet is shared with the service account email as Editor.';
      throw new Error('Google Sheets: ' + msg);
    }
    return text ? JSON.parse(text) : {};
  }

  /** Create missing tabs / header columns / config rows. Once per cold start. */
  ensureSetup() {
    if (!this.setupDone) this.setupDone = this._setup().catch((e) => { this.setupDone = null; throw e; });
    return this.setupDone;
  }

  async _setup() {
    let meta = await this.req('GET', '?fields=sheets.properties(sheetId,title)');
    let titles = meta.sheets.map((s) => s.properties.title);
    const missing = TABLES.filter((t) => !titles.includes(t));
    if (missing.length) {
      await this.req('POST', ':batchUpdate', { requests: missing.map((title) => ({ addSheet: { properties: { title, gridProperties: { frozenRowCount: 1 } } } })) });
      meta = await this.req('GET', '?fields=sheets.properties(sheetId,title)');
    }
    this.sheetIds = Object.fromEntries(meta.sheets.map((s) => [s.properties.title, s.properties.sheetId]));
    const ranges = TABLES.map((t) => 'ranges=' + encodeURIComponent(t + '!1:1')).join('&');
    const got = await this.req('GET', '/values:batchGet?' + ranges);
    const data = [];
    got.valueRanges.forEach((vr, i) => {
      const t = TABLES[i];
      const header = ((vr.values || [])[0] || []).map(String);
      const add = SCHEMA.schema[t].filter((c) => !header.includes(c));
      if (add.length) {
        data.push({ range: t + '!' + colName(header.length + 1) + '1', values: [add] });
        header.push(...add);
      }
      this.headers[t] = header;
    });
    if (data.length) await this.req('POST', '/values:batchUpdate', { valueInputOption: 'RAW', data });
    // default config rows
    const cfg = await this.req('GET', '/values/config!A:A');
    const keys = (cfg.values || []).map((r) => r[0]);
    const add = SCHEMA.configDefaults.filter((d) => !keys.includes(d[0]));
    if (add.length) {
      const h = this.headers.config;
      await this.append('config', add.map((d) => rowValues(h, { key: d[0], value: d[1], notes: d[2] })));
    }
    // remove the blank default tab if it is still empty
    if (this.sheetIds.Sheet1 !== undefined && Object.keys(this.sheetIds).length > TABLES.length) {
      const s1 = await this.req('GET', '/values/Sheet1!A1:Z5');
      if (!s1.values || !s1.values.length) {
        await this.req('POST', ':batchUpdate', { requests: [{ deleteSheet: { sheetId: this.sheetIds.Sheet1 } }] });
        delete this.sheetIds.Sheet1;
      }
    }
  }

  async load() {
    await this.ensureSetup();
    const ranges = TABLES.map((t) => 'ranges=' + encodeURIComponent(t)).join('&');
    const got = await this.req('GET', '/values:batchGet?' + ranges + '&valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER');
    const snap = {};
    got.valueRanges.forEach((vr, i) => {
      const t = TABLES[i];
      if (vr.values && vr.values[0]) this.headers[t] = vr.values[0].map(String);
      snap[t] = toObjects(t, vr.values || []);
    });
    return snap;
  }

  append(table, values) {
    return this.req('POST', '/values/' + encodeURIComponent(table + '!A1') + ':append?valueInputOption=RAW&insertDataOption=INSERT_ROWS', { values });
  }

  /** Current sheet row numbers (1-based) by id, read fresh to survive concurrent edits. */
  async rowsById(table) {
    const header = this.headers[table];
    const col = colName(header.indexOf('id') + 1);
    const got = await this.req('GET', '/values/' + encodeURIComponent(table + '!' + col + ':' + col));
    const map = {};
    (got.values || []).forEach((r, i) => { if (i > 0 && r[0]) map[String(r[0])] = i + 1; });
    return map;
  }

  async apply(ops) {
    for (const op of ops) {
      const header = this.headers[op.table];
      if (op.op === 'insert') {
        await this.append(op.table, op.rows.map((r) => rowValues(header, r)));
      } else if (op.op === 'update') {
        const rows = await this.rowsById(op.table);
        const n = rows[op.id];
        if (!n) continue;
        await this.req('PUT', '/values/' + encodeURIComponent(op.table + '!A' + n + ':' + colName(header.length) + n) + '?valueInputOption=RAW',
          { values: [rowValues(header, op.row)] });
      } else if (op.op === 'delete') {
        const rows = await this.rowsById(op.table);
        const nums = op.ids.map((id) => rows[id]).filter(Boolean).sort((a, b) => b - a);
        if (!nums.length) continue;
        await this.req('POST', ':batchUpdate', { requests: nums.map((n) => ({
          deleteDimension: { range: { sheetId: this.sheetIds[op.table], dimension: 'ROWS', startIndex: n - 1, endIndex: n } }
        })) });
      }
    }
  }
}

function colName(n) {
  let s = '';
  while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

module.exports = { MemoryStore, SheetsStore, toObjects, colName, fromSerial };

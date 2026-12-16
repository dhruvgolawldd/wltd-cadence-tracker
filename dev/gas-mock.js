/**
 * Minimal in-memory stand-ins for the Apps Script services the app uses, so
 * the real .gs files can run in Node for tests and a local preview.
 * Not used in production.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const SRC = path.join(__dirname, '..', 'apps-script');

class Range {
  constructor(sheet, row, col, nr, nc) { Object.assign(this, { sheet, row, col, nr, nc }); }
  getValues() {
    const out = [];
    for (let r = 0; r < this.nr; r++) {
      const line = this.sheet.data[this.row - 1 + r] || [];
      const vals = [];
      for (let c = 0; c < this.nc; c++) vals.push(line[this.col - 1 + c] ?? '');
      out.push(vals);
    }
    return out;
  }
  setValues(v) {
    v.forEach((line, r) => line.forEach((val, c) => this.sheet.set(this.row + r, this.col + c, val)));
    return this;
  }
  setValue(v) { this.sheet.set(this.row, this.col, v); return this; }
  setNumberFormat() { return this; }
  setFontWeight() { return this; }
}

class Sheet {
  constructor(name) { this.name = name; this.data = []; }
  set(r, c, v) {
    while (this.data.length < r) this.data.push([]);
    const line = this.data[r - 1];
    while (line.length < c) line.push('');
    line[c - 1] = v;
  }
  getName() { return this.name; }
  getRange(row, col, nr = 1, nc = 1) { return new Range(this, row, col, nr, nc); }
  getLastRow() {
    for (let i = this.data.length; i > 0; i--) if (this.data[i - 1].some((x) => x !== '' && x != null)) return i;
    return 0;
  }
  getLastColumn() { return this.data.reduce((m, l) => Math.max(m, l.length), 0); }
  getMaxRows() { return Math.max(1000, this.data.length); }
  deleteRow(r) { this.data.splice(r - 1, 1); }
  setFrozenRows() {}
}

class Spreadsheet {
  constructor() { this.sheets = [new Sheet('Sheet1')]; }
  getSheetByName(n) { return this.sheets.find((s) => s.name === n) || null; }
  insertSheet(n) { const s = new Sheet(n); this.sheets.push(s); return s; }
  getSheets() { return this.sheets.slice(); }
  deleteSheet(s) { this.sheets = this.sheets.filter((x) => x !== s); }
  getUrl() { return 'https://docs.google.com/spreadsheets/d/mock'; }
  getId() { return 'mock'; }
}

function formatDate(d, tz, fmt) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  }).formatToParts(d).map((p) => [p.type, p.value]));
  return fmt.replace('yyyy', parts.year).replace('MM', parts.month).replace('dd', parts.day)
    .replace('HH', parts.hour).replace('mm', parts.minute).replace('ss', parts.second);
}

/** Create a fresh app context. opts.user = signed-in email ('' = anonymous). */
function createApp(opts = {}) {
  const ss = new Spreadsheet();
  const state = { user: opts.user ?? 'owner@wltd.in', owner: 'owner@wltd.in', mail: [], triggers: [], fetches: [], now: opts.now || null };
  const props = {};
  const ctx = {
    console,
    SpreadsheetApp: { getActiveSpreadsheet: () => ss, openById: () => ss },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => props[k] || null, setProperty: (k, v) => { props[k] = v; } }) },
    Utilities: { formatDate, getUuid: () => crypto.randomUUID() },
    Session: {
      getActiveUser: () => ({ getEmail: () => state.user }),
      getEffectiveUser: () => ({ getEmail: () => state.owner })
    },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    MailApp: { sendEmail: (o) => state.mail.push(o) },
    UrlFetchApp: { fetch: (u, o) => state.fetches.push({ u, o }) },
    ScriptApp: {
      getService: () => ({ getUrl: () => opts.serviceUrl || 'http://localhost:8080/exec' }),
      getProjectTriggers: () => state.triggers,
      deleteTrigger: (t) => { state.triggers = state.triggers.filter((x) => x !== t); },
      newTrigger: (fn) => {
        const b = { timeBased: () => b, everyDays: () => b, atHour: (h) => { b.h = h; return b; }, inTimezone: () => b,
          create: () => { state.triggers.push({ getHandlerFunction: () => fn, hour: b.h }); } };
        return b;
      }
    },
    Logger: { log: () => {} }
  };
  vm.createContext(ctx);
  for (const f of ['Cadence.gs', 'Instagram.gs', 'Db.gs', 'Code.gs', 'Summary.gs']) {
    vm.runInContext(fs.readFileSync(path.join(SRC, f), 'utf8'), ctx, { filename: f });
  }
  // Optional fixed clock: state.now = 'yyyy-MM-dd HH:mm:ss' (IST).
  const realToday = ctx.cad_today_, realNow = ctx.cad_now_;
  ctx.cad_today_ = () => (state.now ? state.now.slice(0, 10) : realToday());
  ctx.cad_now_ = () => state.now || realNow();
  ctx.db_setup_();
  return { ctx, ss, state };
}

module.exports = { createApp, formatDate, SRC };

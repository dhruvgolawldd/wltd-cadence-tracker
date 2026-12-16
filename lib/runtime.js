/**
 * Runs the shared Apps Script logic (lib/gas-core.js) inside a fresh sandbox
 * per request. Storage calls are redirected to an in-memory snapshot and the
 * writes are recorded as ops, which the store then applies to Google Sheets.
 */
const vm = require('vm');
const crypto = require('crypto');
const CORE = require('./gas-core');

const script = new vm.Script(CORE, { filename: 'gas-core.js' });

function formatDate(d, tz, fmt) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  }).formatToParts(d).map((p) => [p.type, p.value]));
  return fmt.replace('yyyy', parts.year).replace('MM', parts.month).replace('dd', parts.day)
    .replace('HH', parts.hour).replace('mm', parts.minute).replace('ss', parts.second);
}

/** Table schema, read from the shared code. */
const SCHEMA = (() => {
  const c = { console };
  vm.createContext(c);
  new vm.Script(CORE).runInContext(c);
  return { schema: JSON.parse(JSON.stringify(c.SCHEMA)), configDefaults: JSON.parse(JSON.stringify(c.CONFIG_DEFAULTS)) };
})();

/**
 * snapshot: {campaigns: [obj], pages: [obj], posts: [obj], config: [obj]} — plain string fields.
 * opts: {email, handlerBase, sheetUrl, admins, allowedDomain, now}
 */
function createRuntime(snapshot, opts = {}) {
  const effects = { mail: [], fetches: [], ops: [] };
  const tables = {};
  for (const name of Object.keys(SCHEMA.schema)) tables[name] = (snapshot[name] || []).map((r) => ({ ...r }));
  // Environment settings override the config tab (without writing to it).
  const overrides = {};
  if (opts.admins) overrides.admins = opts.admins;
  if (opts.allowedDomain) overrides.allowed_domain = opts.allowedDomain;
  for (const [key, value] of Object.entries(overrides)) {
    const row = tables.config.find((r) => r.key === key);
    if (row) row.value = value; else tables.config.push({ key, value, notes: '' });
  }

  const ctx = {
    console,
    Utilities: { formatDate, getUuid: () => crypto.randomUUID() },
    Session: {
      getActiveUser: () => ({ getEmail: () => opts.email || '' }),
      getEffectiveUser: () => ({ getEmail: () => '' })
    },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => null, setProperty() {} }) },
    MailApp: { sendEmail: (o) => effects.mail.push(o) },
    UrlFetchApp: { fetch: (u, o) => effects.fetches.push({ url: u, options: o }) },
    ScriptApp: { getService: () => ({ getUrl: () => opts.handlerBase || '' }) },
    SpreadsheetApp: { getActiveSpreadsheet: () => null },
    HtmlService: {},
    Logger: { log() {} }
  };
  vm.createContext(ctx);
  script.runInContext(ctx);

  // --- storage redirected to the snapshot; writes recorded as ops
  const clean = (name, o) => {
    const out = {};
    for (const c of SCHEMA.schema[name]) out[c] = o[c] === undefined || o[c] === null ? '' : String(o[c]);
    return out;
  };
  ctx.db_all_ = (name) => tables[name];
  ctx.db_ss_ = () => ({ getUrl: () => opts.sheetUrl || '' });
  ctx.db_invalidate_ = () => {};
  ctx.db_setup_ = () => {};
  ctx.db_insert_ = (name, objs) => {
    if (!objs.length) return;
    const rows = objs.map((o) => clean(name, o));
    tables[name].push(...rows.map((r) => ({ ...r })));
    effects.ops.push({ op: 'insert', table: name, rows });
  };
  ctx.db_update_ = (name, id, patch) => {
    const row = tables[name].find((r) => r.id === id);
    if (!row) throw new Error('Not found: ' + name + ' ' + id);
    for (const k of Object.keys(patch)) {
      if (k === 'id' || !SCHEMA.schema[name].includes(k)) continue;
      row[k] = patch[k] === null || patch[k] === undefined ? '' : String(patch[k]);
    }
    effects.ops.push({ op: 'update', table: name, id, row: clean(name, row) });
  };
  ctx.db_deleteWhere_ = (name, pred) => {
    const gone = tables[name].filter((r) => pred(r));
    if (!gone.length) return 0;
    tables[name] = tables[name].filter((r) => !gone.includes(r));
    effects.ops.push({ op: 'delete', table: name, ids: gone.map((r) => r.id) });
    return gone.length;
  };
  // --- Vercel specifics
  ctx.handlerBase_ = () => opts.handlerBase || '/h';
  ctx.installDailyTrigger = () => 21; // Vercel Cron runs the summary (vercel.json)
  if (opts.now) {
    ctx.cad_today_ = () => opts.now.slice(0, 10);
    ctx.cad_now_ = () => opts.now;
  }
  const boot = ctx.apiBootstrap;
  ctx.apiBootstrap = () => Object.assign(boot(), { handlerUrlSet: true });

  return { ctx, effects, tables };
}

/** Call an exported API function by name. Plain JSON in, plain JSON out. */
function callApi(rt, fn, args) {
  const f = rt.ctx[fn];
  if (typeof f !== 'function') throw Object.assign(new Error('Unknown function ' + fn), { status: 400 });
  const result = f.apply(null, args);
  return result === undefined ? null : JSON.parse(JSON.stringify(result));
}

module.exports = { createRuntime, callApi, SCHEMA, formatDate };

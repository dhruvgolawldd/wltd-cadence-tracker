/**
 * Db.gs — Google Sheets storage. One tab per table, header in row 1.
 * Every cell is stored as plain text so dates and usernames are never
 * auto-converted by Sheets; you can read and filter the raw tabs freely.
 */

var SCHEMA = {
  campaigns: ['id', 'name', 'platform', 'target_per_day', 'start', 'end', 'owner', 'created_at'],
  pages: ['id', 'campaign_id', 'username', 'profile_url', 'target_override', 'token', 'status', 'created_at', 'start'],
  posts: ['id', 'page_id', 'post_url', 'submitted_at', 'date'],
  config: ['key', 'value', 'notes']
};

var CONFIG_DEFAULTS = [
  ['admins', '', 'Comma-separated emails who see every campaign. Empty = the script owner only.'],
  ['allowed_domain', '', 'Only manager emails on this domain may sign in (e.g. wltd.in). Empty = anyone the deployment lets in.'],
  ['handler_url', '', 'The /exec URL of the PUBLIC (Anyone) deployment. Handler links are built from it.'],
  ['platforms', 'Hotstar,Netflix,Prime Video,Zee5,SonyLIV,JioCinema,Aha,MX Player,Other', 'Options in the platform dropdown.'],
  ['verify_username', 'on', 'on = reject a post link that names a different account than the page. off = skip.'],
  ['summary_hour', '21', 'Hour (0-23, IST) for the daily behind-pages email.'],
  ['summary_cc', '', 'Extra emails copied on every daily summary.'],
  ['whatsapp_webhook_url', '', 'Optional: POST the daily summary as JSON to this URL (Make, Zapier, Twilio Function, etc.).']
];

var DB_CACHE_ = {};

function db_ss_() {
  if (DB_CACHE_.__ss) return DB_CACHE_.__ss;
  var ss = null;
  try { ss = SpreadsheetApp.getActiveSpreadsheet(); } catch (e) { ss = null; }
  if (!ss) {
    var id = PropertiesService.getScriptProperties().getProperty('SPREADSHEET_ID');
    if (!id) throw new Error('Spreadsheet not found. Open the script from the Sheet (Extensions > Apps Script) and run setup().');
    ss = SpreadsheetApp.openById(id);
  }
  DB_CACHE_.__ss = ss;
  return ss;
}

/** Get a table's sheet, creating it (with header) if missing. */
function db_sheet_(name) {
  var ss = db_ss_();
  var sh = ss.getSheetByName(name);
  var cols = SCHEMA[name];
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, cols.length).setValues([cols]).setFontWeight('bold');
    sh.setFrozenRows(1);
    sh.getRange(1, 1, sh.getMaxRows(), cols.length).setNumberFormat('@');
  } else if (!DB_CACHE_['__hdr_' + name]) {
    // Add any columns introduced by a newer version of the app.
    var header = sh.getRange(1, 1, 1, Math.max(1, sh.getLastColumn())).getValues()[0].map(String);
    var missing = cols.filter(function (c) { return header.indexOf(c) < 0; });
    if (missing.length && header.join('') !== '') {
      sh.getRange(1, header.length + 1, 1, missing.length).setValues([missing]).setFontWeight('bold');
    }
  }
  DB_CACHE_['__hdr_' + name] = true;
  return sh;
}

function db_normCell_(v, col) {
  if (Object.prototype.toString.call(v) === '[object Date]') {
    var fmt = (col === 'start' || col === 'end' || col === 'date') ? 'yyyy-MM-dd' : 'yyyy-MM-dd HH:mm:ss';
    return Utilities.formatDate(v, CADENCE_TZ, fmt);
  }
  return v === null || v === undefined ? '' : String(v).trim();
}

/** All rows of a table as objects (strings). Cached per execution. */
function db_all_(name) {
  if (DB_CACHE_[name]) return DB_CACHE_[name];
  var sh = db_sheet_(name);
  var cols = SCHEMA[name];
  var last = sh.getLastRow();
  var rows = [];
  if (last >= 2) {
    var header = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String);
    var idx = cols.map(function (c) { return header.indexOf(c); });
    var values = sh.getRange(2, 1, last - 1, header.length).getValues();
    for (var r = 0; r < values.length; r++) {
      var o = { _row: r + 2 };
      var empty = true;
      for (var c = 0; c < cols.length; c++) {
        o[cols[c]] = idx[c] >= 0 ? db_normCell_(values[r][idx[c]], cols[c]) : '';
        if (o[cols[c]] !== '') empty = false;
      }
      if (!empty) rows.push(o);
    }
  }
  DB_CACHE_[name] = rows;
  return rows;
}

function db_invalidate_(name) { delete DB_CACHE_[name]; }
function db_resetCache_() { DB_CACHE_ = {}; }

function db_find_(name, id) {
  var rows = db_all_(name);
  for (var i = 0; i < rows.length; i++) if (rows[i].id === id) return rows[i];
  return null;
}

/** Append rows (array of objects). Written as text. */
function db_insert_(name, objs) {
  if (!objs.length) return;
  var sh = db_sheet_(name);
  var header = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String);
  var values = objs.map(function (o) {
    return header.map(function (h) { return o[h] === undefined || o[h] === null ? '' : String(o[h]); });
  });
  var start = sh.getLastRow() + 1;
  var range = sh.getRange(start, 1, values.length, header.length);
  range.setNumberFormat('@');
  range.setValues(values);
  db_invalidate_(name);
}

/** Patch one row by id. */
function db_update_(name, id, patch) {
  var row = db_find_(name, id);
  if (!row) throw new Error('Not found: ' + name + ' ' + id);
  var sh = db_sheet_(name);
  var header = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String);
  Object.keys(patch).forEach(function (k) {
    var c = header.indexOf(k);
    if (c < 0 || k === 'id') return;
    var cell = sh.getRange(row._row, c + 1);
    cell.setNumberFormat('@');
    cell.setValue(patch[k] === null || patch[k] === undefined ? '' : String(patch[k]));
  });
  db_invalidate_(name);
}

/** Delete every row matching predicate (bottom-up so row numbers stay valid). */
function db_deleteWhere_(name, pred) {
  var rows = db_all_(name).filter(pred).map(function (r) { return r._row; });
  rows.sort(function (a, b) { return b - a; });
  var sh = db_sheet_(name);
  rows.forEach(function (r) { sh.deleteRow(r); });
  db_invalidate_(name);
  return rows.length;
}

function db_newId_(prefix) {
  return prefix + '_' + Utilities.getUuid().replace(/-/g, '').slice(0, 12);
}

/** Unguessable handler token: 122 random bits from a v4 UUID. */
function db_newToken_() {
  return Utilities.getUuid().replace(/-/g, '');
}

/** Config tab as {key: value}. */
function cfg_get_() {
  if (DB_CACHE_.__cfg) return DB_CACHE_.__cfg;
  var out = {};
  CONFIG_DEFAULTS.forEach(function (d) { out[d[0]] = d[1]; });
  db_all_('config').forEach(function (r) { if (r.key) out[r.key] = r.value; });
  DB_CACHE_.__cfg = out;
  return out;
}

/** Create tabs and default config rows. Safe to run repeatedly. */
function db_setup_() {
  Object.keys(SCHEMA).forEach(db_sheet_);
  var have = db_all_('config').map(function (r) { return r.key; });
  var missing = CONFIG_DEFAULTS.filter(function (d) { return have.indexOf(d[0]) < 0; })
    .map(function (d) { return { key: d[0], value: d[1], notes: d[2] }; });
  db_insert_('config', missing);
  delete DB_CACHE_.__cfg;
  var ss = db_ss_();
  var blank = ss.getSheetByName('Sheet1');
  if (blank && ss.getSheets().length > 1 && blank.getLastRow() === 0) ss.deleteSheet(blank);
}

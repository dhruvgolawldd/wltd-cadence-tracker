/**
 * WLTD Cadence Tracker: the whole app in one file.
 * Paste this into Extensions > Apps Script (replacing everything in Code.gs), Save, then run setup().
 * Generated from apps-script/ by dev/bundle.js. Do not edit by hand.
 */

// ===== Code.gs =====
/**
 * Code.gs — web app entry point, auth and the API called by the pages.
 *
 * One script, two deployments (see README):
 *   Manager deployment  — Execute as: Me, Who has access: anyone in your domain.
 *   Handler deployment  — Execute as: Me, Who has access: Anyone.
 * Manager APIs require a signed-in email (empty on the public deployment), so
 * the public deployment can only be used with a valid page token.
 */

// ---------------------------------------------------------------- entry ----

function doGet(e) {
  var p = (e && e.parameter) || {};
  if (p.t !== undefined) {
    var t = tpl_('Handler');
    t.token = /^[a-f0-9]{32}$/.test(String(p.t)) ? String(p.t) : '';
    return t.evaluate()
      .setTitle('Post tracker')
      .addMetaTag('viewport', 'width=device-width, initial-scale=1, viewport-fit=cover')
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.DEFAULT);
  }
  var user = auth_user_();
  var tpl = tpl_(user.email ? 'Index' : 'Denied');
  tpl.reason = user.reason || '';
  return tpl.evaluate()
    .setTitle('Cadence Tracker — WLTD')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

/** Used by templates: <?!= include('Styles') ?> */
function include(name) {
  if (typeof HTML_BUNDLE !== 'undefined') return HTML_BUNDLE[name];
  return HtmlService.createHtmlOutputFromFile(name).getContent();
}

/** Template from an HTML file, or from the one-file bundle (dist/Code.gs). */
function tpl_(name) {
  if (typeof HTML_BUNDLE !== 'undefined') return HtmlService.createTemplate(HTML_BUNDLE[name]);
  return HtmlService.createTemplateFromFile(name);
}

/** Run once from the editor after pasting the code. */
function setup() {
  if (!SpreadsheetApp.getActiveSpreadsheet()) throw new Error('Open this script from the Google Sheet: Extensions > Apps Script.');
  PropertiesService.getScriptProperties().setProperty('SPREADSHEET_ID', SpreadsheetApp.getActiveSpreadsheet().getId());
  db_setup_();
  Logger.log('Setup done. Tabs: campaigns, pages, posts, config. Now deploy the web app twice (see README).');
}

// ----------------------------------------------------------------- auth ----

function cad_today_() {
  return Utilities.formatDate(new Date(), CADENCE_TZ, 'yyyy-MM-dd');
}
function cad_now_() {
  return Utilities.formatDate(new Date(), CADENCE_TZ, 'yyyy-MM-dd HH:mm:ss');
}

function auth_user_() {
  var email = '';
  try { email = String(Session.getActiveUser().getEmail() || '').toLowerCase(); } catch (e) { email = ''; }
  if (!email) return { email: '', isAdmin: false, reason: 'signin' };
  var cfg = cfg_get_();
  var domain = String(cfg.allowed_domain || '').trim().toLowerCase().replace(/^@/, '');
  if (domain && email.split('@')[1] !== domain) return { email: '', isAdmin: false, reason: 'domain' };
  var admins = String(cfg.admins || '').toLowerCase().split(/[\s,;]+/).filter(String);
  if (!admins.length) {
    try { admins = [String(Session.getEffectiveUser().getEmail()).toLowerCase()]; } catch (e) { admins = []; }
  }
  return { email: email, isAdmin: admins.indexOf(email) >= 0 };
}

function auth_manager_() {
  db_resetCache_();
  var u = auth_user_();
  if (!u.email) throw new Error('Please sign in with your organisation Google account (use the manager link).');
  return u;
}

function auth_canSee_(u, c) {
  return u.isAdmin || String(c.owner).toLowerCase() === u.email;
}

function auth_campaign_(u, id) {
  var c = db_find_('campaigns', id);
  if (!c || !auth_canSee_(u, c)) throw new Error('Campaign not found or not yours.');
  return c;
}

function withLock_(fn) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try { return fn(); } finally { lock.releaseLock(); }
}

// --------------------------------------------------------------- helpers ---

function postsByPage_() {
  var map = {};
  db_all_('posts').forEach(function (p) { (map[p.page_id] = map[p.page_id] || []).push(p); });
  return map;
}

function handlerBase_() {
  var url = String(cfg_get_().handler_url || '').trim();
  if (!url) { try { url = ScriptApp.getService().getUrl(); } catch (e) { url = ''; } }
  return url;
}

function handlerLink_(token) {
  var base = handlerBase_();
  return base ? base + (base.indexOf('?') >= 0 ? '&' : '?') + 't=' + token : '?t=' + token;
}

function campaignClient_(c) {
  return {
    id: c.id, name: c.name, platform: c.platform, target_per_day: Number(c.target_per_day) || 0,
    start: c.start, end: c.end, owner: c.owner, created_at: c.created_at
  };
}

/** Compute page stats + campaign summary. */
function buildCampaign_(c, pages, pbp, today) {
  var list = pages.filter(function (p) { return p.campaign_id === c.id; }).map(function (p) {
    return { page: p, posts: pbp[p.id] || [], stats: cad_computePage(p, c, pbp[p.id] || [], today) };
  });
  return { list: list, summary: cad_summarizeCampaign(c, list, today) };
}

function validateCampaign_(d) {
  var name = String(d.name || '').trim();
  if (!name) throw new Error('Campaign name is required.');
  var target = Number(d.target_per_day);
  if (!(target >= 1 && target <= 20 && Math.floor(target) === target)) throw new Error('Daily posts per page must be a whole number from 1 to 20.');
  if (!cad_isDate_(d.start) || !cad_isDate_(d.end)) throw new Error('Start and end dates are required.');
  if (d.end < d.start) throw new Error('End date is before start date.');
  var owner = String(d.owner || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(owner)) throw new Error('Owner must be an email address.');
  return {
    name: name, platform: String(d.platform || 'Other').trim(), target_per_day: target,
    start: d.start, end: d.end, owner: owner
  };
}

// ----------------------------------------------------------- manager API ---

function apiBootstrap() {
  var u = auth_manager_();
  var cfg = cfg_get_();
  return {
    user: u.email,
    isAdmin: u.isAdmin,
    today: cad_today_(),
    platforms: String(cfg.platforms || '').split(',').map(function (s) { return s.trim(); }).filter(String),
    handlerUrlSet: !!String(cfg.handler_url || '').trim(),
    sheetUrl: u.isAdmin ? db_ss_().getUrl() : ''
  };
}

function apiListCampaigns() {
  var u = auth_manager_();
  var today = cad_today_();
  var pages = db_all_('pages');
  var pbp = postsByPage_();
  return db_all_('campaigns').filter(function (c) { return auth_canSee_(u, c); }).map(function (c) {
    var b = buildCampaign_(c, pages, pbp, today);
    var out = campaignClient_(c);
    out.summary = b.summary;
    return out;
  }).sort(function (a, b) {
    var order = { active: 0, upcoming: 1, completed: 2 };
    if (order[a.summary.state] !== order[b.summary.state]) return order[a.summary.state] - order[b.summary.state];
    return a.end < b.end ? -1 : (a.end > b.end ? 1 : 0);
  });
}

function apiGetCampaign(id) {
  var u = auth_manager_();
  var c = auth_campaign_(u, id);
  var today = cad_today_();
  var pbp = postsByPage_();
  var b = buildCampaign_(c, db_all_('pages'), pbp, today);
  var rows = cad_sortPages(b.list).map(function (ps) {
    var p = ps.page;
    return {
      id: p.id, username: p.username, profile_url: p.profile_url,
      target_override: p.target_override, status: p.status || 'active', start: p.start || '',
      link: handlerLink_(p.token), stats: ps.stats
    };
  });
  var leaderboard = b.list.filter(function (ps) { return !ps.stats.paused; }).map(function (ps) {
    return {
      username: ps.page.username, total: ps.stats.total, expected: ps.stats.expected,
      rate: ps.stats.expected ? ps.stats.total / ps.stats.expected : 0
    };
  }).sort(function (a, b) { return b.total - a.total || b.rate - a.rate; });
  var out = campaignClient_(c);
  out.summary = b.summary;
  out.pages = rows;
  out.series = cad_dailySeries(c, b.list, today);
  out.leaderboard = leaderboard;
  out.today = today;
  return out;
}

function apiSaveCampaign(data) {
  var u = auth_manager_();
  var d = validateCampaign_(data || {});
  return withLock_(function () {
    if (data.id) {
      auth_campaign_(u, data.id);
      db_update_('campaigns', data.id, d);
      return data.id;
    }
    d.id = db_newId_('c');
    d.created_at = cad_now_();
    db_insert_('campaigns', [d]);
    return d.id;
  });
}

function apiDeleteCampaign(id) {
  var u = auth_manager_();
  auth_campaign_(u, id);
  return withLock_(function () {
    var pageIds = db_all_('pages').filter(function (p) { return p.campaign_id === id; }).map(function (p) { return p.id; });
    db_deleteWhere_('posts', function (p) { return pageIds.indexOf(p.page_id) >= 0; });
    db_deleteWhere_('pages', function (p) { return p.campaign_id === id; });
    db_deleteWhere_('campaigns', function (c) { return c.id === id; });
    return true;
  });
}

/**
 * Add pages. lines: text with one page per line — '@user', 'user' or a
 * profile link, optionally followed by a target, e.g. '@foo 4'.
 */
function apiAddPages(campaignId, lines, defaultOverride, countFrom) {
  var u = auth_manager_();
  var c = auth_campaign_(u, campaignId);
  var errors = [], added = [];
  var from = '';
  if (countFrom) {
    if (!cad_isDate_(countFrom)) throw new Error('Bad "count from" date.');
    if (countFrom > c.start) from = countFrom;
  }
  return withLock_(function () {
    var existing = db_all_('pages').filter(function (p) { return p.campaign_id === c.id; })
      .map(function (p) { return p.username; });
    var rows = [];
    String(lines || '').split(/[\n,]+/).forEach(function (line) {
      line = line.trim();
      if (!line) return;
      var parts = line.split(/\s+/);
      var override = '';
      if (parts.length > 1 && /^\d+$/.test(parts[parts.length - 1])) override = parts.pop();
      var r = ig_parsePostUrl(parts[0]).ok ? { ok: false, error: 'That is a post link, not a profile: ' + parts[0] } : ig_parseProfile(parts[0]);
      if (!r.ok) { errors.push(r.error); return; }
      if (existing.indexOf(r.username) >= 0) { errors.push('@' + r.username + ' is already in this campaign.'); return; }
      existing.push(r.username);
      var ov = override || (Number(defaultOverride) > 0 ? String(Number(defaultOverride)) : '');
      rows.push({
        id: db_newId_('p'), campaign_id: c.id, username: r.username, profile_url: r.url,
        target_override: ov, token: db_newToken_(), status: 'active', created_at: cad_now_(), start: from
      });
      added.push('@' + r.username);
    });
    db_insert_('pages', rows);
    return { added: added, errors: errors };
  });
}

function pageForManager_(u, pageId) {
  var p = db_find_('pages', pageId);
  if (!p) throw new Error('Page not found.');
  auth_campaign_(u, p.campaign_id);
  return p;
}

function apiUpdatePage(pageId, patch) {
  var u = auth_manager_();
  pageForManager_(u, pageId);
  var clean = {};
  if (patch.status !== undefined) {
    if (['active', 'paused'].indexOf(patch.status) < 0) throw new Error('Bad status.');
    clean.status = patch.status;
  }
  if (patch.target_override !== undefined) {
    var t = String(patch.target_override).trim();
    if (t && !(/^\d+$/.test(t) && +t >= 1 && +t <= 20)) throw new Error('Target must be 1-20, or blank to use the campaign target.');
    clean.target_override = t;
  }
  if (patch.start !== undefined) {
    if (patch.start && !cad_isDate_(patch.start)) throw new Error('Bad date.');
    clean.start = patch.start || '';
  }
  if (patch.username !== undefined) {
    var r = ig_parseProfile(patch.username);
    if (!r.ok) throw new Error(r.error);
    clean.username = r.username;
    clean.profile_url = r.url;
  }
  return withLock_(function () { db_update_('pages', pageId, clean); return true; });
}

function apiRegenerateLink(pageId) {
  var u = auth_manager_();
  pageForManager_(u, pageId);
  var token = db_newToken_();
  withLock_(function () { db_update_('pages', pageId, { token: token }); });
  return handlerLink_(token);
}

function apiRemovePage(pageId, deletePosts) {
  var u = auth_manager_();
  pageForManager_(u, pageId);
  return withLock_(function () {
    if (deletePosts) db_deleteWhere_('posts', function (p) { return p.page_id === pageId; });
    db_deleteWhere_('pages', function (p) { return p.id === pageId; });
    return true;
  });
}

function apiPagePosts(pageId) {
  var u = auth_manager_();
  var p = pageForManager_(u, pageId);
  var posts = db_all_('posts').filter(function (x) { return x.page_id === pageId; })
    .sort(function (a, b) { return a.submitted_at < b.submitted_at ? 1 : -1; })
    .map(function (x) { return { id: x.id, post_url: x.post_url, submitted_at: x.submitted_at, date: x.date }; });
  return { username: p.username, posts: posts };
}

function apiDeletePost(postId) {
  var u = auth_manager_();
  var post = db_find_('posts', postId);
  if (!post) throw new Error('Post not found.');
  pageForManager_(u, post.page_id);
  return withLock_(function () { db_deleteWhere_('posts', function (x) { return x.id === postId; }); return true; });
}

/** Managers can log a post on behalf of a handler (e.g. a missed submission). */
function apiAddPostManual(pageId, url, date) {
  var u = auth_manager_();
  var page = pageForManager_(u, pageId);
  if (date && !cad_isDate_(date)) throw new Error('Bad date.');
  return submitPost_(page, url, date || null, true);
}

function csvEscape_(v) {
  var s = String(v === null || v === undefined ? '' : v);
  if (/^[=+\-@]/.test(s)) s = "'" + s; // keep spreadsheet apps from running formulas
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function toCsv_(rows) {
  return rows.map(function (r) { return r.map(csvEscape_).join(','); }).join('\r\n');
}

/** kind: 'summary' (one row per page) or 'posts' (every submission). */
function apiExportCsv(campaignId, kind) {
  var u = auth_manager_();
  var c = auth_campaign_(u, campaignId);
  var today = cad_today_();
  var pbp = postsByPage_();
  var b = buildCampaign_(c, db_all_('pages'), pbp, today);
  var rows, safe = c.name.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (kind === 'posts') {
    rows = [['campaign', 'platform', 'username', 'post_url', 'date', 'submitted_at_ist']];
    b.list.forEach(function (ps) {
      ps.posts.slice().sort(function (x, y) { return x.submitted_at < y.submitted_at ? -1 : 1; }).forEach(function (p) {
        rows.push([c.name, c.platform, ps.page.username, p.post_url, p.date, p.submitted_at]);
      });
    });
    return { filename: safe + '-posts-' + today + '.csv', csv: toCsv_(rows) };
  }
  rows = [['campaign', 'platform', 'owner', 'start', 'end', 'as_of', 'username', 'profile_url', 'status', 'counted_from',
    'daily_target', 'days_counted', 'expected', 'posted', 'behind', 'missed_before_today', 'today_posted', 'today_target', 'last_post_ist', 'cadence']];
  cad_sortPages(b.list).forEach(function (ps) {
    var s = ps.stats;
    rows.push([c.name, c.platform, c.owner, c.start, c.end, today, ps.page.username, ps.page.profile_url, ps.page.status, s.start,
      s.target, s.days, s.expected, s.total, s.behind, s.missed, s.todayCount, s.todayTarget, s.lastPostAt,
      s.paused ? 'paused' : (s.behind ? 'behind' : 'on track')]);
  });
  var sm = b.summary;
  rows.push([]);
  rows.push(['TOTAL', '', '', '', '', '', sm.pagesTotal + ' active pages', '', '', '', '', sm.daysElapsed, sm.expectedPosts, sm.totalPosts,
    sm.behindPosts, '', sm.todayPosts, sm.todayTarget, '', sm.cadenceMet ? 'cadence met' : sm.pagesBehind + ' pages behind']);
  return { filename: safe + '-report-' + today + '.csv', csv: toCsv_(rows) };
}

// -------------------------------------------------------------- handler ----

function pageByToken_(token) {
  token = String(token || '');
  if (!/^[a-f0-9]{32}$/.test(token)) return null;
  var rows = db_all_('pages');
  for (var i = 0; i < rows.length; i++) if (rows[i].token === token) return rows[i];
  return null;
}

function handlerState_(page) {
  var c = db_find_('campaigns', page.campaign_id);
  if (!c) return { ok: false, error: 'This campaign no longer exists.' };
  var today = cad_today_();
  var posts = db_all_('posts').filter(function (p) { return p.page_id === page.id; });
  var stats = cad_computePage(page, c, posts, today);
  var recent = posts.slice().sort(function (a, b) { return a.submitted_at < b.submitted_at ? 1 : -1; })
    .slice(0, 10).map(function (p) { return { url: p.post_url, at: p.submitted_at, date: p.date }; });
  return {
    ok: true, username: page.username, profile_url: page.profile_url, campaign: c.name, platform: c.platform,
    start: c.start, end: c.end, today: today, stats: stats, recent: recent
  };
}

function apiHandlerGet(token) {
  db_resetCache_();
  var page = pageByToken_(token);
  if (!page) return { ok: false, error: 'This link is not valid any more. Ask your campaign manager for the new link.' };
  return handlerState_(page);
}

function apiHandlerSubmit(token, url) {
  db_resetCache_();
  var page = pageByToken_(token);
  if (!page) return { ok: false, error: 'This link is not valid any more. Ask your campaign manager for the new link.' };
  var res = submitPost_(page, url, null, false);
  var state = handlerState_(page);
  state.submit = res;
  return state;
}

/** Shared by handler submit and manager manual add. Returns {ok, error?, message?}. */
function submitPost_(page, rawUrl, dateOverride, byManager) {
  var c = db_find_('campaigns', page.campaign_id);
  if (!c) return { ok: false, error: 'This campaign no longer exists.' };
  if (!byManager && page.status === 'paused') return { ok: false, error: 'This page is paused. Check with your campaign manager.' };
  var today = cad_today_();
  var date = dateOverride || today;
  if (date < c.start) return { ok: false, error: 'The campaign starts on ' + c.start + '. Posts before that are not counted.' };
  if (date > c.end) return { ok: false, error: 'The campaign ended on ' + c.end + '.' };
  if (date > today) return { ok: false, error: 'Date is in the future.' };
  var r = ig_parsePostUrl(rawUrl);
  if (!r.ok) return { ok: false, error: r.error };
  var cfg = cfg_get_();
  if (String(cfg.verify_username).toLowerCase() !== 'off' && r.username && r.username !== String(page.username).toLowerCase()) {
    return { ok: false, error: 'That link is from @' + r.username + ', but this page is @' + page.username + '.' };
  }
  return withLock_(function () {
    db_invalidate_('posts');
    var all = db_all_('posts');
    for (var i = 0; i < all.length; i++) {
      if (ig_shortcode(all[i].post_url) === r.shortcode) {
        return {
          ok: false, error: all[i].page_id === page.id
            ? 'Already submitted on ' + all[i].date + '.'
            : 'This post was already submitted for another page.'
        };
      }
    }
    var now = cad_now_();
    if (dateOverride && dateOverride !== today) now = dateOverride + ' 23:59:00';
    db_insert_('posts', [{ id: db_newId_('x'), page_id: page.id, post_url: r.url, submitted_at: now, date: date }]);
    return { ok: true, message: 'Saved. Thank you!' };
  });
}

// ===== Db.gs =====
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

// ===== Cadence.gs =====
/**
 * Cadence.gs — pure cadence maths. No Google services used here, so the same
 * file is unit-tested in Node (see dev/test.js).
 *
 * All dates are 'yyyy-MM-dd' strings in Asia/Kolkata. Timestamps are
 * 'yyyy-MM-dd HH:mm:ss' strings in Asia/Kolkata. Both sort correctly as text.
 */

var CADENCE_TZ = 'Asia/Kolkata';

/** Day number (days since epoch) for a 'yyyy-MM-dd' string. */
function cad_dayNum_(s) {
  var p = String(s).split('-');
  return Math.round(Date.UTC(+p[0], +p[1] - 1, +p[2]) / 86400000);
}

/** 'yyyy-MM-dd' for a day number. */
function cad_fromDayNum_(n) {
  return new Date(n * 86400000).toISOString().slice(0, 10);
}

function cad_isDate_(s) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !isNaN(cad_dayNum_(s));
}

/** 'upcoming' | 'active' | 'completed' */
function cad_campaignState(campaign, today) {
  if (today < campaign.start) return 'upcoming';
  if (today > campaign.end) return 'completed';
  return 'active';
}

/** Daily target for a page: its override if set (>0), else the campaign's. */
function cad_pageTarget(page, campaign) {
  var o = Number(page.target_override);
  if (o > 0) return o;
  return Number(campaign.target_per_day) || 0;
}

/** First counted day for a page: its own start (if later) or the campaign start. */
function cad_pageStart(page, campaign) {
  var ps = page && page.start;
  return ps && ps > campaign.start ? ps : campaign.start;
}

/** Days counted so far: start .. min(today, end), inclusive. 0 before start. */
function cad_daysElapsed(campaign, today) {
  if (today < campaign.start) return 0;
  var effEnd = today < campaign.end ? today : campaign.end;
  return cad_dayNum_(effEnd) - cad_dayNum_(campaign.start) + 1;
}

/** Total length of the campaign in days (inclusive). */
function cad_daysTotal(campaign) {
  return cad_dayNum_(campaign.end) - cad_dayNum_(campaign.start) + 1;
}

/**
 * Cadence numbers for one page.
 *   expected  = target x days from start to min(today, end), inclusive
 *   total     = posts whose date falls in start .. min(today, end)
 *   behind    = max(0, expected - total)            (today counts as due)
 *   todayLeft = posts still needed today to hit today's target
 *   missed    = max(0, behind - todayLeft)          (shortfall from earlier days)
 * tone: 'good' (behind 0) | 'warn' (only today's posts outstanding) | 'bad'
 */
function cad_computePage(page, campaign, posts, today) {
  var target = cad_pageTarget(page, campaign);
  var state = cad_campaignState(campaign, today);
  var start = cad_pageStart(page, campaign);
  var days = cad_daysElapsed({ start: start, end: campaign.end }, today);
  var expected = target * days;
  var effEnd = today < campaign.end ? today : campaign.end;
  var total = 0, todayCount = 0, last = '';
  for (var i = 0; i < posts.length; i++) {
    var p = posts[i];
    if (p.date >= start && p.date <= effEnd) total++;
    if (p.date === today) todayCount++;
    if (p.submitted_at > last) last = p.submitted_at;
  }
  var behind = Math.max(0, expected - total);
  var isActive = state === 'active' && today >= start;
  var todayTarget = isActive ? target : 0;
  var todayLeft = isActive ? Math.max(0, target - todayCount) : 0;
  var missed = Math.max(0, behind - todayLeft);
  var paused = page.status === 'paused';
  var tone = behind === 0 ? 'good' : (missed > 0 ? 'bad' : 'warn');
  return {
    target: target,
    start: start,
    days: days,
    expected: expected,
    total: total,
    allPosts: posts.length,
    behind: behind,
    missed: missed,
    todayCount: todayCount,
    todayTarget: todayTarget,
    todayLeft: todayLeft,
    lastPostAt: last,
    paused: paused,
    tone: paused ? 'paused' : tone,
    onTrack: behind === 0,
    state: state
  };
}

/**
 * Campaign roll-up from page stats ([{page, stats}]). Paused pages are shown
 * but excluded from the cadence verdict and expected totals.
 * Overall cadence is met when every active page has met its expected posts.
 */
function cad_summarizeCampaign(campaign, pageStats, today) {
  var active = pageStats.filter(function (ps) { return !ps.stats.paused; });
  var s = {
    state: cad_campaignState(campaign, today),
    daysElapsed: cad_daysElapsed(campaign, today),
    daysTotal: cad_daysTotal(campaign),
    pagesTotal: active.length,
    pagesPaused: pageStats.length - active.length,
    pagesBehind: 0,
    pagesMissed: 0,
    totalPosts: 0,
    expectedPosts: 0,
    todayPosts: 0,
    todayTarget: 0,
    behindPosts: 0
  };
  active.forEach(function (ps) {
    var st = ps.stats;
    if (st.behind > 0) s.pagesBehind++;
    if (st.missed > 0) s.pagesMissed++;
    s.totalPosts += st.total;
    s.expectedPosts += st.expected;
    s.todayPosts += st.todayCount;
    s.todayTarget += st.todayTarget;
    s.behindPosts += st.behind;
  });
  s.cadenceMet = s.state !== 'upcoming' && s.pagesTotal > 0 && s.pagesBehind === 0;
  s.completion = s.expectedPosts > 0 ? Math.min(1, s.totalPosts / s.expectedPosts) : (s.pagesTotal ? 1 : 0);
  return s;
}

/** Sort key: worst first — missed earlier days, then behind, then username. */
function cad_sortPages(pageStats) {
  return pageStats.slice().sort(function (a, b) {
    if (a.stats.paused !== b.stats.paused) return a.stats.paused ? 1 : -1;
    if (b.stats.missed !== a.stats.missed) return b.stats.missed - a.stats.missed;
    if (b.stats.behind !== a.stats.behind) return b.stats.behind - a.stats.behind;
    return String(a.page.username).localeCompare(String(b.page.username));
  });
}

/**
 * Posts per day for a campaign, start .. min(today, end).
 * pages: [{page, posts}] — expected per day sums targets of non-paused pages
 * that had started counting by that day.
 */
function cad_dailySeries(campaign, pagesWithPosts, today) {
  var out = [];
  if (today < campaign.start) return out;
  var a = cad_dayNum_(campaign.start);
  var b = cad_dayNum_(today < campaign.end ? today : campaign.end);
  var counts = {};
  pagesWithPosts.forEach(function (pw) {
    pw.posts.forEach(function (p) { counts[p.date] = (counts[p.date] || 0) + 1; });
  });
  for (var n = a; n <= b; n++) {
    var d = cad_fromDayNum_(n), expected = 0;
    pagesWithPosts.forEach(function (pw) {
      if (pw.page.status !== 'paused' && cad_pageStart(pw.page, campaign) <= d) expected += cad_pageTarget(pw.page, campaign);
    });
    out.push({ date: d, posts: counts[d] || 0, expected: expected });
  }
  return out;
}

// ===== Instagram.gs =====
/**
 * Instagram.gs — pure URL parsing (unit-tested in Node).
 */

var IG_RESERVED_ = ['p', 'reel', 'reels', 'tv', 'stories', 'explore', 'accounts', 'direct', 'about', 'developer', 'legal'];

/**
 * Parse an Instagram post / reel link.
 * Accepts e.g. https://www.instagram.com/reel/C9xYz12AbcD/?igsh=...
 *              instagram.com/p/C9xYz12AbcD
 *              https://www.instagram.com/some.user/reel/C9xYz12AbcD/
 * Returns {ok, shortcode, url (canonical), username ('' if not in link)} or {ok:false, error}.
 */
function ig_parsePostUrl(raw) {
  var s = String(raw || '').trim();
  if (!s) return { ok: false, error: 'Paste the Instagram post link.' };
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  var m = s.match(/^https?:\/\/(?:www\.|m\.)?instagram\.com\/(?:([A-Za-z0-9._]{1,30})\/)?(p|reel|reels|tv)\/([A-Za-z0-9_-]{5,64})\/?(?:[?#].*)?$/i);
  if (!m) {
    if (!/^https?:\/\/(?:www\.|m\.)?instagram\.com\//i.test(s)) {
      return { ok: false, error: 'That is not an instagram.com link.' };
    }
    return { ok: false, error: 'Paste the link of a post or reel (it contains /p/ or /reel/), not a profile or story.' };
  }
  var user = (m[1] || '').toLowerCase();
  if (IG_RESERVED_.indexOf(user) >= 0) user = '';
  var kind = m[2].toLowerCase();
  kind = kind === 'p' ? 'p' : (kind === 'tv' ? 'tv' : 'reel');
  var code = m[3];
  return { ok: true, shortcode: code, url: 'https://www.instagram.com/' + kind + '/' + code + '/', username: user };
}

/** Shortcode of an already-stored (canonical) post URL, '' if none. */
function ig_shortcode(url) {
  var r = ig_parsePostUrl(url);
  return r.ok ? r.shortcode : '';
}

/**
 * Parse a page reference: '@name', 'name', or a profile link.
 * Returns {ok, username, url} or {ok:false, error}.
 */
function ig_parseProfile(raw) {
  var s = String(raw || '').trim();
  if (!s) return { ok: false, error: 'Empty username.' };
  var user = '';
  var m = s.match(/^(?:https?:\/\/)?(?:www\.|m\.)?instagram\.com\/([A-Za-z0-9._]{1,30})\/?(?:[?#].*)?$/i);
  if (m) user = m[1];
  else if (/^@?[A-Za-z0-9._]{1,30}$/.test(s)) user = s.replace(/^@/, '');
  else return { ok: false, error: 'Not a username or instagram.com profile link: ' + s };
  user = user.toLowerCase();
  if (IG_RESERVED_.indexOf(user) >= 0) return { ok: false, error: 'Not a profile link: ' + s };
  return { ok: true, username: user, url: 'https://www.instagram.com/' + user + '/' };
}

// ===== Summary.gs =====
/**
 * Summary.gs — daily "behind pages" digest by email (and optional webhook
 * for WhatsApp via Make / Zapier / Twilio etc.).
 */

/** Build per-owner digests of active campaigns. */
function summary_build_() {
  db_resetCache_();
  var today = cad_today_();
  var pages = db_all_('pages');
  var pbp = postsByPage_();
  var byOwner = {};
  db_all_('campaigns').forEach(function (c) {
    if (cad_campaignState(c, today) !== 'active') return;
    var b = buildCampaign_(c, pages, pbp, today);
    var behind = cad_sortPages(b.list).filter(function (ps) { return !ps.stats.paused && ps.stats.behind > 0; });
    var owner = String(c.owner).toLowerCase();
    (byOwner[owner] = byOwner[owner] || []).push({ campaign: c, summary: b.summary, behind: behind });
  });
  return { today: today, byOwner: byOwner };
}

function esc_(s) {
  return String(s).replace(/[&<>"]/g, function (ch) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]; });
}

function summary_text_(items, today) {
  var lines = ['Cadence summary ' + today];
  items.forEach(function (it) {
    var s = it.summary;
    lines.push('');
    lines.push(it.campaign.name + ' (' + it.campaign.platform + '): ' +
      (s.cadenceMet ? 'cadence met' : s.pagesBehind + '/' + s.pagesTotal + ' pages behind') +
      ', today ' + s.todayPosts + '/' + s.todayTarget);
    it.behind.forEach(function (ps) {
      lines.push('  @' + ps.page.username + ': ' + ps.stats.behind + ' behind, today ' + ps.stats.todayCount + '/' + ps.stats.todayTarget);
    });
  });
  return lines.join('\n');
}

function summary_html_(items, today) {
  var h = '<div style="font-family:Arial,sans-serif;font-size:14px;color:#191919">';
  h += '<h2 style="margin:0 0 4px">Cadence summary</h2><div style="color:#666">' + today + ' (IST)</div>';
  items.forEach(function (it) {
    var s = it.summary, c = it.campaign;
    var badge = s.cadenceMet
      ? '<span style="background:#e3f6e6;color:#006c10;padding:2px 8px;border-radius:10px">✓ Cadence met</span>'
      : '<span style="background:#fde8e8;color:#b42324;padding:2px 8px;border-radius:10px">✕ ' + s.pagesBehind + ' of ' + s.pagesTotal + ' pages behind</span>';
    h += '<h3 style="margin:20px 0 6px">' + esc_(c.name) + ' <span style="color:#666;font-weight:normal">· ' + esc_(c.platform) + '</span></h3>';
    h += '<div>' + badge + ' &nbsp; Today ' + s.todayPosts + '/' + s.todayTarget + ' · Total ' + s.totalPosts + '/' + s.expectedPosts + '</div>';
    if (it.behind.length) {
      h += '<table style="border-collapse:collapse;margin-top:8px"><tr style="text-align:left;color:#666"><th style="padding:4px 12px 4px 0">Page</th><th style="padding:4px 12px 4px 0">Today</th><th style="padding:4px 12px 4px 0">Behind</th><th style="padding:4px 0">Last post</th></tr>';
      it.behind.forEach(function (ps) {
        var st = ps.stats;
        h += '<tr><td style="padding:4px 12px 4px 0">@' + esc_(ps.page.username) + '</td><td style="padding:4px 12px 4px 0">' + st.todayCount + '/' + st.todayTarget +
          '</td><td style="padding:4px 12px 4px 0;color:#b42324;font-weight:bold">' + st.behind + '</td><td style="padding:4px 0;color:#666">' + esc_(st.lastPostAt || 'never') + '</td></tr>';
      });
      h += '</table>';
    }
  });
  return h + '</div>';
}

/** Time-triggered. Emails each owner about their active campaigns. */
function sendDailySummary() {
  var data = summary_build_();
  var cfg = cfg_get_();
  var sent = 0;
  Object.keys(data.byOwner).forEach(function (owner) {
    var items = data.byOwner[owner];
    var behindCount = items.reduce(function (n, it) { return n + it.summary.pagesBehind; }, 0);
    var subject = behindCount
      ? 'Cadence: ' + behindCount + ' page' + (behindCount === 1 ? '' : 's') + ' behind — ' + data.today
      : 'Cadence: all pages on track — ' + data.today;
    var opts = { to: owner, subject: subject, htmlBody: summary_html_(items, data.today), body: summary_text_(items, data.today) };
    if (String(cfg.summary_cc || '').trim()) opts.cc = cfg.summary_cc;
    MailApp.sendEmail(opts);
    sent++;
    var hook = String(cfg.whatsapp_webhook_url || '').trim();
    if (hook) {
      UrlFetchApp.fetch(hook, {
        method: 'post', contentType: 'application/json', muteHttpExceptions: true,
        payload: JSON.stringify({ owner: owner, date: data.today, behind_pages: behindCount, text: summary_text_(items, data.today) })
      });
    }
  });
  return sent;
}

/** (Re)install the daily trigger at config summary_hour, IST. */
function installDailyTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'sendDailySummary') ScriptApp.deleteTrigger(t);
  });
  var hour = Math.max(0, Math.min(23, parseInt(cfg_get_().summary_hour, 10) || 21));
  ScriptApp.newTrigger('sendDailySummary').timeBased().everyDays(1).atHour(hour).inTimezone(CADENCE_TZ).create();
  return hour;
}

function apiInstallTrigger() {
  var u = auth_manager_();
  if (!u.isAdmin) throw new Error('Admins only.');
  return installDailyTrigger();
}

function apiSendSummaryNow() {
  var u = auth_manager_();
  if (!u.isAdmin) throw new Error('Admins only.');
  return sendDailySummary();
}

// ===== HTML pages =====
var HTML_BUNDLE = {
  Index: "<!DOCTYPE html>\n<html>\n<head>\n<base target=\"_top\">\n<?!= include('Styles') ?>\n<style>\n  .topbar { position: sticky; top: 0; z-index: 20; display: flex; align-items: center; gap: 12px; height: 56px; padding: 0 20px;\n    background: color-mix(in srgb, var(--surface) 92%, transparent); backdrop-filter: blur(8px); border-bottom: 1px solid var(--border); }\n  .brand { display: flex; align-items: center; gap: 8px; font-weight: 700; font-size: 15px; cursor: pointer; }\n  .brand .dot { width: 22px; height: 22px; border-radius: 6px; background: var(--accent); display: grid; place-items: center; color: #fff; font-size: 13px; }\n  .spacer { flex: 1; }\n  .who { color: var(--text-2); font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 240px; }\n  main { max-width: 1200px; margin: 0 auto; padding: 24px 20px 60px; }\n  .title-row { display: flex; align-items: flex-start; gap: 12px; flex-wrap: wrap; margin-bottom: 18px; }\n  .title-row h1 { margin: 0; font-size: 22px; line-height: 1.25; }\n  .title-row .actions { margin-left: auto; display: flex; gap: 8px; flex-wrap: wrap; }\n  .meta { display: flex; flex-wrap: wrap; gap: 6px 14px; color: var(--text-2); font-size: 13px; margin-top: 6px; align-items: center; }\n  .back { display: inline-flex; align-items: center; gap: 4px; color: var(--text-2); font-size: 13px; margin-bottom: 10px; cursor: pointer; }\n  .back:hover { color: var(--text); }\n\n  .kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin-bottom: 18px; }\n  .kpi { padding: 14px 16px; }\n  .kpi .k { font-size: 12px; color: var(--text-2); font-weight: 600; }\n  .kpi .v { font-size: 26px; font-weight: 700; margin-top: 4px; line-height: 1.1; }\n  .kpi .v small { font-size: 15px; color: var(--text-2); font-weight: 500; }\n  .kpi .d { font-size: 12px; color: var(--text-2); margin-top: 4px; }\n\n  .filters { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; align-items: center; }\n  .filters .input { width: auto; min-width: 140px; height: 36px; }\n  .filters .search { flex: 1; min-width: 180px; }\n  .seg { display: inline-flex; border: 1px solid var(--border); border-radius: 8px; overflow: hidden; background: var(--surface); }\n  .seg button { border: 0; background: transparent; height: 34px; padding: 0 12px; cursor: pointer; color: var(--text-2); font-weight: 500; }\n  .seg button + button { border-left: 1px solid var(--border); }\n  .seg button.on { background: var(--accent-soft); color: var(--accent); }\n\n  table.t { width: 100%; border-collapse: collapse; }\n  .t th { text-align: left; font-size: 12px; font-weight: 600; color: var(--text-2); padding: 10px 14px; border-bottom: 1px solid var(--border); white-space: nowrap; }\n  .t td { padding: 12px 14px; border-bottom: 1px solid var(--border); vertical-align: middle; }\n  .t tr:last-child td { border-bottom: 0; }\n  .t tr.click { cursor: pointer; }\n  .t tr.click:hover td { background: var(--surface-2); }\n  .t tr.row-bad td { background: var(--bad-row); }\n  .t tr.row-bad td:first-child { box-shadow: inset 3px 0 0 var(--bad); }\n  .t tr.row-paused td { opacity: .6; }\n  .t .r { text-align: right; }\n  .cname { font-weight: 600; }\n  .bar { height: 6px; border-radius: 3px; background: var(--muted-bg); overflow: hidden; width: 100px; margin-top: 5px; }\n  .bar > i { display: block; height: 100%; border-radius: 3px; background: var(--series-1); }\n  .linkcell { display: flex; gap: 6px; align-items: center; }\n  .linkcell code { font-size: 12px; color: var(--text-2); max-width: 150px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; display: inline-block; }\n  .empty { padding: 48px 20px; text-align: center; color: var(--text-2); }\n  .section-h { display: flex; align-items: center; gap: 10px; margin: 26px 0 10px; }\n  .section-h h2 { font-size: 16px; margin: 0; }\n\n  .grid2 { display: grid; grid-template-columns: 3fr 2fr; gap: 12px; margin-top: 26px; }\n  .chart-card { padding: 16px; min-width: 0; }\n  .chart-card h3 { margin: 0; font-size: 14px; }\n  .chart-card .sub { font-size: 12px; color: var(--text-2); margin: 2px 0 10px; }\n  .chart { position: relative; }\n  .chart svg { display: block; width: 100%; overflow: visible; }\n  .chart .axis { font-size: 11px; fill: var(--text-2); }\n  .tip { position: absolute; pointer-events: none; background: var(--text); color: var(--bg); font-size: 12px; padding: 6px 9px; border-radius: 6px;\n    white-space: nowrap; transform: translate(-50%, -100%); margin-top: -8px; z-index: 5; }\n  .lb { list-style: none; padding: 0; margin: 0; }\n  .lb li { display: grid; grid-template-columns: 22px minmax(0, 1fr) auto; gap: 8px; align-items: center; padding: 7px 0; border-top: 1px solid var(--border); font-size: 13px; }\n  .lb li:first-child { border-top: 0; }\n  .lb .rank { color: var(--text-3); font-variant-numeric: tabular-nums; }\n  .lb .nm { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n  .lb .bar { width: 100%; margin-top: 4px; }\n\n  .menu { position: absolute; z-index: 40; background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 4px;\n    box-shadow: 0 8px 30px rgba(0,0,0,.15); min-width: 190px; }\n  .menu button { display: block; width: 100%; text-align: left; border: 0; background: none; padding: 8px 10px; border-radius: 6px; cursor: pointer; }\n  .menu button:hover { background: var(--surface-2); }\n  .menu button.danger { color: var(--bad); }\n\n  .overlay { position: fixed; inset: 0; background: rgba(0,0,0,.4); z-index: 50; display: flex; align-items: flex-start; justify-content: center; padding: 60px 16px; overflow: auto; }\n  .modal { width: 100%; max-width: 520px; padding: 20px; }\n  .modal h2 { margin: 0 0 14px; font-size: 18px; }\n  .modal .foot { display: flex; justify-content: flex-end; gap: 8px; margin-top: 16px; }\n  .two { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }\n  .err { background: var(--bad-bg); color: var(--bad); padding: 8px 12px; border-radius: 8px; margin-bottom: 12px; font-size: 13px; white-space: pre-line; }\n  .note { background: var(--warn-bg); color: var(--warn); padding: 10px 14px; border-radius: 10px; margin-bottom: 16px; font-size: 13px; }\n  .postlist { max-height: 50vh; overflow: auto; margin: 0 -20px; }\n  .postlist .t td { padding: 8px 20px; }\n\n  .mobile-only { display: none; }\n  @media (max-width: 860px) {\n    .kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); }\n    .grid2 { grid-template-columns: 1fr; }\n    .linkcell code { display: none; }\n  }\n  @media (max-width: 700px) {\n    main { padding: 16px 12px 60px; }\n    .topbar { padding: 0 12px; }\n    .who { display: none; }\n    .title-row .actions { margin-left: 0; width: 100%; }\n    .two { grid-template-columns: 1fr; }\n    /* Tables become stacked cards on phones */\n    table.stack, table.stack tbody, table.stack tr, table.stack td { display: block; width: 100%; }\n    table.stack thead { display: none; }\n    table.stack tr { padding: 12px 14px; border-bottom: 1px solid var(--border); position: relative; }\n    table.stack tr:last-child { border-bottom: 0; }\n    table.stack td { border: 0; padding: 2px 0; background: transparent !important; box-shadow: none !important; }\n    table.stack td[data-l]::before { content: attr(data-l) \": \"; color: var(--text-2); font-size: 12px; }\n    table.stack tr.row-bad { background: var(--bad-row); box-shadow: inset 3px 0 0 var(--bad); }\n    table.stack td.act { position: absolute; top: 10px; right: 10px; width: auto; }\n    table.stack .bar { display: none; }\n    table.stack td[data-l] > div { display: inline; }\n    table.stack td[data-l] > div + div::before { content: ' · '; }\n    .mobile-only { display: initial; }\n    .hide-sm { display: none !important; }\n  }\n</style>\n</head>\n<body>\n<header class=\"topbar\">\n  <div class=\"brand\" id=\"home\"><span class=\"dot\">✓</span>Cadence Tracker</div>\n  <div class=\"spacer\"></div>\n  <span class=\"who\" id=\"who\"></span>\n  <button class=\"btn icon ghost hidden\" id=\"settingsBtn\" title=\"Admin settings\" aria-label=\"Admin settings\"><svg width=\"18\" height=\"18\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><circle cx=\"12\" cy=\"12\" r=\"3\"/><path d=\"M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z\"/></svg></button>\n  <button class=\"btn icon ghost\" id=\"themeBtn\" title=\"Toggle light / dark\" aria-label=\"Toggle light / dark\"><svg width=\"18\" height=\"18\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z\"/></svg></button>\n</header>\n<main id=\"view\"><div class=\"empty\"><span class=\"spinner\"></span></div></main>\n<?!= include('App') ?>\n</body>\n</html>\n",
  App: "<script>\n/* Manager dashboard — vanilla JS single-page app talking to Code.gs via google.script.run. */\nvar S = { route: '#/', boot: null, campaigns: [], current: null, filters: { q: '', owner: '', platform: '', state: 'active' } };\n\n// ----------------------------------------------------------------- utils --\nfunction $(sel, root) { return (root || document).querySelector(sel); }\nfunction esc(s) { return String(s == null ? '' : s).replace(/[&<>\"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', \"'\": '&#39;' }[c]; }); }\nfunction api(fn) {\n  var args = Array.prototype.slice.call(arguments, 1);\n  return new Promise(function (resolve, reject) {\n    var r = google.script.run.withSuccessHandler(resolve).withFailureHandler(function (e) { reject(e && e.message ? e : new Error(String(e))); });\n    r[fn].apply(r, args);\n  });\n}\nfunction toast(msg, isErr) {\n  var t = document.createElement('div');\n  t.className = 'toast' + (isErr ? ' err' : '');\n  t.textContent = msg;\n  document.body.appendChild(t);\n  setTimeout(function () { t.remove(); }, isErr ? 5000 : 2200);\n}\nfunction fail(e) { toast((e && e.message || String(e)).replace(/^Error:\\s*/, ''), true); }\nfunction istMs(ts) { return Date.parse(ts.replace(' ', 'T') + '+05:30'); }\nfunction ago(ts) {\n  if (!ts) return '—';\n  var m = Math.round((Date.now() - istMs(ts)) / 60000);\n  if (m < 1) return 'just now';\n  if (m < 60) return m + 'm ago';\n  var h = Math.round(m / 60);\n  if (h < 24) return h + 'h ago';\n  var d = Math.round(h / 24);\n  return d + 'd ago';\n}\nfunction fmtDate(d) {\n  if (!d) return '';\n  return new Date(d + 'T00:00:00Z').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });\n}\nfunction fmtShort(d) { return new Date(d + 'T00:00:00Z').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' }); }\nfunction plural(n, w) { return n + ' ' + w + (n === 1 ? '' : 's'); }\nfunction pct(a, b) { return b ? Math.min(100, Math.round(a / b * 100)) : 0; }\n\nfunction copyText(text) {\n  function fallback() {\n    var ta = document.createElement('textarea');\n    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';\n    document.body.appendChild(ta); ta.select();\n    var ok = false; try { ok = document.execCommand('copy'); } catch (e) { ok = false; }\n    ta.remove();\n    if (ok) toast('Link copied'); else promptCopy(text);\n  }\n  if (navigator.clipboard && navigator.clipboard.writeText) {\n    navigator.clipboard.writeText(text).then(function () { toast('Link copied'); }, fallback);\n  } else fallback();\n}\nfunction promptCopy(text) {\n  modal('<h2>Copy link</h2><input class=\"input\" id=\"cp\" readonly value=\"' + esc(text) + '\"><div class=\"foot\"><button class=\"btn\" data-close>Done</button></div>');\n  var i = $('#cp'); i.focus(); i.select();\n}\n\nfunction download(filename, text) {\n  var blob = new Blob(['﻿' + text], { type: 'text/csv;charset=utf-8' });\n  var a = document.createElement('a');\n  a.href = URL.createObjectURL(blob); a.download = filename;\n  document.body.appendChild(a); a.click();\n  setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);\n}\n\n// -------------------------------------------------------------- theming --\nfunction applyTheme(t) {\n  if (t) document.documentElement.setAttribute('data-theme', t); else document.documentElement.removeAttribute('data-theme');\n}\ntry { applyTheme(localStorage.getItem('cadence-theme')); } catch (e) {}\n$('#themeBtn').onclick = function () {\n  var cur = document.documentElement.getAttribute('data-theme') ||\n    (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');\n  var next = cur === 'dark' ? 'light' : 'dark';\n  applyTheme(next);\n  try { localStorage.setItem('cadence-theme', next); } catch (e) {}\n  if (S.current) drawCharts(S.current);\n};\n\n// ---------------------------------------------------------------- modal --\nfunction modal(html, onReady) {\n  closeModal();\n  var o = document.createElement('div');\n  o.className = 'overlay'; o.id = 'overlay';\n  o.innerHTML = '<div class=\"card modal\" role=\"dialog\" aria-modal=\"true\">' + html + '</div>';\n  o.addEventListener('mousedown', function (e) { if (e.target === o) closeModal(); });\n  o.addEventListener('click', function (e) { if (e.target.closest('[data-close]')) closeModal(); });\n  document.body.appendChild(o);\n  var f = o.querySelector('input:not([readonly]),select,textarea'); if (f) f.focus();\n  if (onReady) onReady(o);\n  return o;\n}\nfunction closeModal() { var o = $('#overlay'); if (o) o.remove(); }\ndocument.addEventListener('keydown', function (e) { if (e.key === 'Escape') { closeModal(); closeMenu(); } });\n\nfunction confirmBox(title, body, okLabel, danger) {\n  return new Promise(function (resolve) {\n    modal('<h2>' + esc(title) + '</h2><p class=\"muted\" style=\"margin:0\">' + body + '</p><div class=\"foot\"><button class=\"btn\" data-close>Cancel</button><button class=\"btn ' + (danger ? 'primary\" style=\"background:var(--bad);border-color:var(--bad)' : 'primary') + '\" id=\"ok\">' + esc(okLabel) + '</button></div>',\n      function (o) { $('#ok', o).onclick = function () { closeModal(); resolve(true); }; });\n  });\n}\n\nfunction closeMenu() { var m = $('#menu'); if (m) m.remove(); }\nfunction openMenu(anchor, items) {\n  closeMenu();\n  var m = document.createElement('div');\n  m.className = 'menu'; m.id = 'menu';\n  m.innerHTML = items.map(function (it, i) { return '<button data-i=\"' + i + '\" class=\"' + (it.danger ? 'danger' : '') + '\">' + esc(it.label) + '</button>'; }).join('');\n  document.body.appendChild(m);\n  var r = anchor.getBoundingClientRect();\n  var left = Math.min(window.innerWidth - m.offsetWidth - 8, r.right - m.offsetWidth + window.scrollX);\n  m.style.left = Math.max(8, left) + 'px';\n  m.style.top = (r.bottom + window.scrollY + 4) + 'px';\n  m.onclick = function (e) { var b = e.target.closest('button'); if (!b) return; closeMenu(); items[+b.dataset.i].run(); };\n  setTimeout(function () { document.addEventListener('click', closeMenu, { once: true }); }, 0);\n}\n\n// ---------------------------------------------------------------- badges --\nfunction cadenceBadge(s) {\n  if (s.state === 'upcoming') return '<span class=\"badge neutral\">Starts soon</span>';\n  if (!s.pagesTotal) return '<span class=\"badge neutral\">No pages</span>';\n  if (s.cadenceMet) return '<span class=\"badge good\">✓ Cadence met</span>';\n  if (!s.pagesMissed && s.state === 'active') return '<span class=\"badge warn\">◷ Due today</span>';\n  return '<span class=\"badge bad\">✕ Not met</span>';\n}\nfunction stateBadge(state) {\n  return { active: '<span class=\"badge info\">Active</span>', upcoming: '<span class=\"badge neutral\">Upcoming</span>', completed: '<span class=\"badge neutral\">Completed</span>' }[state];\n}\nfunction pageBadge(st) {\n  if (st.paused) return '<span class=\"badge paused\">⏸ Paused</span>';\n  if (st.state === 'upcoming') return '<span class=\"badge neutral\">Not started</span>';\n  if (st.behind === 0) return '<span class=\"badge good\">✓ On track</span>';\n  if (st.missed === 0) return '<span class=\"badge warn\" title=\"Only today\\'s posts are outstanding\">◷ ' + st.behind + ' due today</span>';\n  return '<span class=\"badge bad\" title=\"' + st.missed + ' missed on earlier days\">✕ ' + st.behind + ' behind</span>';\n}\n\n// -------------------------------------------------------------- routing --\nfunction go(r) {\n  S.route = r;\n  try { google.script.history.push({ r: r }, {}, r.replace(/^#\\/?/, '')); } catch (e) {}\n  route();\n}\nfunction route() {\n  closeMenu(); closeModal(); window.scrollTo(0, 0);\n  var m = /^#\\/c\\/(.+)$/.exec(S.route || '');\n  if (m) showCampaign(decodeURIComponent(m[1])); else showList();\n}\n// Browser back/forward inside the Apps Script frame.\ntry { google.script.history.setChangeHandler(function (e) { S.route = (e.state && e.state.r) || '#/'; route(); }); } catch (e) {}\n$('#home').onclick = function () { go('#/'); };\n\n// ------------------------------------------------------------ list view --\nfunction showList() {\n  S.current = null;\n  var v = $('#view');\n  if (!S.campaigns.length) v.innerHTML = '<div class=\"empty\"><span class=\"spinner\"></span></div>';\n  api('apiListCampaigns').then(function (list) { S.campaigns = list; renderList(); }).catch(function (e) {\n    v.innerHTML = '<div class=\"empty\">' + esc(e.message) + '</div>';\n  });\n}\n\nfunction filteredCampaigns() {\n  var f = S.filters;\n  return S.campaigns.filter(function (c) {\n    if (f.state !== 'all' && c.summary.state !== f.state) return false;\n    if (f.owner && c.owner !== f.owner) return false;\n    if (f.platform && c.platform !== f.platform) return false;\n    if (f.q && (c.name + ' ' + c.platform + ' ' + c.owner).toLowerCase().indexOf(f.q.toLowerCase()) < 0) return false;\n    return true;\n  });\n}\n\nfunction renderList() {\n  var v = $('#view'), f = S.filters;\n  var owners = {}, platforms = {};\n  S.campaigns.forEach(function (c) { owners[c.owner] = 1; platforms[c.platform] = 1; });\n  var active = S.campaigns.filter(function (c) { return c.summary.state === 'active'; });\n  var k = active.reduce(function (a, c) {\n    var s = c.summary;\n    a.behind += s.pagesBehind; a.missed += s.pagesMissed; a.pages += s.pagesTotal; a.tp += s.todayPosts; a.tt += s.todayTarget;\n    a.met += s.cadenceMet ? 1 : 0; return a;\n  }, { behind: 0, missed: 0, pages: 0, tp: 0, tt: 0, met: 0 });\n\n  var html = '<div class=\"title-row\"><div><h1>Campaigns</h1><div class=\"meta\">' +\n    (S.boot.isAdmin ? 'Admin view · all campaigns' : 'Your campaigns') + ' · Today ' + fmtDate(S.boot.today) + ' IST</div></div>' +\n    '<div class=\"actions\"><button class=\"btn primary\" id=\"newC\">＋ New campaign</button></div></div>';\n\n  if (!S.boot.handlerUrlSet && S.boot.isAdmin) {\n    html += '<div class=\"note\">⚠︎ <b>handler_url</b> is not set in the <i>config</i> tab, so handler links point at this deployment. Handlers outside your domain will not be able to open them. See README → Deploy.</div>';\n  }\n\n  html += '<div class=\"kpis\">' +\n    kpi('Active campaigns', active.length, '', k.met + ' meeting cadence') +\n    kpi('Pages behind', k.behind, ' / ' + k.pages, k.missed ? k.missed + ' missed earlier days' : 'none missed earlier days', k.missed ? 'bad' : '') +\n    kpi('Posts today', k.tp, ' / ' + k.tt, pct(k.tp, k.tt) + '% of today’s target') +\n    kpi('Campaigns', S.campaigns.length, '', S.campaigns.filter(function (c) { return c.summary.state === 'completed'; }).length + ' completed') +\n    '</div>';\n\n  html += '<div class=\"filters\">' +\n    '<input class=\"input search\" id=\"fq\" placeholder=\"Search campaigns\" value=\"' + esc(f.q) + '\">' +\n    '<select class=\"input\" id=\"fo\"><option value=\"\">All owners</option>' + Object.keys(owners).sort().map(function (o) { return '<option' + (o === f.owner ? ' selected' : '') + '>' + esc(o) + '</option>'; }).join('') + '</select>' +\n    '<select class=\"input\" id=\"fp\"><option value=\"\">All platforms</option>' + Object.keys(platforms).sort().map(function (o) { return '<option' + (o === f.platform ? ' selected' : '') + '>' + esc(o) + '</option>'; }).join('') + '</select>' +\n    '<div class=\"seg\" id=\"fs\">' + ['active', 'upcoming', 'completed', 'all'].map(function (s) {\n      return '<button data-s=\"' + s + '\" class=\"' + (f.state === s ? 'on' : '') + '\">' + s[0].toUpperCase() + s.slice(1) + '</button>';\n    }).join('') + '</div></div>';\n\n  html += '<div class=\"card\" id=\"clist\"></div>';\n  v.innerHTML = html;\n  renderCampaignRows();\n\n  $('#newC').onclick = function () { campaignForm(); };\n  $('#fq').oninput = function () { f.q = this.value; renderCampaignRows(); };\n  $('#fo').onchange = function () { f.owner = this.value; renderCampaignRows(); };\n  $('#fp').onchange = function () { f.platform = this.value; renderCampaignRows(); };\n  $('#fs').onclick = function (e) {\n    var b = e.target.closest('button'); if (!b) return;\n    f.state = b.dataset.s;\n    Array.prototype.forEach.call(this.children, function (x) { x.classList.toggle('on', x === b); });\n    renderCampaignRows();\n  };\n}\n\nfunction kpi(label, value, of, detail, tone) {\n  return '<div class=\"card kpi\"><div class=\"k\">' + esc(label) + '</div><div class=\"v num\"' + (tone === 'bad' && value ? ' style=\"color:var(--bad)\"' : '') + '>' + value +\n    (of ? '<small>' + of + '</small>' : '') + '</div>' + (detail ? '<div class=\"d\">' + detail + '</div>' : '') + '</div>';\n}\n\nfunction renderCampaignRows() {\n  var list = filteredCampaigns(), box = $('#clist');\n  if (!list.length) {\n    box.innerHTML = '<div class=\"empty\">' + (S.campaigns.length ? 'No campaigns match these filters.' : 'No campaigns yet. Create your first one.') + '</div>';\n    return;\n  }\n  box.innerHTML = '<table class=\"t stack\"><thead><tr><th>Campaign</th><th>Owner</th><th>Dates</th><th>Pages behind</th><th>Posts</th><th>Today</th><th>Cadence</th></tr></thead><tbody>' +\n    list.map(function (c) {\n      var s = c.summary;\n      var day = s.state === 'active' ? 'Day ' + s.daysElapsed + ' of ' + s.daysTotal : (s.state === 'upcoming' ? 'Starts ' + fmtShort(c.start) : 'Ended ' + fmtShort(c.end));\n      return '<tr class=\"click' + (s.state === 'active' && s.pagesMissed ? ' row-bad' : '') + '\" data-id=\"' + esc(c.id) + '\">' +\n        '<td><div class=\"cname\">' + esc(c.name) + '</div><div class=\"small muted\">' + esc(c.platform) + ' · ' + c.target_per_day + '/day per page</div></td>' +\n        '<td data-l=\"Owner\" class=\"small\">' + esc(c.owner) + '</td>' +\n        '<td data-l=\"Dates\" class=\"small\"><div>' + fmtShort(c.start) + ' – ' + fmtShort(c.end) + '</div><div class=\"muted\">' + day + '</div></td>' +\n        '<td data-l=\"Pages behind\" class=\"num\">' + (s.pagesBehind ? '<b style=\"color:var(--' + (s.pagesMissed ? 'bad' : 'warn') + ')\">' + s.pagesBehind + '</b>' : '0') + ' / ' + s.pagesTotal + '</td>' +\n        '<td data-l=\"Posts\" class=\"num\">' + s.totalPosts + ' / ' + s.expectedPosts + '<div class=\"bar\"><i style=\"width:' + pct(s.totalPosts, s.expectedPosts) + '%\"></i></div></td>' +\n        '<td data-l=\"Today\" class=\"num\">' + (s.state === 'active' ? s.todayPosts + ' / ' + s.todayTarget : '—') + '</td>' +\n        '<td>' + cadenceBadge(s) + '</td></tr>';\n    }).join('') + '</tbody></table>';\n  box.querySelector('tbody').onclick = function (e) {\n    var tr = e.target.closest('tr'); if (tr) go('#/c/' + encodeURIComponent(tr.dataset.id));\n  };\n}\n\n// --------------------------------------------------------- campaign form --\nfunction campaignForm(c) {\n  var isNew = !c;\n  c = c || { name: '', platform: S.boot.platforms[0] || '', target_per_day: 3, start: S.boot.today, end: '', owner: S.boot.user };\n  var plats = S.boot.platforms.slice();\n  if (c.platform && plats.indexOf(c.platform) < 0) plats.push(c.platform);\n  modal('<h2>' + (isNew ? 'New campaign' : 'Edit campaign') + '</h2><div id=\"ferr\" class=\"err hidden\"></div>' +\n    '<label class=\"field\"><span>Campaign name</span><input class=\"input\" id=\"cn\" value=\"' + esc(c.name) + '\" placeholder=\"e.g. Made in Heaven S3 launch\"></label>' +\n    '<div class=\"two\"><label class=\"field\"><span>OTT platform</span><select class=\"input\" id=\"cp\">' + plats.map(function (p) { return '<option' + (p === c.platform ? ' selected' : '') + '>' + esc(p) + '</option>'; }).join('') + '</select></label>' +\n    '<label class=\"field\"><span>Posts per page per day</span><select class=\"input\" id=\"ct\">' + [1, 2, 3, 4, 5, 6].map(function (n) { return '<option' + (n === +c.target_per_day ? ' selected' : '') + '>' + n + '</option>'; }).join('') + '</select></label></div>' +\n    '<div class=\"two\"><label class=\"field\"><span>Start date</span><input class=\"input\" type=\"date\" id=\"cs\" value=\"' + esc(c.start) + '\"></label>' +\n    '<label class=\"field\"><span>End date</span><input class=\"input\" type=\"date\" id=\"ce\" value=\"' + esc(c.end) + '\"></label></div>' +\n    '<label class=\"field\"><span>Owner (email)</span><input class=\"input\" type=\"email\" id=\"co\" value=\"' + esc(c.owner) + '\"></label>' +\n    '<div class=\"small muted\">Managers see campaigns they own; admins see all.</div>' +\n    '<div class=\"foot\"><button class=\"btn\" data-close>Cancel</button><button class=\"btn primary\" id=\"save\">' + (isNew ? 'Create campaign' : 'Save') + '</button></div>',\n    function (o) {\n      $('#cs', o).onchange = function () {\n        if (!$('#ce', o).value && this.value) {\n          var d = new Date(this.value + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 29);\n          $('#ce', o).value = d.toISOString().slice(0, 10);\n        }\n      };\n      $('#save', o).onclick = function () {\n        var btn = this;\n        var data = { id: c.id, name: $('#cn', o).value, platform: $('#cp', o).value, target_per_day: +$('#ct', o).value, start: $('#cs', o).value, end: $('#ce', o).value, owner: $('#co', o).value };\n        btn.disabled = true;\n        api('apiSaveCampaign', data).then(function (id) {\n          closeModal(); toast(isNew ? 'Campaign created' : 'Saved');\n          if (isNew) go('#/c/' + encodeURIComponent(id)); else showCampaign(id);\n        }).catch(function (e) {\n          btn.disabled = false; var er = $('#ferr', o); er.textContent = e.message; er.classList.remove('hidden');\n        });\n      };\n    });\n}\n\n// -------------------------------------------------------- campaign view --\nfunction showCampaign(id) {\n  var v = $('#view');\n  if (!S.current || S.current.id !== id) v.innerHTML = '<div class=\"empty\"><span class=\"spinner\"></span></div>';\n  return api('apiGetCampaign', id).then(function (c) { S.current = c; renderCampaign(c); }).catch(function (e) {\n    v.innerHTML = '<div class=\"back\" onclick=\"go(\\'#/\\')\">← All campaigns</div><div class=\"empty\">' + esc(e.message) + '</div>';\n  });\n}\nfunction refresh() { return S.current ? showCampaign(S.current.id) : null; }\n\nfunction renderCampaign(c) {\n  var s = c.summary;\n  var day = s.state === 'active' ? 'Day ' + s.daysElapsed + ' of ' + s.daysTotal : (s.state === 'upcoming' ? 'Starts in ' + plural(Math.round((Date.parse(c.start) - Date.parse(c.today)) / 864e5), 'day') : 'Ended');\n  var html = '<div class=\"back\" id=\"back\">← All campaigns</div>' +\n    '<div class=\"title-row\"><div><h1>' + esc(c.name) + '</h1><div class=\"meta\">' + stateBadge(s.state) + '<span>' + esc(c.platform) + '</span><span>' + fmtDate(c.start) + ' – ' + fmtDate(c.end) + ' · ' + day + '</span><span>' + c.target_per_day + ' posts/page/day</span><span>Owner ' + esc(c.owner) + '</span></div></div>' +\n    '<div class=\"actions\"><button class=\"btn primary\" id=\"addP\">＋ Add pages</button><button class=\"btn\" id=\"exp\">⇩ Export</button><button class=\"btn icon\" id=\"more\" title=\"More\">⋯</button></div></div>';\n\n  html += '<div class=\"kpis\">' +\n    '<div class=\"card kpi\"><div class=\"k\">Overall cadence</div><div class=\"v\" style=\"font-size:20px;margin-top:8px\">' + cadenceBadge(s).replace('class=\"badge', 'style=\"font-size:14px;padding:4px 12px\" class=\"badge') + '</div><div class=\"d\">' +\n    (s.cadenceMet ? 'Every page has met its expected posts' : (s.pagesTotal ? plural(s.behindPosts, 'post') + ' short across pages' : 'Add pages to start tracking')) + '</div></div>' +\n    kpi('Pages behind', s.pagesBehind, ' / ' + s.pagesTotal, (s.pagesMissed ? s.pagesMissed + ' missed earlier days' : 'none missed earlier days') + (s.pagesPaused ? ' · ' + s.pagesPaused + ' paused' : ''), s.pagesMissed ? 'bad' : '') +\n    kpi('Posts', s.totalPosts, ' / ' + s.expectedPosts, pct(s.totalPosts, s.expectedPosts) + '% of expected to date') +\n    kpi('Today', s.state === 'active' ? s.todayPosts : '—', s.state === 'active' ? ' / ' + s.todayTarget : '', s.state === 'active' ? (s.todayTarget - s.todayPosts > 0 ? (s.todayTarget - s.todayPosts) + ' still to post today' : 'Today’s target reached') : 'Campaign not running today') +\n    '</div>';\n\n  html += '<div class=\"section-h\"><h2>Pages</h2><span class=\"muted small\">' + plural(c.pages.length, 'page') + ' · behind first · links are unique per page</span></div>';\n  html += '<div class=\"card\" id=\"plist\">' + pagesTable(c) + '</div>';\n\n  html += '<div class=\"grid2\"><div class=\"card chart-card\"><div style=\"display:flex;align-items:flex-start;gap:8px\"><div style=\"flex:1\"><h3>Posts per day</h3><div class=\"sub\">All pages combined vs. daily target</div></div>' +\n    '<button class=\"btn sm ghost\" id=\"tblT\">Table</button></div><div class=\"chart\" id=\"chart\"></div><div id=\"ctable\" class=\"hidden\"></div></div>' +\n    '<div class=\"card chart-card\"><h3>Leaderboard</h3><div class=\"sub\">Posts to date (share of expected)</div><ul class=\"lb\" id=\"lb\"></ul></div></div>';\n\n  $('#view').innerHTML = html;\n  $('#back').onclick = function () { go('#/'); };\n  $('#addP').onclick = function () { addPagesForm(c); };\n  $('#exp').onclick = function (e) {\n    openMenu(e.currentTarget, [\n      { label: 'Campaign report (per page)', run: function () { exportCsv(c.id, 'summary'); } },\n      { label: 'All submitted posts', run: function () { exportCsv(c.id, 'posts'); } }\n    ]);\n  };\n  $('#more').onclick = function (e) {\n    openMenu(e.currentTarget, [\n      { label: 'Edit campaign', run: function () { campaignForm(c); } },\n      { label: 'Copy all handler links', run: function () { copyText(c.pages.map(function (p) { return '@' + p.username + ': ' + p.link; }).join('\\n')); } },\n      { label: 'Delete campaign', danger: true, run: function () {\n        confirmBox('Delete campaign?', 'This deletes <b>' + esc(c.name) + '</b>, its ' + plural(c.pages.length, 'page') + ' and every submitted post from the Sheet. This cannot be undone. Export a report first if you need one.', 'Delete', true).then(function (ok) {\n          if (!ok) return;\n          api('apiDeleteCampaign', c.id).then(function () { toast('Campaign deleted'); S.campaigns = []; go('#/'); }).catch(fail);\n        });\n      } }\n    ]);\n  };\n  $('#tblT').onclick = function () {\n    var t = $('#ctable'), ch = $('#chart');\n    var showTable = t.classList.contains('hidden');\n    t.classList.toggle('hidden', !showTable); ch.classList.toggle('hidden', showTable);\n    this.textContent = showTable ? 'Chart' : 'Table';\n  };\n  bindPageTable(c);\n  drawCharts(c);\n}\n\nfunction pagesTable(c) {\n  if (!c.pages.length) return '<div class=\"empty\">No pages yet. Click <b>Add pages</b> and paste Instagram usernames or profile links.</div>';\n  return '<table class=\"t stack\"><thead><tr><th>Page</th><th>Today</th><th>Total / expected</th><th>Status</th><th>Last post</th><th>Handler link</th><th></th></tr></thead><tbody>' +\n    c.pages.map(function (p) {\n      var st = p.stats;\n      var cls = st.paused ? 'row-paused' : (st.tone === 'bad' ? 'row-bad' : '');\n      return '<tr class=\"' + cls + '\" data-id=\"' + esc(p.id) + '\">' +\n        '<td><a href=\"' + esc(p.profile_url) + '\" target=\"_blank\" rel=\"noopener\" class=\"cname\">@' + esc(p.username) + '</a>' +\n        (p.target_override ? ' <span class=\"badge neutral\" title=\"Per-page target override\">' + p.target_override + '/day</span>' : '') +\n        (p.start && p.start > c.start ? ' <span class=\"badge neutral\" title=\"Counting posts from this date\">from ' + fmtShort(p.start) + '</span>' : '') + '</td>' +\n        '<td data-l=\"Today\" class=\"num\">' + (st.state === 'active' ? '<b>' + st.todayCount + '</b> / ' + st.todayTarget : '—') + '</td>' +\n        '<td data-l=\"Total\" class=\"num\">' + st.total + ' / ' + st.expected + '<div class=\"bar\"><i style=\"width:' + pct(st.total, st.expected) + '%\"></i></div></td>' +\n        '<td>' + pageBadge(st) + (st.missed && !st.paused && st.state === 'active' ? '<div class=\"small muted\">' + st.missed + ' from earlier days</div>' : '') + '</td>' +\n        '<td data-l=\"Last post\" class=\"small\" title=\"' + esc(st.lastPostAt) + '\">' + ago(st.lastPostAt) + '</td>' +\n        '<td><div class=\"linkcell\"><button class=\"btn sm\" data-a=\"copy\">⧉ Copy link</button><code class=\"hide-sm\">' + esc(p.link.replace(/^https?:\\/\\//, '')) + '</code></div></td>' +\n        '<td class=\"act r\"><button class=\"btn sm icon ghost\" data-a=\"menu\" title=\"Page actions\">⋯</button></td></tr>';\n    }).join('') + '</tbody></table>';\n}\n\nfunction bindPageTable(c) {\n  var tb = $('#plist tbody'); if (!tb) return;\n  tb.onclick = function (e) {\n    var b = e.target.closest('button[data-a]'); if (!b) return;\n    var p = c.pages.filter(function (x) { return x.id === b.closest('tr').dataset.id; })[0];\n    if (b.dataset.a === 'copy') return copyText(p.link);\n    var paused = p.status === 'paused';\n    openMenu(b, [\n      { label: 'View / add posts', run: function () { postsModal(p); } },\n      { label: 'Daily target / start date…', run: function () { targetForm(c, p); } },\n      { label: paused ? 'Resume page' : 'Pause page', run: function () {\n        api('apiUpdatePage', p.id, { status: paused ? 'active' : 'paused' }).then(function () { toast(paused ? 'Resumed' : 'Paused'); refresh(); }).catch(fail);\n      } },\n      { label: 'Open handler page', run: function () { window.open(p.link, '_blank'); } },\n      { label: 'Regenerate link', run: function () {\n        confirmBox('Regenerate link?', 'The old link for <b>@' + esc(p.username) + '</b> stops working immediately. Send the new link to the handler.', 'Regenerate').then(function (ok) {\n          if (!ok) return;\n          api('apiRegenerateLink', p.id).then(function (link) { refresh(); promptCopy(link); }).catch(fail);\n        });\n      } },\n      { label: 'Remove page', danger: true, run: function () {\n        modal('<h2>Remove @' + esc(p.username) + '?</h2><p class=\"muted\">The page and its handler link are removed from this campaign.</p>' +\n          '<label style=\"display:flex;gap:8px;align-items:center\"><input type=\"checkbox\" id=\"delp\"> Also delete its ' + plural(st(p), 'submitted post') + '</label>' +\n          '<div class=\"foot\"><button class=\"btn\" data-close>Cancel</button><button class=\"btn primary\" style=\"background:var(--bad);border-color:var(--bad)\" id=\"rm\">Remove</button></div>',\n          function (o) {\n            $('#rm', o).onclick = function () {\n              api('apiRemovePage', p.id, $('#delp', o).checked).then(function () { closeModal(); toast('Page removed'); refresh(); }).catch(fail);\n            };\n          });\n      } }\n    ]);\n  };\n  function st(p) { return p.stats.allPosts; }\n}\n\nfunction addPagesForm(c) {\n  modal('<h2>Add pages</h2><div id=\"ferr\" class=\"err hidden\"></div>' +\n    '<label class=\"field\"><span>Instagram usernames or profile links — one per line</span>' +\n    '<textarea class=\"input\" id=\"pl\" rows=\"7\" placeholder=\"@show.fanclub\\nhttps://www.instagram.com/series.memes/\\nbinge.daily 4\"></textarea></label>' +\n    '<div class=\"small muted\" style=\"margin:-6px 0 12px\">Add a number after a name to override its daily target (e.g. <code>binge.daily 4</code>).</div>' +\n    '<label class=\"field\"><span>Target override for all of these (optional)</span><select class=\"input\" id=\"po\"><option value=\"\">Use campaign target (' + c.target_per_day + '/day)</option>' +\n    [1, 2, 3, 4, 5, 6].map(function (n) { return '<option value=\"' + n + '\">' + n + ' per day</option>'; }).join('') + '</select></label>' +\n    '<label class=\"field\"><span>Start counting posts from</span><input class=\"input\" type=\"date\" id=\"pf\" min=\"' + esc(c.start) + '\" max=\"' + esc(c.end) + '\" value=\"' + esc(c.today > c.start ? (c.today < c.end ? c.today : c.end) : c.start) + '\"></label>' +\n    '<div class=\"small muted\" style=\"margin:-6px 0 4px\">Pages added mid-campaign are not counted as behind for days before this date.</div>' +\n    '<div class=\"foot\"><button class=\"btn\" data-close>Cancel</button><button class=\"btn primary\" id=\"go\">Add pages</button></div>',\n    function (o) {\n      $('#go', o).onclick = function () {\n        var btn = this; btn.disabled = true;\n        api('apiAddPages', c.id, $('#pl', o).value, $('#po', o).value, $('#pf', o).value).then(function (r) {\n          btn.disabled = false;\n          if (r.errors.length) {\n            var er = $('#ferr', o); er.textContent = (r.added.length ? 'Added ' + r.added.join(', ') + '.\\n' : '') + r.errors.join('\\n'); er.classList.remove('hidden');\n            $('#pl', o).value = '';\n            refresh();\n          } else { closeModal(); toast('Added ' + plural(r.added.length, 'page')); refresh(); }\n        }).catch(function (e) { btn.disabled = false; var er = $('#ferr', o); er.textContent = e.message; er.classList.remove('hidden'); });\n      };\n    });\n}\n\nfunction targetForm(c, p) {\n  modal('<h2>Settings for @' + esc(p.username) + '</h2><div id=\"ferr\" class=\"err hidden\"></div>' +\n    '<label class=\"field\"><span>Posts per day</span><select class=\"input\" id=\"tv\"><option value=\"\">Campaign default (' + c.target_per_day + ')</option>' +\n    [1, 2, 3, 4, 5, 6].map(function (n) { return '<option value=\"' + n + '\"' + (String(n) === String(p.target_override) ? ' selected' : '') + '>' + n + '</option>'; }).join('') + '</select></label>' +\n    '<div class=\"small muted\" style=\"margin:-6px 0 12px\">The target applies to every counted day, including past days.</div>' +\n    '<label class=\"field\"><span>Count posts from</span><input class=\"input\" type=\"date\" id=\"tf\" min=\"' + esc(c.start) + '\" max=\"' + esc(c.end) + '\" value=\"' + esc(p.start || c.start) + '\"></label>' +\n    '<div class=\"foot\"><button class=\"btn\" data-close>Cancel</button><button class=\"btn primary\" id=\"sv\">Save</button></div>',\n    function (o) {\n      $('#sv', o).onclick = function () {\n        var f = $('#tf', o).value;\n        api('apiUpdatePage', p.id, { target_override: $('#tv', o).value, start: f && f > c.start ? f : '' }).then(function () { closeModal(); toast('Target updated'); refresh(); }).catch(fail);\n      };\n    });\n}\n\nfunction postsModal(p) {\n  var o = modal('<h2>Posts by @' + esc(p.username) + '</h2><div id=\"ferr\" class=\"err hidden\"></div>' +\n    '<div style=\"display:flex;gap:8px;margin-bottom:12px\"><input class=\"input\" id=\"mu\" placeholder=\"Add a post link manually\"><input class=\"input\" type=\"date\" id=\"md\" style=\"width:150px\" value=\"' + esc(S.current.today) + '\"><button class=\"btn\" id=\"madd\">Add</button></div>' +\n    '<div class=\"postlist\" id=\"plx\"><div class=\"empty\"><span class=\"spinner\"></span></div></div><div class=\"foot\"><button class=\"btn\" data-close>Close</button></div>');\n  function load() {\n    api('apiPagePosts', p.id).then(function (r) {\n      var box = $('#plx', o); if (!box) return;\n      box.innerHTML = r.posts.length ? '<table class=\"t\"><tbody>' + r.posts.map(function (x) {\n        return '<tr data-id=\"' + esc(x.id) + '\"><td><a href=\"' + esc(x.post_url) + '\" target=\"_blank\" rel=\"noopener\">' + esc(x.post_url.replace('https://www.instagram.com', '')) + '</a><div class=\"small muted\">' + esc(x.submitted_at) + ' IST</div></td>' +\n          '<td class=\"r\"><button class=\"btn sm ghost danger\" data-del>Delete</button></td></tr>';\n      }).join('') + '</tbody></table>' : '<div class=\"empty\">No posts yet.</div>';\n    }).catch(fail);\n  }\n  $('#plx', o).onclick = function (e) {\n    var b = e.target.closest('[data-del]'); if (!b) return;\n    b.disabled = true;\n    api('apiDeletePost', b.closest('tr').dataset.id).then(function () { load(); refresh(); }).catch(fail);\n  };\n  $('#madd', o).onclick = function () {\n    api('apiAddPostManual', p.id, $('#mu', o).value, $('#md', o).value).then(function (r) {\n      var er = $('#ferr', o);\n      if (!r.ok) { er.textContent = r.error; er.classList.remove('hidden'); return; }\n      er.classList.add('hidden'); $('#mu', o).value = ''; load(); refresh();\n    }).catch(fail);\n  };\n  load();\n}\n\nfunction exportCsv(id, kind) {\n  toast('Preparing CSV…');\n  api('apiExportCsv', id, kind).then(function (r) { download(r.filename, r.csv); }).catch(fail);\n}\n\n// --------------------------------------------------------------- charts --\nfunction drawCharts(c) {\n  drawDaily(c.series);\n  var lb = $('#lb');\n  if (lb) {\n    var max = c.leaderboard.reduce(function (m, x) { return Math.max(m, x.total); }, 0) || 1;\n    lb.innerHTML = c.leaderboard.length ? c.leaderboard.slice(0, 12).map(function (x, i) {\n      return '<li><span class=\"rank\">' + (i + 1) + '</span><div style=\"min-width:0\"><div class=\"nm\">@' + esc(x.username) + '</div><div class=\"bar\"><i style=\"width:' + (x.total / max * 100) + '%\"></i></div></div>' +\n        '<span class=\"num\">' + x.total + ' <span class=\"muted small\">(' + Math.round(x.rate * 100) + '%)</span></span></li>';\n    }).join('') : '<li class=\"muted\">No active pages yet.</li>';\n  }\n}\n\nfunction drawDaily(series) {\n  var box = $('#chart'); if (!box) return;\n  var tbl = $('#ctable');\n  if (!series.length) { box.innerHTML = '<div class=\"empty small\">Chart starts on the first campaign day.</div>'; if (tbl) tbl.innerHTML = ''; return; }\n  if (tbl) tbl.innerHTML = '<div style=\"max-height:240px;overflow:auto\"><table class=\"t\"><thead><tr><th>Date</th><th class=\"r\">Posts</th><th class=\"r\">Target</th></tr></thead><tbody>' +\n    series.slice().reverse().map(function (d) { return '<tr><td>' + fmtShort(d.date) + '</td><td class=\"r num\">' + d.posts + '</td><td class=\"r num\">' + d.expected + '</td></tr>'; }).join('') + '</tbody></table></div>';\n\n  var W = Math.max(280, box.clientWidth || 600), H = 220, m = { t: 16, r: 8, b: 24, l: 32 };\n  var iw = W - m.l - m.r, ih = H - m.t - m.b;\n  var maxV = Math.max(1, series.reduce(function (a, d) { return Math.max(a, d.posts, d.expected); }, 0));\n  var step = maxV <= 5 ? 1 : Math.ceil(maxV / 4 / 5) * 5 || 1;\n  var top = Math.ceil(maxV / step) * step;\n  var y = function (v) { return m.t + ih - v / top * ih; };\n  var bw = iw / series.length, gap = Math.min(2, bw * .2), barW = Math.max(1, bw - gap);\n  var svg = '<svg viewBox=\"0 0 ' + W + ' ' + H + '\" height=\"' + H + '\" role=\"img\" aria-label=\"Posts per day\">';\n  for (var g = 0; g <= top; g += step) {\n    svg += '<line x1=\"' + m.l + '\" x2=\"' + (W - m.r) + '\" y1=\"' + y(g) + '\" y2=\"' + y(g) + '\" stroke=\"var(--grid)\"/>' +\n      '<text class=\"axis\" x=\"' + (m.l - 6) + '\" y=\"' + (y(g) + 4) + '\" text-anchor=\"end\">' + g + '</text>';\n  }\n  var every = Math.ceil(series.length / Math.max(2, Math.floor(iw / 56)));\n  series.forEach(function (d, i) {\n    var x = m.l + i * bw + gap / 2, h = d.posts ? Math.max(2, ih - (y(d.posts) - m.t)) : 0, yy = m.t + ih - h;\n    var r = Math.min(4, barW / 2, h);\n    if (h > 0) svg += '<path d=\"M' + x + ',' + (m.t + ih) + 'V' + (yy + r) + 'Q' + x + ',' + yy + ' ' + (x + r) + ',' + yy + 'H' + (x + barW - r) + 'Q' + (x + barW) + ',' + yy + ' ' + (x + barW) + ',' + (yy + r) + 'V' + (m.t + ih) + 'Z\" fill=\"var(--series-1)\"/>';\n    svg += '<rect data-i=\"' + i + '\" x=\"' + (m.l + i * bw) + '\" y=\"' + m.t + '\" width=\"' + bw + '\" height=\"' + ih + '\" fill=\"transparent\"/>';\n    if (i % every === 0) svg += '<text class=\"axis\" x=\"' + (m.l + i * bw + bw / 2) + '\" y=\"' + (H - 6) + '\" text-anchor=\"middle\">' + fmtShort(d.date) + '</text>';\n  });\n  // Target reference line (step line so per-day changes show).\n  var exp = series[series.length - 1].expected;\n  svg += '<line x1=\"' + m.l + '\" x2=\"' + (W - m.r) + '\" y1=\"' + y(exp) + '\" y2=\"' + y(exp) + '\" stroke=\"var(--ref)\" stroke-width=\"1.5\" stroke-dasharray=\"4 4\" opacity=\".7\"/>' +\n    '<text class=\"axis\" x=\"' + (W - m.r) + '\" y=\"' + (y(exp) - 6) + '\" text-anchor=\"end\" style=\"fill:var(--text)\">Target ' + exp + '/day</text>';\n  svg += '<line id=\"hl\" x1=\"0\" x2=\"0\" y1=\"' + m.t + '\" y2=\"' + (m.t + ih) + '\" stroke=\"var(--text-3)\" opacity=\"0\"/></svg><div class=\"tip hidden\" id=\"tip\"></div>';\n  box.innerHTML = svg;\n  var tip = $('#tip', box), hl = $('#hl', box), svgEl = box.querySelector('svg');\n  svgEl.addEventListener('mousemove', function (e) {\n    var t = e.target.closest('rect[data-i]');\n    if (!t) { tip.classList.add('hidden'); hl.setAttribute('opacity', 0); return; }\n    var d = series[+t.dataset.i];\n    var scale = svgEl.getBoundingClientRect().width / W;\n    var cx = (+t.getAttribute('x') + bw / 2);\n    hl.setAttribute('x1', cx); hl.setAttribute('x2', cx); hl.setAttribute('opacity', .5);\n    tip.innerHTML = '<b>' + fmtShort(d.date) + '</b> · ' + d.posts + ' / ' + d.expected + ' posts';\n    tip.style.left = (cx * scale) + 'px';\n    tip.style.top = (Math.min(y(Math.max(d.posts, d.expected)), m.t + ih - 10) * scale) + 'px';\n    tip.classList.remove('hidden');\n  });\n  svgEl.addEventListener('mouseleave', function () { tip.classList.add('hidden'); hl.setAttribute('opacity', 0); });\n}\nvar rz; window.addEventListener('resize', function () { clearTimeout(rz); rz = setTimeout(function () { if (S.current) drawDaily(S.current.series); }, 150); });\n\n// --------------------------------------------------------------- admin --\nfunction settingsModal() {\n  modal('<h2>Admin settings</h2>' +\n    '<p class=\"muted\" style=\"margin-top:0\">Settings live in the <b>config</b> tab of the Google Sheet: admins, allowed domain, handler URL, platforms, username check, summary hour, CC and WhatsApp webhook.</p>' +\n    (S.boot.sheetUrl ? '<p><a href=\"' + esc(S.boot.sheetUrl) + '\" target=\"_blank\" rel=\"noopener\">Open the Google Sheet ↗</a></p>' : '') +\n    '<h3 style=\"font-size:14px;margin:18px 0 6px\">Daily summary</h3><p class=\"muted small\" style=\"margin-top:0\">Emails each campaign owner the pages that are behind (and posts to the WhatsApp webhook if set).</p>' +\n    '<div style=\"display:flex;gap:8px;flex-wrap:wrap\"><button class=\"btn\" id=\"trg\">Install / reset daily trigger</button><button class=\"btn\" id=\"snd\">Send summary now</button></div>' +\n    '<div class=\"foot\"><button class=\"btn\" data-close>Close</button></div>',\n    function (o) {\n      $('#trg', o).onclick = function () { api('apiInstallTrigger').then(function (h) { toast('Daily summary scheduled at ' + h + ':00 IST'); }).catch(fail); };\n      $('#snd', o).onclick = function () { api('apiSendSummaryNow').then(function (n) { toast('Sent to ' + plural(n, 'owner')); }).catch(fail); };\n    });\n}\n\n// ---------------------------------------------------------------- boot --\napi('apiBootstrap').then(function (b) {\n  S.boot = b;\n  $('#who').textContent = b.user + (b.isAdmin ? ' · admin' : '');\n  if (b.isAdmin) { $('#settingsBtn').classList.remove('hidden'); $('#settingsBtn').onclick = settingsModal; }\n  try { google.script.url.getLocation(function (l) { if (l.hash && /^c\\//.test(l.hash)) S.route = '#/' + l.hash; route(); }); }\n  catch (e) { route(); }\n}).catch(function (e) { $('#view').innerHTML = '<div class=\"empty\">' + esc(e.message) + '</div>'; });\n</script>\n",
  Styles: "<style>\n:root {\n  color-scheme: light;\n  --bg: #f6f7f9; --surface: #ffffff; --surface-2: #f1f3f5; --border: #e3e6ea;\n  --text: #191919; --text-2: #5f6368; --text-3: #8a8f96;\n  --accent: #2370cd; --accent-ink: #ffffff; --accent-soft: #e6f0fc;\n  --good: #0a7d1e; --good-bg: #e3f6e6; --warn: #8a5a00; --warn-bg: #fff3d6;\n  --bad: #b42324; --bad-bg: #fde8e8; --bad-row: #fff6f6; --muted-bg: #eceef1;\n  --series-1: #257de0; --ref: #191919; --grid: #e9ebee;\n  --shadow: 0 1px 2px rgba(0,0,0,.04), 0 2px 8px rgba(0,0,0,.04);\n  --radius: 12px;\n  --font: -apple-system, BlinkMacSystemFont, \"Segoe UI\", Roboto, \"Helvetica Neue\", Arial, sans-serif;\n}\n@media (prefers-color-scheme: dark) {\n  :root:where(:not([data-theme=\"light\"])) {\n    color-scheme: dark;\n    --bg: #111213; --surface: #191919; --surface-2: #222324; --border: #2e3033;\n    --text: #efefef; --text-2: #a8abb0; --text-3: #7c8086;\n    --accent: #338ced; --accent-ink: #ffffff; --accent-soft: #1b2a3d;\n    --good: #4cd264; --good-bg: #14301a; --warn: #f2c14e; --warn-bg: #3a2e10;\n    --bad: #ff7a7a; --bad-bg: #3d1a1b; --bad-row: #231617; --muted-bg: #2a2c2f;\n    --series-1: #338ced; --ref: #efefef; --grid: #2a2c2f;\n    --shadow: none;\n  }\n}\n:root[data-theme=\"dark\"] {\n  color-scheme: dark;\n  --bg: #111213; --surface: #191919; --surface-2: #222324; --border: #2e3033;\n  --text: #efefef; --text-2: #a8abb0; --text-3: #7c8086;\n  --accent: #338ced; --accent-ink: #ffffff; --accent-soft: #1b2a3d;\n  --good: #4cd264; --good-bg: #14301a; --warn: #f2c14e; --warn-bg: #3a2e10;\n  --bad: #ff7a7a; --bad-bg: #3d1a1b; --bad-row: #231617; --muted-bg: #2a2c2f;\n  --series-1: #338ced; --ref: #efefef; --grid: #2a2c2f;\n  --shadow: none;\n}\n* { box-sizing: border-box; }\nhtml, body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.45 var(--font); -webkit-text-size-adjust: 100%; }\na { color: var(--accent); text-decoration: none; }\na:hover { text-decoration: underline; }\nbutton, input, select, textarea { font: inherit; color: inherit; }\n.muted { color: var(--text-2); }\n.small { font-size: 12px; }\n.num { font-variant-numeric: tabular-nums; }\n.hidden { display: none !important; }\n\n.btn { display: inline-flex; align-items: center; gap: 6px; height: 36px; padding: 0 14px; border-radius: 8px;\n  border: 1px solid var(--border); background: var(--surface); cursor: pointer; white-space: nowrap; font-weight: 500; }\n.btn:hover { background: var(--surface-2); }\n.btn:disabled { opacity: .55; cursor: default; }\n.btn.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); }\n.btn.primary:hover { filter: brightness(1.07); }\n.btn.danger { color: var(--bad); }\n.btn.sm { height: 30px; padding: 0 10px; font-size: 13px; }\n.btn.icon { width: 36px; padding: 0; justify-content: center; }\n.btn.ghost { border-color: transparent; background: transparent; }\n\n.input, select.input, textarea.input { width: 100%; height: 38px; padding: 0 12px; border: 1px solid var(--border);\n  border-radius: 8px; background: var(--surface); outline: none; }\ntextarea.input { height: auto; padding: 10px 12px; resize: vertical; }\n.input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }\nlabel.field { display: block; margin-bottom: 12px; }\nlabel.field > span { display: block; font-size: 12px; font-weight: 600; color: var(--text-2); margin-bottom: 4px; }\n\n.badge { display: inline-flex; align-items: center; gap: 4px; padding: 2px 9px; border-radius: 999px; font-size: 12px;\n  font-weight: 600; white-space: nowrap; line-height: 20px; }\n.badge.good { background: var(--good-bg); color: var(--good); }\n.badge.warn { background: var(--warn-bg); color: var(--warn); }\n.badge.bad { background: var(--bad-bg); color: var(--bad); }\n.badge.paused, .badge.neutral { background: var(--muted-bg); color: var(--text-2); }\n.badge.info { background: var(--accent-soft); color: var(--accent); }\n\n.card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); box-shadow: var(--shadow); }\n.toast { position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%); background: var(--text); color: var(--bg);\n  padding: 10px 16px; border-radius: 10px; font-weight: 500; z-index: 100; max-width: 90vw; box-shadow: 0 6px 24px rgba(0,0,0,.2); }\n.toast.err { background: var(--bad); color: #fff; }\n.spinner { width: 18px; height: 18px; border: 2px solid var(--border); border-top-color: var(--accent); border-radius: 50%;\n  animation: spin .8s linear infinite; display: inline-block; vertical-align: middle; }\n@keyframes spin { to { transform: rotate(360deg); } }\n</style>\n",
  Handler: "<!DOCTYPE html>\n<html>\n<head>\n<base target=\"_top\">\n<?!= include('Styles') ?>\n<style>\n  body { min-height: 100vh; }\n  .wrap { max-width: 480px; margin: 0 auto; padding: 16px 16px 40px; }\n  .head { display: flex; align-items: center; gap: 12px; margin: 4px 0 16px; }\n  .avatar { width: 44px; height: 44px; border-radius: 50%; flex: none; display: grid; place-items: center; font-weight: 700;\n    font-size: 18px; color: #fff; background: linear-gradient(135deg, #f58529, #dd2a7b 50%, #8134af); }\n  .head h1 { font-size: 18px; margin: 0; line-height: 1.2; word-break: break-all; }\n  .head .muted { font-size: 13px; }\n  .hero { padding: 18px; display: flex; align-items: center; gap: 16px; }\n  .ring { width: 92px; height: 92px; flex: none; position: relative; }\n  .ring svg { transform: rotate(-90deg); }\n  .ring .lbl { position: absolute; inset: 0; display: grid; place-items: center; text-align: center; line-height: 1.05; }\n  .ring .big { font-size: 26px; font-weight: 700; }\n  .ring .of { font-size: 12px; color: var(--text-2); }\n  .hero h2 { margin: 0 0 6px; font-size: 20px; }\n  .hero .sub { font-size: 13px; color: var(--text-2); margin-top: 8px; }\n  .status { font-size: 14px; padding: 4px 12px; }\n  .form { margin-top: 14px; padding: 16px; }\n  .form .input { height: 48px; font-size: 16px; }\n  .row { display: flex; gap: 8px; }\n  .submit { width: 100%; height: 48px; font-size: 16px; margin-top: 10px; justify-content: center; }\n  .msg { margin-top: 10px; padding: 10px 12px; border-radius: 8px; font-size: 14px; }\n  .msg.ok { background: var(--good-bg); color: var(--good); }\n  .msg.err { background: var(--bad-bg); color: var(--bad); }\n  .recent { margin-top: 14px; }\n  .recent h3 { font-size: 13px; text-transform: uppercase; letter-spacing: .04em; color: var(--text-2); margin: 0; padding: 14px 16px 6px; }\n  .recent ul { list-style: none; margin: 0; padding: 0 0 6px; }\n  .recent li { display: flex; justify-content: space-between; gap: 12px; padding: 10px 16px; border-top: 1px solid var(--border); font-size: 14px; }\n  .recent li a { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }\n  .recent li .t { color: var(--text-2); white-space: nowrap; font-size: 13px; }\n  .center { text-align: center; padding: 60px 20px; }\n  .foot { text-align: center; color: var(--text-3); font-size: 12px; margin-top: 20px; }\n</style>\n</head>\n<body>\n<div class=\"wrap\">\n  <div id=\"loading\" class=\"center\"><span class=\"spinner\"></span></div>\n  <div id=\"error\" class=\"center hidden\"><div style=\"font-size:40px\">🔗</div><h2 style=\"margin:8px 0\">Link not valid</h2><p class=\"muted\" id=\"errorText\"></p></div>\n  <div id=\"app\" class=\"hidden\">\n    <div class=\"head\">\n      <div class=\"avatar\" id=\"avatar\"></div>\n      <div style=\"min-width:0\">\n        <h1 id=\"username\"></h1>\n        <div class=\"muted\" id=\"campaign\"></div>\n      </div>\n    </div>\n\n    <div class=\"card hero\">\n      <div class=\"ring\" aria-hidden=\"true\">\n        <svg width=\"92\" height=\"92\" viewBox=\"0 0 92 92\">\n          <circle cx=\"46\" cy=\"46\" r=\"40\" fill=\"none\" stroke=\"var(--muted-bg)\" stroke-width=\"9\"/>\n          <circle id=\"arc\" cx=\"46\" cy=\"46\" r=\"40\" fill=\"none\" stroke=\"var(--good)\" stroke-width=\"9\" stroke-linecap=\"round\"\n            stroke-dasharray=\"251.3\" stroke-dashoffset=\"251.3\" style=\"transition:stroke-dashoffset .5s\"/>\n        </svg>\n        <div class=\"lbl\"><div><div class=\"big num\" id=\"todayBig\"></div><div class=\"of\" id=\"todayOf\"></div></div></div>\n      </div>\n      <div style=\"min-width:0\">\n        <h2 id=\"todayTitle\"></h2>\n        <span class=\"badge status\" id=\"status\"></span>\n        <div class=\"sub\" id=\"totals\"></div>\n      </div>\n    </div>\n\n    <form class=\"card form\" id=\"form\" autocomplete=\"off\">\n      <label for=\"url\" style=\"font-weight:600;display:block;margin-bottom:8px\">Instagram post link</label>\n      <div class=\"row\">\n        <input class=\"input\" id=\"url\" type=\"url\" inputmode=\"url\" placeholder=\"https://www.instagram.com/reel/…\" required>\n        <button type=\"button\" class=\"btn icon hidden\" id=\"paste\" title=\"Paste\" style=\"height:48px;width:48px\">📋</button>\n      </div>\n      <button class=\"btn primary submit\" id=\"submit\" type=\"submit\">Submit post</button>\n      <div id=\"msg\" class=\"msg hidden\" role=\"status\"></div>\n    </form>\n\n    <div class=\"card recent\">\n      <h3>Last 10 submissions</h3>\n      <ul id=\"recent\"></ul>\n    </div>\n    <div class=\"foot\">Times are India time (IST). Post on Instagram first, then paste the link here.</div>\n  </div>\n</div>\n\n<script>\nvar TOKEN = '<?= token ?>';\nvar busy = false;\n\nfunction $(id) { return document.getElementById(id); }\nfunction esc(s) { return String(s == null ? '' : s).replace(/[&<>\"']/g, function (c) { return {'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c]; }); }\nfunction fmtTime(ts, today) {\n  if (!ts) return '';\n  var d = ts.slice(0, 10), t = ts.slice(11, 16);\n  if (d === today) return 'Today ' + t;\n  var y = new Date(Date.parse(today + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);\n  if (d === y) return 'Yesterday ' + t;\n  var dt = new Date(d + 'T00:00:00Z');\n  return dt.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' }) + ' ' + t;\n}\n\nfunction render(s) {\n  $('loading').classList.add('hidden');\n  if (!s.ok) {\n    $('error').classList.remove('hidden'); $('app').classList.add('hidden');\n    $('errorText').textContent = s.error; return;\n  }\n  $('app').classList.remove('hidden');\n  var st = s.stats;\n  $('avatar').textContent = (s.username[0] || '?').toUpperCase();\n  $('username').textContent = '@' + s.username;\n  $('campaign').textContent = s.campaign + ' · ' + s.platform;\n\n  var target = st.todayTarget, done = st.todayCount;\n  var arc = $('arc');\n  if (st.state === 'active') {\n    $('todayBig').textContent = done + '/' + target;\n    $('todayOf').textContent = 'today';\n    $('todayTitle').textContent = done >= target ? 'Today done 🎉' : 'Today ' + done + '/' + target + ' posted';\n    var frac = target ? Math.min(1, done / target) : 0;\n    arc.style.strokeDashoffset = String(251.3 * (1 - frac));\n  } else {\n    $('todayBig').textContent = st.total;\n    $('todayOf').textContent = 'posts';\n    $('todayTitle').textContent = st.state === 'upcoming' ? 'Starts ' + s.start : 'Campaign ended';\n    arc.style.strokeDashoffset = String(st.state === 'upcoming' ? 251.3 : 251.3 * (1 - Math.min(1, st.expected ? st.total / st.expected : 1)));\n  }\n  arc.style.stroke = st.tone === 'bad' ? 'var(--bad)' : (st.tone === 'warn' ? 'var(--warn)' : 'var(--good)');\n\n  var badge = $('status');\n  if (st.paused) { badge.className = 'badge status paused'; badge.textContent = '⏸ Paused'; }\n  else if (st.state === 'upcoming') { badge.className = 'badge status neutral'; badge.textContent = 'Not started'; }\n  else if (st.behind === 0) { badge.className = 'badge status good'; badge.textContent = '✓ On track'; }\n  else if (st.missed === 0) { badge.className = 'badge status warn'; badge.textContent = st.behind + ' more today'; }\n  else { badge.className = 'badge status bad'; badge.textContent = '✕ ' + st.behind + ' post' + (st.behind === 1 ? '' : 's') + ' behind'; }\n\n  var t = 'Total ' + st.total + ' / ' + st.expected + ' expected';\n  if (st.missed > 0 && st.state === 'active') t += ' · ' + st.missed + ' missed on earlier days';\n  t += ' · Target ' + st.target + '/day';\n  $('totals').textContent = t;\n\n  var closed = st.state !== 'active' || st.paused;\n  $('url').disabled = closed; $('submit').disabled = closed;\n\n  $('recent').innerHTML = s.recent.length ? s.recent.map(function (r) {\n    var short = r.url.replace(/^https:\\/\\/www\\.instagram\\.com/, '');\n    return '<li><a href=\"' + esc(r.url) + '\" target=\"_blank\" rel=\"noopener\">' + esc(short) + '</a><span class=\"t\">' + esc(fmtTime(r.at, s.today)) + '</span></li>';\n  }).join('') : '<li class=\"muted\">No posts yet.</li>';\n}\n\nfunction showMsg(ok, text) {\n  var m = $('msg');\n  m.className = 'msg ' + (ok ? 'ok' : 'err');\n  m.textContent = text;\n}\n\nfunction load() {\n  if (!TOKEN) return render({ ok: false, error: 'This link is incomplete. Ask your campaign manager for your page link.' });\n  google.script.run.withSuccessHandler(render).withFailureHandler(function (e) {\n    render({ ok: false, error: 'Could not load: ' + (e && e.message || e) });\n  }).apiHandlerGet(TOKEN);\n}\n\n$('form').addEventListener('submit', function (ev) {\n  ev.preventDefault();\n  if (busy) return;\n  var url = $('url').value.trim();\n  if (!/instagram\\.com\\//i.test(url)) { showMsg(false, 'That is not an instagram.com link.'); return; }\n  busy = true; $('submit').disabled = true; $('submit').innerHTML = '<span class=\"spinner\"></span> Saving…';\n  google.script.run.withSuccessHandler(function (s) {\n    busy = false; $('submit').textContent = 'Submit post';\n    render(s);\n    if (s.submit) {\n      showMsg(s.submit.ok, s.submit.ok ? '✓ ' + s.submit.message : s.submit.error);\n      if (s.submit.ok) $('url').value = '';\n    }\n  }).withFailureHandler(function (e) {\n    busy = false; $('submit').disabled = false; $('submit').textContent = 'Submit post';\n    showMsg(false, 'Could not save, please try again. ' + (e && e.message || ''));\n  }).apiHandlerSubmit(TOKEN, url);\n});\n\nif (navigator.clipboard && navigator.clipboard.readText) {\n  $('paste').classList.remove('hidden');\n  $('paste').addEventListener('click', function () {\n    navigator.clipboard.readText().then(function (t) { $('url').value = t.trim(); $('url').focus(); })\n      .catch(function () { $('paste').classList.add('hidden'); $('url').focus(); });\n  });\n}\nload();\n</script>\n</body>\n</html>\n",
  Denied: "<!DOCTYPE html>\n<html>\n<head>\n<base target=\"_top\">\n<?!= include('Styles') ?>\n</head>\n<body>\n  <div style=\"max-width:420px;margin:80px auto;padding:24px;text-align:center\" class=\"card\">\n    <div style=\"font-size:40px\">🔒</div>\n    <h2 style=\"margin:8px 0\">Managers only</h2>\n    <? if (reason === 'domain') { ?>\n      <p class=\"muted\">Sign in with your organisation Google account to open the cadence dashboard.</p>\n    <? } else { ?>\n      <p class=\"muted\">This dashboard needs an organisation Google sign-in. Open the manager link (not a page handler link) while signed in to your work account.</p>\n    <? } ?>\n    <p class=\"muted small\">Page handlers: use the personal link your campaign manager shared with you.</p>\n  </div>\n</body>\n</html>\n"
};

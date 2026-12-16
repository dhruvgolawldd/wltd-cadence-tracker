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

/**
 * Code.gs — the app's API: auth checks, campaigns, pages, posts, CSV export,
 * handler submissions. Written in Apps Script style (sync, global functions);
 * lib/runtime.js runs it per request on Vercel against a database snapshot.
 * Manager APIs require a signed-in email; handler APIs require a page token.
 */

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

/** Co-admins of a campaign: emails the owner added, stored comma-separated. */
function campaignManagers_(c) {
  return String(c.managers || '').split(/[\s,;]+/).map(function (e) { return e.trim().toLowerCase(); }).filter(String);
}

/** Owner (or a global admin): can change who manages the campaign, and delete it. */
function auth_isOwner_(u, c) {
  return u.isAdmin || String(c.owner).toLowerCase() === u.email;
}

function auth_canSee_(u, c) {
  return auth_isOwner_(u, c) || campaignManagers_(c).indexOf(u.email) >= 0;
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

/**
 * Posts that count toward cadence. review: '' = not reviewed yet, 'ok' = approved,
 * 'rejected' = a manager marked it as not this page's post (never counts).
 */
function isShare_(url) { return /instagram\.com\/share\//i.test(String(url || '')); }

function countable_(posts) {
  var onlyApproved = String(cfg_get_().count_only_approved).toLowerCase() === 'on';
  return posts.filter(function (p) { return p.review === 'ok' || (!onlyApproved && p.review !== 'rejected'); });
}

/** Countable posts grouped by page id. */
function postsByPage_() {
  var map = {};
  countable_(db_all_('posts')).forEach(function (p) { (map[p.page_id] = map[p.page_id] || []).push(p); });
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
    start: c.start, end: c.end, owner: c.owner, created_at: c.created_at,
    managers: campaignManagers_(c)
  };
}

/** Compute page stats + campaign summary. */
/** Posts awaiting review, by page id. */
function pendingByPage_() {
  var map = {};
  db_all_('posts').forEach(function (p) { if (!p.review) map[p.page_id] = (map[p.page_id] || 0) + 1; });
  return map;
}

function buildCampaign_(c, pages, pbp, today) {
  var pend = pendingByPage_();
  var list = pages.filter(function (p) { return p.campaign_id === c.id; }).map(function (p) {
    var st = cad_computePage(p, c, pbp[p.id] || [], today);
    st.toReview = pend[p.id] || 0;
    return { page: p, posts: pbp[p.id] || [], stats: st };
  });
  var summary = cad_summarizeCampaign(c, list, today);
  summary.toReview = list.reduce(function (n, ps) { return n + ps.stats.toReview; }, 0);
  return { list: list, summary: summary };
}

/** Internal monthly cost of a page in ₹ ('' = not set). Whole rupees. */
function cleanCost_(v) {
  var t = String(v == null ? '' : v).replace(/[₹,\s]/g, '').replace(/^rs\.?/i, '');
  if (!t) return '';
  if (!/^\d+(\.\d+)?$/.test(t) || +t > 100000000) throw new Error('Monthly cost must be an amount in rupees, like 15000.');
  return String(Math.round(+t));
}

/**
 * Cost figures, using a 30-day month (monthly cost ÷ 30 per day):
 * per page: cost so far = days counted to date × daily rate; planned = days from the page's start to the campaign end.
 */
function costOf_(c, page, stats) {
  var m = Number(page.monthly_cost);
  if (!page.monthly_cost || !(m >= 0)) return null;
  var start = cad_pageStart(page, c);
  var planned = c.end >= start ? Math.round((Date.parse(c.end) - Date.parse(start)) / 864e5) + 1 : 0;
  var toDate = Math.round(m / 30 * (stats.days || 0));
  return { monthly: m, toDate: toDate, planned: Math.round(m / 30 * planned), perPost: stats.total ? Math.round(toDate / stats.total) : null };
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
  var mgrs = [];
  (Array.isArray(d.managers) ? d.managers.join(',') : String(d.managers || '')).split(/[\s,;]+/).forEach(function (e) {
    e = e.trim().toLowerCase();
    if (!e) return;
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) throw new Error('"' + e + '" is not an email address.');
    if (e !== owner && mgrs.indexOf(e) < 0) mgrs.push(e);
  });
  if (mgrs.length > 20) throw new Error('A campaign can have at most 20 admins.');
  return {
    name: name, platform: String(d.platform || 'Other').trim(), target_per_day: target,
    start: d.start, end: d.end, owner: owner, managers: mgrs.join(',')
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
    name: u.name || ''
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
    out.isOwner = auth_isOwner_(u, c);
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
      handler_name: p.handler_name || '', handler_phone: p.handler_phone || '',
      monthly_cost: p.monthly_cost || '', cost: costOf_(c, p, ps.stats),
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
  out.isOwner = auth_isOwner_(u, c);
  out.summary = b.summary;
  out.pages = rows;
  out.series = cad_dailySeries(c, b.list, today);
  out.leaderboard = leaderboard;
  out.today = today;
  out.cost = campaignCost_(rows);
  return out;
}

/** Campaign totals of the page costs (null when no page has a cost set). */
function campaignCost_(rows) {
  var withCost = rows.filter(function (r) { return r.cost; });
  if (!withCost.length) return null;
  var sum = function (k) { return withCost.reduce(function (n, r) { return n + r.cost[k]; }, 0); };
  var posts = withCost.reduce(function (n, r) { return n + r.stats.total; }, 0);
  var toDate = sum('toDate');
  return { monthly: sum('monthly'), toDate: toDate, planned: sum('planned'), perPost: posts ? Math.round(toDate / posts) : null,
    pagesWithCost: withCost.length, pages: rows.length };
}

function apiSaveCampaign(data) {
  var u = auth_manager_();
  var d = validateCampaign_(data || {});
  return withLock_(function () {
    if (data.id) {
      var cur = auth_campaign_(u, data.id);
      if (!auth_isOwner_(u, cur)) { d.owner = cur.owner; d.managers = cur.managers || ''; }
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
  if (!auth_isOwner_(u, auth_campaign_(u, id))) throw new Error('Only the campaign owner or an admin can delete it.');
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
/** Handler contact details: name (free text) and phone (+, digits, spaces, dashes). */
function cleanHandlerName_(s) { return String(s || '').replace(/\s+/g, ' ').trim().slice(0, 60); }
function cleanPhone_(s) {
  var t = String(s || '').replace(/[\s().-]/g, '');
  if (!t) return '';
  if (!/^\+?\d{7,15}$/.test(t)) throw new Error('"' + String(s).trim() + '" is not a phone number.');
  return t;
}
function looksLikePhone_(s) { return /^\+?[\d\s().-]{7,20}$/.test(String(s || '').trim()) && String(s).replace(/\D/g, '').length >= 7; }

/**
 * One line of the "add pages" box → page entries. Accepts
 *   @user                       @user 4  (4 posts/day)
 *   @a, @b, @c                  (several pages: each starts with @ or is a link)
 *   @user, Rahul Sharma, 98765 43210[, 4]   (with handler name / phone)
 */
function parsePageLine_(line) {
  var fields = line.split(/\s*[,|\t]\s*/).filter(String);
  var asPage = function (f) {
    var parts = f.trim().split(/\s+/), ov = '';
    if (parts.length > 1 && /^\d{1,2}$/.test(parts[parts.length - 1])) ov = parts.pop();
    return parts.length === 1 && ig_parseProfile(parts[0]).ok && !looksLikePhone_(parts[0]) ? { handle: parts[0], override: ov } : null;
  };
  var all = fields.map(asPage);
  var explicit = fields.every(function (f) { return /^@|instagram\.com/i.test(f.trim()); });
  if (all.every(Boolean) && (fields.length === 1 || explicit)) return all.map(function (x) { return { handle: x.handle, override: x.override, name: '', phone: '' }; });
  var head = asPage(fields[0]) || { handle: fields[0].split(/\s+/)[0], override: '' };
  var e = { handle: head.handle, override: head.override, name: '', phone: '' };
  fields.slice(1).forEach(function (f) {
    if (/^\d{1,2}$/.test(f) && !e.override) e.override = f;
    else if (looksLikePhone_(f) && !e.phone) e.phone = f;
    else if (!e.name) e.name = f;
    else if (!e.phone) e.phone = f; // validated (and reported) by the caller
  });
  return [e];
}

function apiAddPages(campaignId, lines, defaultOverride, countFrom, monthlyCost) {
  var u = auth_manager_();
  var c = auth_campaign_(u, campaignId);
  var cost = cleanCost_(monthlyCost);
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
    var entries = [];
    String(lines || '').split(/\n+/).forEach(function (line) {
      line = line.trim();
      if (line) entries = entries.concat(parsePageLine_(line));
    });
    entries.forEach(function (en) {
      var override = en.override;
      var r = ig_parsePostUrl(en.handle).ok ? { ok: false, error: 'That is a post link, not a profile: ' + en.handle } : ig_parseProfile(en.handle);
      if (!r.ok) { errors.push(r.error); return; }
      var phone;
      try { phone = cleanPhone_(en.phone); } catch (err) { errors.push('@' + r.username + ': ' + err.message); return; }
      if (existing.indexOf(r.username) >= 0) { errors.push('@' + r.username + ' is already in this campaign.'); return; }
      existing.push(r.username);
      var ov = override || (Number(defaultOverride) > 0 ? String(Number(defaultOverride)) : '');
      rows.push({
        id: db_newId_('p'), campaign_id: c.id, username: r.username, profile_url: r.url,
        target_override: ov, token: db_newToken_(), status: 'active', created_at: cad_now_(), start: from,
        handler_name: cleanHandlerName_(en.name), handler_phone: phone, monthly_cost: cost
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
  if (patch.monthly_cost !== undefined) clean.monthly_cost = cleanCost_(patch.monthly_cost);
  if (patch.handler_name !== undefined) clean.handler_name = cleanHandlerName_(patch.handler_name);
  if (patch.handler_phone !== undefined) clean.handler_phone = cleanPhone_(patch.handler_phone);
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
    .map(function (x) { return { id: x.id, post_url: x.post_url, submitted_at: x.submitted_at, date: x.date, review: x.review || '', note: x.review_note || '', share: isShare_(x.post_url) }; });
  return { username: p.username, posts: posts };
}

/** Posts of a campaign that still need a manager's look, newest first. */
function apiReviewQueue(campaignId) {
  var u = auth_manager_();
  var c = auth_campaign_(u, campaignId);
  var pages = {};
  db_all_('pages').forEach(function (p) { if (p.campaign_id === c.id) pages[p.id] = p; });
  var posts = db_all_('posts').filter(function (x) { return pages[x.page_id] && !x.review; })
    .sort(function (a, b) { return a.submitted_at < b.submitted_at ? 1 : -1; })
    .map(function (x) { return { id: x.id, post_url: x.post_url, submitted_at: x.submitted_at, date: x.date, username: pages[x.page_id].username, share: isShare_(x.post_url) }; });
  return { campaign: c.name, posts: posts };
}

/** decision: 'ok' (it is this page's post), 'rejected' (wrong page / not valid), '' (undo). */
function apiReviewPost(postId, decision, note) {
  var u = auth_manager_();
  if (['ok', 'rejected', ''].indexOf(decision) < 0) throw new Error('Bad decision.');
  var post = db_find_('posts', postId);
  if (!post) throw new Error('Post not found.');
  pageForManager_(u, post.page_id);
  note = decision === 'rejected' ? String(note || '').replace(/\s+/g, ' ').trim().slice(0, 300) : '';
  return withLock_(function () { db_update_('posts', postId, { review: decision, review_note: note }); return true; });
}

/** Approve every unreviewed post of a campaign at once. */
function apiApproveAll(campaignId) {
  var u = auth_manager_();
  var c = auth_campaign_(u, campaignId);
  var pageIds = db_all_('pages').filter(function (p) { return p.campaign_id === c.id; }).map(function (p) { return p.id; });
  var n = 0;
  withLock_(function () {
    db_all_('posts').filter(function (x) { return pageIds.indexOf(x.page_id) >= 0 && !x.review; })
      .forEach(function (x) { db_update_('posts', x.id, { review: 'ok' }); n++; });
  });
  return n;
}

/**
 * A manager opened a share link and pastes the post's own link: swap it in, so
 * duplicate checks, the page-name check and the preview work again. Confirming also approves it.
 */
function apiResolveSharePost(postId, realUrl) {
  var u = auth_manager_();
  var post = db_find_('posts', postId);
  if (!post) throw new Error('Post not found.');
  var page = pageForManager_(u, post.page_id);
  if (!ig_parsePostUrl(post.post_url).share) throw new Error('This post already has its own link.');
  var r = ig_parsePostUrl(realUrl);
  if (!r.ok) return { ok: false, error: r.error };
  if (r.share) return { ok: false, error: 'That is a share link too. Open it and copy the address from the post itself (it has /p/ or /reel/).' };
  if (r.username && r.username !== String(page.username).toLowerCase()) {
    return { ok: false, error: 'That post is from @' + r.username + ', not @' + page.username + '. Reject it instead.' };
  }
  return withLock_(function () {
    db_invalidate_('posts');
    var dup = db_all_('posts').filter(function (x) { return x.id !== post.id && ig_shortcode(x.post_url) === r.shortcode; })[0];
    if (dup) {
      var dp = db_find_('pages', dup.page_id);
      return { ok: false, duplicate: true, error: 'That post is already counted' + (dp ? ' for @' + dp.username : '') + ' (' + dup.date + '). Reject this one so it is not counted twice.' };
    }
    db_update_('posts', post.id, { post_url: r.url, review: 'ok', review_note: '' });
    return { ok: true, url: r.url };
  });
}

function apiDeletePost(postId) {
  var u = auth_manager_();
  var post = db_find_('posts', postId);
  if (!post) throw new Error('Post not found.');
  pageForManager_(u, post.page_id);
  return withLock_(function () { db_deleteWhere_('posts', function (x) { return x.id === postId; }); return true; });
}

/** Managers can log a post on behalf of a handler (e.g. a missed submission). */
/** Post links in pasted text (one per line, or separated by spaces/commas). Max 30 per batch. */
var MAX_BATCH = 30;
function extractLinks_(text) {
  var out = [];
  String(text || '').split(/[\s,]+/).forEach(function (t) {
    t = t.trim();
    if (t && out.indexOf(t) < 0) out.push(t);
  });
  if (!out.length) throw new Error('Paste at least one post link.');
  if (out.length > MAX_BATCH) throw new Error('Up to ' + MAX_BATCH + ' links at a time, please (you pasted ' + out.length + ').');
  return out;
}

/** Submit several links; one result per link, in order. */
function submitMany_(page, text, dateOverride, byManager) {
  var results = extractLinks_(text).map(function (url) {
    var r = submitPost_(page, url, dateOverride, byManager);
    return { url: url, ok: !!r.ok, error: r.ok ? '' : r.error, share: !!r.share, already: !!r.already };
  });
  var saved = results.filter(function (x) { return x.ok; }).length;
  var shared = results.filter(function (x) { return x.ok && x.share; }).length;
  var already = results.filter(function (x) { return x.already; }).length;
  return { results: results, saved: saved, failed: results.length - saved - already, already: already, shared: shared };
}

/** Handler: several links at once. */
function apiHandlerSubmitMany(token, text) {
  db_resetCache_();
  var page = pageByToken_(token);
  if (!page) return { ok: false, error: 'This link is not valid any more. Ask your campaign manager for the new link.' };
  var res = submitMany_(page, text, null, false);
  var state = handlerState_(page);
  state.batch = res;
  return state;
}

/** Manager: several links at once for one page, optionally for a past date. */
function apiAddPostsManual(pageId, text, date) {
  var u = auth_manager_();
  var page = pageForManager_(u, pageId);
  if (date && !cad_isDate_(date)) throw new Error('Bad date.');
  return submitMany_(page, text, date || null, true);
}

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
/** Everything the Excel export needs, already permission-checked (built into a workbook by lib/xlsx.js). */
function apiExportWorkbookData(campaignId) {
  var u = auth_manager_();
  var c = auth_campaign_(u, campaignId);
  var today = cad_today_();
  var b = buildCampaign_(c, db_all_('pages'), postsByPage_(), today);
  var all = db_all_('posts');
  var pages = cad_sortPages(b.list).map(function (ps) {
    var p = ps.page;
    var posts = all.filter(function (x) { return x.page_id === p.id; })
      .sort(function (x, y) { return x.submitted_at < y.submitted_at ? -1 : 1; })
      .map(function (x) { return { url: x.post_url, date: x.date, at: x.submitted_at, review: x.review || '', note: x.review === 'rejected' ? (x.review_note || '') : '' }; });
    return {
      username: p.username, profile_url: p.profile_url, handler_name: p.handler_name || '', handler_phone: p.handler_phone || '',
      status: p.status || 'active', stats: ps.stats, posts: posts, cost: costOf_(c, p, ps.stats)
    };
  });
  var out = campaignClient_(c);
  out.today = today; out.summary = b.summary; out.pages = pages;
  return out;
}

function apiExportCsv(campaignId, kind) {
  var u = auth_manager_();
  var c = auth_campaign_(u, campaignId);
  var today = cad_today_();
  var pbp = postsByPage_();
  var b = buildCampaign_(c, db_all_('pages'), pbp, today);
  var rows, safe = c.name.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (kind === 'posts') {
    rows = [['campaign', 'platform', 'username', 'post_url', 'date', 'submitted_at_ist', 'review', 'rejection_reason']];
    var all = db_all_('posts');
    b.list.forEach(function (ps) {
      all.filter(function (p) { return p.page_id === ps.page.id; }).sort(function (x, y) { return x.submitted_at < y.submitted_at ? -1 : 1; }).forEach(function (p) {
        rows.push([c.name, c.platform, ps.page.username, p.post_url, p.date, p.submitted_at, p.review === 'ok' ? 'approved' : (p.review === 'rejected' ? 'rejected' : 'not reviewed'), p.review === 'rejected' ? (p.review_note || '') : '']);
      });
    });
    return { filename: safe + '-posts-' + today + '.csv', csv: toCsv_(rows) };
  }
  rows = [['campaign', 'platform', 'owner', 'start', 'end', 'as_of', 'username', 'profile_url', 'handler_name', 'handler_phone', 'monthly_cost_inr', 'cost_to_date_inr', 'status', 'counted_from',
    'daily_target', 'days_counted', 'expected', 'posted', 'behind', 'missed_before_today', 'today_posted', 'today_target', 'last_post_ist', 'cadence']];
  cad_sortPages(b.list).forEach(function (ps) {
    var s = ps.stats;
    rows.push([c.name, c.platform, c.owner, c.start, c.end, today, ps.page.username, ps.page.profile_url, ps.page.handler_name || '', ps.page.handler_phone || '', ps.page.monthly_cost || '', (costOf_(c, ps.page, s) || { toDate: '' }).toDate, ps.page.status, s.start,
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
  var counted = countable_(posts), isCounted = {};
  counted.forEach(function (p) { isCounted[p.id] = true; });
  var stats = cad_computePage(page, c, counted, today);
  stats.rejected = posts.filter(function (p) { return p.review === 'rejected'; }).length;
  // Every post of this page, newest first (the handler page groups them by day).
  var all = posts.slice().sort(function (a, b) { return a.submitted_at < b.submitted_at ? 1 : -1; })
    .slice(0, 3000).map(function (p) { return { url: p.post_url, at: p.submitted_at, date: p.date, review: p.review || '', note: p.review === 'rejected' ? (p.review_note || '') : '', share: isShare_(p.post_url), counted: !!isCounted[p.id] }; });
  return {
    ok: true, username: page.username, profile_url: page.profile_url, handler_name: page.handler_name || '', campaign: c.name, platform: c.platform,
    start: c.start, end: c.end, today: today, stats: stats, posts: all, recent: all.slice(0, 10)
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

/** '2026-12-17 11:55:03' → '17 Dec, 11:55 IST'. */
function fmtDayTime_(ts) {
  var m = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}))?/.exec(String(ts || ''));
  if (!m) return String(ts || '');
  var mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][+m[2] - 1];
  return (+m[3]) + ' ' + mon + (m[4] ? ', ' + m[4] + ':' + m[5] + ' IST' : '');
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
        if (all[i].page_id === page.id) {
          return { ok: false, already: true, error: 'Already added for this page on ' + fmtDayTime_(all[i].submitted_at) + ' — it is already counted.' };
        }
        return { ok: false, error: 'This post was already submitted for another page.' };
      }
    }
    var now = cad_now_();
    if (dateOverride && dateOverride !== today) now = dateOverride + ' 23:59:00';
    // Auto-approve when the link itself names this page, or a manager added it.
    var review = byManager || (r.username && r.username === String(page.username).toLowerCase()) ? 'ok' : '';
    db_insert_('posts', [{ id: db_newId_('x'), page_id: page.id, post_url: r.url, submitted_at: now, date: date, review: review }]);
    if (r.share) return { ok: true, share: true, message: 'Saved. This is a share link, so your manager will confirm which post it is.' };
    return { ok: true, message: 'Saved. Thank you!' };
  });
}

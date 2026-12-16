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
    [String(c.owner).toLowerCase()].concat(campaignManagers_(c)).forEach(function (owner) {
      (byOwner[owner] = byOwner[owner] || []).push({ campaign: c, summary: b.summary, behind: behind });
    });
  });
  return { today: today, byOwner: byOwner };
}

function esc_(s) {
  return String(s).replace(/[&<>"]/g, function (ch) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]; });
}

function summary_text_(items, today) {
  var lines = ['WLDD Satellites Tracker daily summary ' + today];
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
  h += '<h2 style="margin:0 0 4px">WLDD Satellites Tracker</h2><div style="font-weight:bold;margin-bottom:2px">Daily summary</div><div style="color:#666">' + today + ' (IST)</div>';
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
      ? 'WLDD Satellites Tracker: ' + behindCount + ' page' + (behindCount === 1 ? '' : 's') + ' behind — ' + data.today
      : 'WLDD Satellites Tracker: all pages on track — ' + data.today;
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

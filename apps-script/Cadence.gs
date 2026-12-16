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

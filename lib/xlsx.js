/**
 * Builds the formatted Excel export of a campaign: a Summary tab, an All posts
 * tab and one tab per page. Opens cleanly in Excel and Google Sheets (File → Import).
 * Input is the result of apiExportWorkbookData (core/Code.gs).
 */
const ExcelJS = require('exceljs');

const C = {
  ink: 'FF1F2328', muted: 'FF5F6368', head: 'FF141414', headInk: 'FFFFFFFF', line: 'FFDADCE0', band: 'FFF6F8FA',
  goodBg: 'FFE2F5E6', good: 'FF1D7A3C', badBg: 'FFFDE5EB', bad: 'FFC62149',
  warnBg: 'FFFDF2C9', warn: 'FF845D00', greyBg: 'FFF1F3F4', link: 'FF8A3DBF', titleBg: 'FFFDF6DC'
};
const FONT = 'Arial';
const fill = (argb) => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
const thin = { style: 'thin', color: { argb: C.line } };
const border = { top: thin, bottom: thin, left: thin, right: thin };

function dateCell(d) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(d || ''));
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : '';
}
const fmtDate = (d) => (d ? new Date(d + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '');
const fmtStamp = (ts) => (ts ? fmtDate(String(ts).slice(0, 10)) + ', ' + String(ts).slice(11, 16) : '—');
const nextDay = (d) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); };
const postType = (url) => (/\/share\//.test(url) ? 'Share link' : /\/reel\//.test(url) ? 'Reel' : /\/tv\//.test(url) ? 'IGTV' : 'Post');
const postLabel = (url) => String(url).replace(/^https?:\/\/(www\.)?instagram\.com/, '');
const review = (r) => (r === 'ok' ? 'Approved' : r === 'rejected' ? 'Rejected' : 'To review');
const reviewStyle = (r) => (r === 'ok' ? [C.goodBg, C.good] : r === 'rejected' ? [C.badBg, C.bad] : [C.warnBg, C.warn]);

function pageStatus(st) {
  if (st.paused) return ['Paused', C.greyBg, C.muted];
  if (st.state === 'upcoming') return ['Not started', C.greyBg, C.muted];
  if (st.tone === 'bad') return [st.behind + ' behind', C.badBg, C.bad];
  if (st.tone === 'warn') return [st.todayLeft + ' due today', C.warnBg, C.warn];
  return ['On track', C.goodBg, C.good];
}

function sheetName(username, used) {
  let base = ('@' + username).replace(/[\[\]:*?\/\\]/g, '_').slice(0, 31);
  let name = base, i = 2;
  while (used.has(name.toLowerCase())) { const sfx = ' (' + i++ + ')'; name = base.slice(0, 31 - sfx.length) + sfx; }
  used.add(name.toLowerCase());
  return name;
}

/** Title block (rows 1..n) above a table; returns the next free row. */
function titleBlock(ws, width, title, lines) {
  ws.mergeCells(1, 1, 1, width);
  const t = ws.getCell(1, 1);
  t.value = title;
  t.font = { name: FONT, size: 16, bold: true, color: { argb: C.head } };
  t.alignment = { vertical: 'middle' };
  ws.getRow(1).height = 30;
  lines.forEach((line, i) => {
    ws.mergeCells(2 + i, 1, 2 + i, width);
    const c = ws.getCell(2 + i, 1);
    c.value = line;
    c.font = { name: FONT, size: 10, color: { argb: C.muted } };
  });
  for (let r = 1; r <= 1 + lines.length; r++) {
    for (let col = 1; col <= width; col++) ws.getCell(r, col).fill = fill(C.titleBg);
  }
  return lines.length + 3;
}

function tableHeader(ws, row, headers) {
  const r = ws.getRow(row);
  headers.forEach((h, i) => {
    const c = r.getCell(i + 1);
    c.value = h.label;
    c.font = { name: FONT, size: 10, bold: true, color: { argb: C.headInk } };
    c.fill = fill(C.head);
    c.alignment = { vertical: 'middle', horizontal: h.align || 'left', wrapText: true };
    c.border = border;
    ws.getColumn(i + 1).width = h.width;
  });
  r.height = 24;
  ws.views = [{ state: 'frozen', ySplit: row, showGridLines: false }];
  ws.autoFilter = { from: { row, column: 1 }, to: { row, column: headers.length } };
}

function styleRow(row, headers, bandFill) {
  headers.forEach((h, i) => {
    const c = row.getCell(i + 1);
    if (!c.font || !c.font.name) c.font = { name: FONT, size: 10, color: { argb: C.ink } };
    c.alignment = { vertical: 'middle', horizontal: h.align || 'left', wrapText: !!h.wrap };
    c.border = border;
    if (h.numFmt) c.numFmt = h.numFmt;
    if (bandFill && !c.fill) c.fill = fill(bandFill);
  });
  row.height = 20;
}

const link = (text, url) => ({ text, hyperlink: url });
const linkFont = { name: FONT, size: 10, color: { argb: C.link }, underline: true };

function badge(cell, text, bg, ink) {
  cell.value = text;
  cell.fill = fill(bg);
  cell.font = { name: FONT, size: 10, bold: true, color: { argb: ink } };
}

async function buildWorkbook(d) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'WLDD Satellites Tracker';
  wb.created = new Date();
  const s = d.summary;
  const meta = d.platform + '  ·  ' + fmtDate(d.start) + ' – ' + fmtDate(d.end) + '  ·  ' + d.target_per_day + ' posts per page per day  ·  Owner ' + d.owner;
  const asOf = 'Report as of ' + fmtDate(d.today) + ' (IST)';

  // ---------------------------------------------------------------- Summary
  const sum = wb.addWorksheet('Summary', { properties: { tabColor: { argb: C.head } } });
  const SH = [
    { label: 'Page', width: 24 }, { label: 'Handler', width: 20 }, { label: 'Phone', width: 16 },
    { label: 'Status', width: 15, align: 'center' }, { label: 'Posts / day', width: 11, align: 'center' },
    { label: 'Counted from', width: 14, align: 'center', numFmt: 'd mmm yyyy' },
    { label: 'Expected', width: 11, align: 'right' }, { label: 'Posted', width: 10, align: 'right' },
    { label: 'Behind', width: 10, align: 'right' }, { label: '% of expected', width: 13, align: 'right', numFmt: '0%' },
    { label: 'Today', width: 10, align: 'center' }, { label: 'Last post (IST)', width: 18 },
    { label: 'Approved', width: 10, align: 'right' }, { label: 'Rejected', width: 10, align: 'right' }, { label: 'To review', width: 10, align: 'right' },
    { label: 'Cost / month (₹)', width: 15, align: 'right', numFmt: '#,##0' }, { label: 'Cost to date (₹)', width: 15, align: 'right', numFmt: '#,##0' },
    { label: 'Cost per post (₹)', width: 15, align: 'right', numFmt: '#,##0' }
  ];
  const verdict = !s.pagesTotal ? 'No pages yet' : s.cadenceMet ? 'Cadence MET' : 'Cadence NOT met';
  let row = titleBlock(sum, SH.length, d.name, [
    meta, asOf,
    verdict + '   ·   ' + s.totalPosts + ' of ' + s.expectedPosts + ' expected posts   ·   ' + s.pagesBehind + ' of ' + s.pagesTotal + ' pages behind' + (s.toReview ? '   ·   ' + s.toReview + ' posts to review' : '')
  ]);
  const vc = sum.getCell(4, 1);
  vc.font = { name: FONT, size: 11, bold: true, color: { argb: s.cadenceMet ? C.good : C.bad } };
  tableHeader(sum, row, SH);
  d.pages.forEach((p, i) => {
    const st = p.stats;
    const counts = { ok: 0, rejected: 0, '': 0 };
    p.posts.forEach((x) => { counts[x.review] = (counts[x.review] || 0) + 1; });
    const r = sum.getRow(row + 1 + i);
    r.values = ['', p.handler_name, p.handler_phone, '', st.target, dateCell(st.start), st.expected, st.total, st.behind,
      st.expected ? Math.min(st.total / st.expected, 9.99) : null,
      st.state === 'active' ? st.todayCount + ' / ' + st.todayTarget : '—', fmtStamp(st.lastPostAt), counts.ok, counts.rejected, counts[''],
      p.cost ? p.cost.monthly : null, p.cost ? p.cost.toDate : null, p.cost ? p.cost.perPost : null];
    r.getCell(1).value = link('@' + p.username, p.profile_url);
    r.getCell(1).font = linkFont;
    styleRow(r, SH, i % 2 ? C.band : null);
    const [txt, bg, ink] = pageStatus(st);
    badge(r.getCell(4), txt, bg, ink);
    if (st.behind) r.getCell(9).font = { name: FONT, size: 10, bold: true, color: { argb: C.bad } };
    if (counts.rejected) r.getCell(14).font = { name: FONT, size: 10, color: { argb: C.bad } };
    if (counts['']) r.getCell(15).font = { name: FONT, size: 10, color: { argb: C.warn } };
  });
  if (d.pages.length) {
    const tr = sum.getRow(row + 1 + d.pages.length);
    const withCost = d.pages.filter((p) => p.cost);
    const cm = withCost.reduce((n, p) => n + p.cost.monthly, 0), ct = withCost.reduce((n, p) => n + p.cost.toDate, 0);
    const cp = withCost.reduce((n, p) => n + p.stats.total, 0);
    tr.values = ['Total', '', '', '', '', '', s.expectedPosts, s.totalPosts, s.behindPosts, s.expectedPosts ? s.totalPosts / s.expectedPosts : null,
      '', '', '', '', '', withCost.length ? cm : null, withCost.length ? ct : null, withCost.length && cp ? Math.round(ct / cp) : null];
    styleRow(tr, SH, C.greyBg);
    tr.eachCell({ includeEmpty: true }, (c) => { c.font = { name: FONT, size: 10, bold: true, color: { argb: C.ink } }; });
  }

  // -------------------------------------------------------------- All posts
  const AH = [
    { label: '#', width: 6, align: 'right' }, { label: 'Date', width: 13, numFmt: 'd mmm yyyy' }, { label: 'Time (IST)', width: 11, align: 'center' },
    { label: 'Page', width: 22 }, { label: 'Handler', width: 18 }, { label: 'Post link', width: 34 }, { label: 'Type', width: 11, align: 'center' },
    { label: 'Review', width: 12, align: 'center' }, { label: 'Rejection reason', width: 40, wrap: true }
  ];
  const allWs = wb.addWorksheet('All posts', { properties: { tabColor: { argb: 'FF5F6368' } } });
  const every = [];
  d.pages.forEach((p) => p.posts.forEach((x) => every.push({ p, x })));
  every.sort((a, b) => (a.x.at < b.x.at ? -1 : 1));
  row = titleBlock(allWs, AH.length, d.name + ' — all submitted posts', [meta, asOf + '   ·   ' + every.length + ' posts']);
  tableHeader(allWs, row, AH);
  let lastDate = null, band = false;
  every.forEach(({ p, x }, i) => {
    if (x.date !== lastDate) { band = !band; lastDate = x.date; }
    const r = allWs.getRow(row + 1 + i);
    r.values = [i + 1, dateCell(x.date), String(x.at).slice(11, 16), '@' + p.username, p.handler_name, '', postType(x.url), '', x.note];
    r.getCell(6).value = link(postLabel(x.url), x.url);
    r.getCell(6).font = linkFont;
    styleRow(r, AH, band ? C.band : null);
    const [bg, ink] = reviewStyle(x.review);
    badge(r.getCell(8), review(x.review), bg, ink);
  });
  if (!every.length) allWs.getCell(row + 1, 1).value = 'No posts submitted yet.';

  // ----------------------------------------------------------- one per page
  const PH = [
    { label: '#', width: 6, align: 'right' }, { label: 'Date', width: 13, numFmt: 'd mmm yyyy' }, { label: 'Time (IST)', width: 11, align: 'center' },
    { label: 'Post link', width: 36 }, { label: 'Type', width: 11, align: 'center' }, { label: 'Review', width: 12, align: 'center' },
    { label: 'Rejection reason', width: 44, wrap: true }
  ];
  const used = new Set(['summary', 'all posts']);
  d.pages.forEach((p) => {
    const st = p.stats;
    const [txt, bg, ink] = pageStatus(st);
    const ws = wb.addWorksheet(sheetName(p.username, used), { properties: { tabColor: { argb: ink } } });
    const handler = [p.handler_name, p.handler_phone].filter(Boolean).join('  ·  ');
    let r0 = titleBlock(ws, PH.length, '@' + p.username, [
      (handler ? 'Handler: ' + handler + '   ·   ' : '') + d.name + ' (' + d.platform + ')',
      txt + '   ·   ' + st.total + ' of ' + st.expected + ' expected posts   ·   ' + st.target + ' per day   ·   counted from ' + fmtDate(st.start) + '   ·   ' + asOf
    ]);
    ws.getCell(1, 1).value = link('@' + p.username, p.profile_url);
    ws.getCell(1, 1).font = { name: FONT, size: 16, bold: true, color: { argb: C.head } };
    ws.getCell(3, 1).font = { name: FONT, size: 10, bold: true, color: { argb: ink } };
    tableHeader(ws, r0, PH);
    let last = null, b = false;
    p.posts.forEach((x, i) => {
      if (x.date !== last) { b = !b; last = x.date; }
      const r = ws.getRow(r0 + 1 + i);
      r.values = [i + 1, dateCell(x.date), String(x.at).slice(11, 16), '', postType(x.url), '', x.note];
      r.getCell(4).value = link(postLabel(x.url), x.url);
      r.getCell(4).font = linkFont;
      styleRow(r, PH, b ? C.band : null);
      const [rb, ri] = reviewStyle(x.review);
      badge(r.getCell(6), review(x.review), rb, ri);
    });
    if (!p.posts.length) ws.getCell(r0 + 1, 1).value = 'No posts submitted yet.';

    // "By date" table to the right: every counted day with posts vs. target.
    const DH = [{ label: 'Date', width: 13, numFmt: 'd mmm yyyy' }, { label: 'Posts', width: 8, align: 'right' },
      { label: 'Target', width: 8, align: 'right' }, { label: 'Day', width: 12, align: 'center' }];
    const off = PH.length + 1; // one spacer column
    ws.getColumn(off).width = 3;
    const hr = ws.getRow(r0);
    DH.forEach((h, i) => {
      const c = hr.getCell(off + 1 + i);
      c.value = i === 0 ? 'By date' : h.label;
      c.font = { name: FONT, size: 10, bold: true, color: { argb: C.headInk } };
      c.fill = fill(C.head); c.border = border;
      c.alignment = { vertical: 'middle', horizontal: h.align || 'left' };
      ws.getColumn(off + 1 + i).width = h.width;
    });
    const perDay = {};
    p.posts.forEach((x) => { if (x.review !== 'rejected') perDay[x.date] = (perDay[x.date] || 0) + 1; });
    const until = d.today < d.end ? d.today : d.end;
    let i = 0;
    for (let day = st.start; day && day <= until && i < 400; day = nextDay(day), i++) {
      const n = perDay[day] || 0;
      const rr = ws.getRow(r0 + 1 + i);
      const cells = [dateCell(day), n, st.target];
      cells.forEach((v, k) => {
        const c = rr.getCell(off + 1 + k);
        c.value = v; c.border = border;
        c.font = { name: FONT, size: 10, color: { argb: C.ink } };
        c.alignment = { vertical: 'middle', horizontal: DH[k].align || 'left' };
        if (DH[k].numFmt) c.numFmt = DH[k].numFmt;
      });
      const [t, bg2, ink2] = n >= st.target ? ['Met', C.goodBg, C.good] : day === d.today ? ['In progress', C.warnBg, C.warn] : ['Missed', C.badBg, C.bad];
      const sc = rr.getCell(off + 4);
      sc.border = border; sc.alignment = { vertical: 'middle', horizontal: 'center' };
      badge(sc, t, bg2, ink2);
      if (!rr.height) rr.height = 20;
    }
  });

  return wb.xlsx.writeBuffer();
}

/**
 * Plain version of the "all posts" export: the same columns as the CSV, no colours
 * or title blocks, but one tab per page (plus All posts) and readable column widths.
 */
async function buildPlainWorkbook(d) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'WLDD Satellites Tracker';
  const cols = [
    { header: 'campaign', key: 'campaign', width: 24 }, { header: 'platform', key: 'platform', width: 12 },
    { header: 'page', key: 'page', width: 20 }, { header: 'handler', key: 'handler', width: 18 },
    { header: 'date', key: 'date', width: 12, style: { numFmt: 'yyyy-mm-dd' } }, { header: 'time_ist', key: 'time', width: 9 },
    { header: 'post_url', key: 'url', width: 58 }, { header: 'type', key: 'type', width: 11 },
    { header: 'review', key: 'review', width: 11 }, { header: 'rejection_reason', key: 'note', width: 40 }
  ];
  const row = (p, x) => ({
    campaign: d.name, platform: d.platform, page: p.username, handler: p.handler_name, date: dateCell(x.date),
    time: String(x.at).slice(11, 16), url: x.url, type: postType(x.url), review: review(x.review).toLowerCase(), note: x.note
  });
  const sheet = (name) => {
    const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.columns = cols;
    ws.getRow(1).font = { bold: true };
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: cols.length } };
    return ws;
  };
  const all = sheet('All posts');
  const every = [];
  d.pages.forEach((p) => p.posts.forEach((x) => every.push({ p, x })));
  every.sort((a, b) => (a.x.at < b.x.at ? -1 : 1)).forEach(({ p, x }) => all.addRow(row(p, x)));
  const used = new Set(['all posts']);
  d.pages.forEach((p) => {
    const ws = sheet(sheetName(p.username, used));
    p.posts.forEach((x) => ws.addRow(row(p, x)));
  });
  return wb.xlsx.writeBuffer();
}

function filename(d, plain) {
  const safe = String(d.name).replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'campaign';
  return safe + (plain ? '-all-posts-plain-' : '-posts-') + d.today + '.xlsx';
}

module.exports = { buildWorkbook, buildPlainWorkbook, filename };

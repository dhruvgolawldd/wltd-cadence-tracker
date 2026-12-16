/** Demo data for the local preview, relative to today (IST). */
function seed(ctx) {
  const today = ctx.cad_today_();
  const day = (n) => ctx.cad_fromDayNum_(ctx.cad_dayNum_(today) + n);
  let rnd = 7;
  const rand = () => ((rnd = (rnd * 9301 + 49297) % 233280) / 233280);
  let code = 0;
  const sc = () => 'Dm' + (100000 + code++).toString(36).toUpperCase() + 'xQ';

  const campaigns = [
    { name: 'Heeramandi S2 launch', platform: 'Netflix', target_per_day: 3, start: day(-17), end: day(25), owner: 'owner@wltd.in',
      pages: [['bhansali.frames', 1, 0], ['heera.edits', 0.92, null], ['mandi.memes', 0.7, null], ['tawaif.tales', 1, 4], ['royal.reels.in', 0.97, null], ['lahore1940s', 0.4, null, 'paused']] },
    { name: 'Panchayat S5', platform: 'Prime Video', target_per_day: 2, start: day(-9), end: day(20), owner: 'owner@wltd.in',
      pages: [['phulera.daily', 1, null], ['sachiv.ji.fans', 1, null], ['banarakas.memes', 0.6, null]] },
    { name: 'Aspirants S3', platform: 'Prime Video', target_per_day: 4, start: day(-60), end: day(-12), owner: 'riya@wltd.in',
      pages: [['upsc.vibes', 1, null], ['rajinder.nagar', 0.94, null]] },
    { name: 'Scam 2010 teaser', platform: 'SonyLIV', target_per_day: 3, start: day(3), end: day(40), owner: 'arjun@wltd.in',
      pages: [['scam.story', 0, null]] },
    { name: 'Kota Factory S4', platform: 'Netflix', target_per_day: 2, start: day(-5), end: day(30), owner: 'riya@wltd.in',
      pages: [['jeetu.bhaiya.fc', 1, null], ['kota.diaries', 1, null]] }
  ];
  const now = ctx.cad_now_().slice(11, 16);
  const nowMin = +now.slice(0, 2) * 60 + +now.slice(3);

  campaigns.forEach((c) => {
    const id = ctx.apiSaveCampaign(c);
    ctx.apiAddPages(id, c.pages.map((p) => p[0] + (p[2] ? ' ' + p[2] : '')).join('\n'));
    const pages = ctx.db_all_('pages').filter((p) => p.campaign_id === id);
    const rows = [];
    c.pages.forEach(([user, rate, override, status]) => {
      const page = pages.find((p) => p.username === user);
      if (status) ctx.db_update_('pages', page.id, { status });
      const target = override || c.target_per_day;
      const last = today < c.end ? today : c.end;
      for (let n = ctx.cad_dayNum_(c.start); n <= ctx.cad_dayNum_(last); n++) {
        const d = ctx.cad_fromDayNum_(n);
        for (let k = 0; k < target; k++) {
          if (rand() > rate) continue;
          let mins = 600 + k * 240 + Math.floor(rand() * 90);
          if (d === today) { if (mins > nowMin) continue; }
          const ts = d + ' ' + String(Math.floor(mins / 60)).padStart(2, '0') + ':' + String(mins % 60).padStart(2, '0') + ':00';
          rows.push({ id: ctx.db_newId_('x'), page_id: page.id, post_url: 'https://www.instagram.com/reel/' + sc() + '/', submitted_at: ts, date: d });
        }
      }
    });
    ctx.db_insert_('posts', rows);
  });
  ctx.db_resetCache_();
}
module.exports = { seed };

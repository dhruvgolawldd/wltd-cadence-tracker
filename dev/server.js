/**
 * Local preview: runs the real Apps Script code against in-memory Sheets with
 * demo data. Not needed for deployment.
 *   node dev/server.js            → http://localhost:8080/exec  (manager)
 *   handler links are printed on start (…/exec?t=TOKEN)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { createApp, SRC } = require('./gas-mock');
const { seed } = require('./seed');

const PORT = +process.env.PORT || 8080;
const BASE = `http://localhost:${PORT}/exec`;
const app = createApp({ user: process.env.AS_USER || 'owner@wltd.in', serviceUrl: BASE });
seed(app.ctx);

function escHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

/** Tiny HtmlService template engine: <? code ?>, <?= escaped ?>, <?!= raw ?>. */
function renderTemplate(name, vars) {
  const src = fs.readFileSync(path.join(SRC, name + '.html'), 'utf8');
  let code = 'let __o = "";\n';
  const re = /<\?(!=|=)?([\s\S]*?)\?>/g;
  let last = 0, m;
  while ((m = re.exec(src))) {
    code += '__o += ' + JSON.stringify(src.slice(last, m.index)) + ';\n';
    if (m[1] === '!=') code += '__o += String(' + m[2] + ');\n';
    else if (m[1] === '=') code += '__o += __esc(' + m[2] + ');\n';
    else code += m[2] + '\n';
    last = re.lastIndex;
  }
  code += '__o += ' + JSON.stringify(src.slice(last)) + ';\nreturn __o;';
  const include = (n) => fs.readFileSync(path.join(SRC, n + '.html'), 'utf8');
  const keys = Object.keys(vars);
  return new Function('include', '__esc', ...keys, code)(include, escHtml, ...keys.map((k) => vars[k]));
}

const SHIM = `<meta name="viewport" content="width=device-width, initial-scale=1">
<script>
window.google = { script: {
  run: (function make(ok, ko) {
    return new Proxy({}, { get: function (_, fn) {
      if (fn === 'withSuccessHandler') return function (f) { return make(f, ko); };
      if (fn === 'withFailureHandler') return function (f) { return make(ok, f); };
      return function () {
        fetch('/api/' + fn, { method: 'POST', body: JSON.stringify([].slice.call(arguments)) })
          .then(function (r) { return r.json(); })
          .then(function (j) { setTimeout(function () { if (j.error) { ko && ko(new Error(j.error)); } else { ok && ok(j.result); } }, 120); });
      };
    } });
  })(),
  history: { push: function () {}, setChangeHandler: function () {} },
  url: { getLocation: function (cb) { cb({ hash: location.hash.replace(/^#\\/?/, ''), parameter: {} }); } }
} };
</script>`;

http.createServer((req, res) => {
  const url = new URL(req.url, BASE);
  if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const fn = url.pathname.slice(5);
      let out;
      try {
        if (!/^api[A-Z]\w+$/.test(fn) || typeof app.ctx[fn] !== 'function') throw new Error('Unknown API ' + fn);
        out = { result: app.ctx[fn](...JSON.parse(body || '[]')) };
      } catch (e) { out = { error: e.message }; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out === undefined ? {} : out));
    });
    return;
  }
  if (url.pathname === '/exec' || url.pathname === '/') {
    const t = url.searchParams.get('t');
    let html;
    if (t !== null) html = renderTemplate('Handler', { token: /^[a-f0-9]{32}$/.test(t) ? t : '' });
    else html = renderTemplate(app.state.user ? 'Index' : 'Denied', { reason: '' });
    html = html.replace('<head>', '<head>' + SHIM);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
    return;
  }
  res.writeHead(404); res.end('not found');
}).listen(PORT, () => {
  console.log('Manager dashboard: ' + BASE);
  const pages = app.ctx.db_all_('pages').slice(0, 4);
  pages.forEach((p) => console.log(`Handler @${p.username}: ${BASE}?t=${p.token}`));
});

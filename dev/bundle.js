/* node dev/bundle.js → dist/Code.gs : the whole app in ONE file to paste into Apps Script. */
const fs = require('fs');
const path = require('path');
const SRC = path.join(__dirname, '..', 'apps-script');
const OUT = path.join(__dirname, '..', 'dist');
const gs = ['Code.gs', 'Db.gs', 'Cadence.gs', 'Instagram.gs', 'Summary.gs'];
const html = ['Index', 'App', 'Styles', 'Handler', 'Denied'];
let out = '/**\n * WLTD Cadence Tracker: the whole app in one file.\n' +
  ' * Paste this into Extensions > Apps Script (replacing everything in Code.gs), Save, then run setup().\n' +
  ' * Generated from apps-script/ by dev/bundle.js. Do not edit by hand.\n */\n\n';
for (const f of gs) out += '// ===== ' + f + ' =====\n' + fs.readFileSync(path.join(SRC, f), 'utf8') + '\n';
out += '// ===== HTML pages =====\nvar HTML_BUNDLE = {\n' +
  html.map((n) => '  ' + n + ': ' + JSON.stringify(fs.readFileSync(path.join(SRC, n + '.html'), 'utf8'))).join(',\n') + '\n};\n';
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'Code.gs'), out);
console.log('Wrote dist/Code.gs (' + Math.round(out.length / 1024) + ' KB)');

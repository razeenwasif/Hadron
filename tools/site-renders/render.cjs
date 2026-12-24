// Makes the pictures on the site: `DEPS=<node_modules> electron tools/site-renders/render.cjs [scene ...]` (see README.md here).
//   1. photographs every panel in panels.html at three times its size
//   2. writes them to ../../site/assets/panels, which is what the live scenes on the page load
//   3. draws every scene once through the page's own engine (../../site/live) for the stills: ../../site/assets/stills/<scene>[-tall].webp
const { app, BrowserWindow } = require('electron');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const convert = args => promisify(execFile)('magick', args);

const here = __dirname, deps = process.env.DEPS || path.join(here, '../../node_modules'), tmp = process.env.OUT || path.join(app.getPath('temp'), 'hadron-renders');
const only = process.argv.slice(2).filter(a => !a.startsWith('-') && !a.endsWith('.cjs')), assets = path.join(here, '../../site/assets'), media = path.join(assets, 'stills'), panels = path.join(assets, 'panels'), src = path.join(here, '../../site/live');
for (const d of [path.join(tmp, 'shots'), media]) fs.mkdirSync(d, { recursive: true });
app.commandLine.appendSwitch('force-device-scale-factor', '1');

const icon = n => fs.readFileSync(path.join(deps, 'lucide-static/icons', `${n}.svg`), 'utf8').replace(/<!--.*?-->/gs, '').trim().replace(/^<svg[^>]*>/, '<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round">');
const brand = (n, s) => fs.readFileSync(path.join(deps, 'simple-icons/icons', `${n}.svg`), 'utf8').replace('<svg', `<svg width="${s}" height="${s}" fill="currentColor"`);
const BRANDS = Object.fromEntries([['claude', '#e58a68'], ['cursor', '#f2f2f4'], ['zedindustries', '#8fb4ff']].map(([k, color]) => [k, { color, svg: brand(k, 92) }]));
BRANDS.terminal = { color: '#ffb27d', svg: icon('square-terminal').replace('<svg', '<svg width="100" height="100" style="width:100px;height:100px;color:#ffb27d;stroke-width:1.5"') };
const ICONS = Object.fromEntries(['panel-left', 'layers', 'gauge', 'globe', 'moon', 'shield', 'cpu', 'square-terminal', 'key-round'].map(n => [n, icon(n)]));

const types = { '.html': 'text/html', '.js': 'text/javascript', '.png': 'image/png', '.webp': 'image/webp' };
const server = http.createServer((q, r) => {
  const u = decodeURIComponent(q.url.split('?')[0]), file = u.startsWith('/live/') ? path.join(src, u.slice(6)) : u.startsWith('/panels/') ? path.join(panels, u.slice(8)) : path.join(here, u);
  if (!fs.existsSync(file)) return r.writeHead(404).end();
  let body = fs.readFileSync(file);
  if (u === '/panels.html') body = body.toString().replace('<script src="panels.js">', `<script>window.ICONS=${JSON.stringify(ICONS)};window.BRANDS=${JSON.stringify(BRANDS)}</script>\n<script src="panels.js">`).replace(/\{\{i:([\w-]+)\}\}/g, (_, n) => icon(n)).replace(/\{\{b:([\w-]+):(\d+)\}\}/g, (_, n, s) => brand(n, s));
  r.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream' }).end(body);
});

const wait = ms => new Promise(r => setTimeout(r, ms));
process.on('uncaughtException', e => { console.error(e); app.exit(1); });                     // not a dialog nobody will see
const T0 = Date.now(), mark = m => process.env.TRACE && console.log(Date.now() - T0, m);
app.whenReady().then(async () => {
  mark('ready');
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  // a hidden window never paints, so the photographs are taken in an offscreen one; WebGL doesn't mind either way
  const open = offscreen => { const w = new BrowserWindow({ show: false, width: 1600, height: 1000, webPreferences: { backgroundThrottling: false, offscreen } }); w.webContents.on('console-message', say); return w; };
  function say(_e, ...a) { const m = a[0]?.message ?? a[1]; if (m && !/Security Warning|GPU stall/.test(m)) console.log('page:', String(m).slice(0, 700)); }
  let win = open(!process.env.KEEP);
  let names = fs.readdirSync(path.join(tmp, 'shots')).filter(f => f.endsWith('.png'));
  const run = code => win.webContents.executeJavaScript(code);
  if (!process.env.KEEP) {
    await win.loadURL(`${url}/panels.html`);
    mark('loaded');
    await run('document.fonts.ready.then(() => 1)'); await wait(700);
    const dbg = win.webContents.debugger; dbg.attach('1.3');
    const boxes = await run(`[...document.querySelectorAll('[data-panel]')].map(e => { const b = e.getBoundingClientRect(); return { n: e.dataset.panel, x: b.x + scrollX, y: b.y + scrollY, width: b.width, height: b.height, over: e.scrollHeight - e.clientHeight, wide: e.scrollWidth - e.clientWidth }; })`);
    mark('boxes');
    for (const { n, over, wide, ...clip } of boxes) {
      mark(n);
      if (over > 1 || wide > 1) console.log(`! ${n} overflows by ${wide} x ${over}`);
      const { data } = await dbg.sendCommand('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { ...clip, scale: 3 } });
      fs.writeFileSync(path.join(tmp, 'shots', `${n}.png`), Buffer.from(data, 'base64'));
    }
    dbg.detach();
    names = boxes.map(b => `${b.n}.png`);
    console.log(boxes.length, 'panels');
  }
  // what the page loads: each panel at twice its size
  if (!process.env.KEEP || !fs.existsSync(panels)) {
    fs.mkdirSync(panels, { recursive: true });
    await Promise.all(names.filter(f => f !== 'digits.png').map(f => convert([path.join(tmp, 'shots', f), '-resize', '66.6667%', '-quality', '86', '-define', 'webp:method=6', path.join(panels, f.replace('.png', '.webp'))])));
    // the digits are laid over a panel, so their black has to be see-through
    await convert([path.join(tmp, 'shots/digits.png'), '-resize', '66.6667%', '-colorspace', 'gray', '(', '+clone', '-fill', 'white', '-colorize', '100', ')', '+swap', '-alpha', 'off', '-compose', 'CopyOpacity', '-composite', '-define', 'webp:lossless=true', path.join(panels, 'digits.webp')]);
  }
  if (process.env.PANELS) return app.quit();
  if (!process.env.KEEP) { const old = win; win = open(false); old.destroy(); }
  await win.loadURL(`${url}/stage.html`);
  for (let i = 0; i < 100 && !(await run('!!window.ready')); i++) await wait(100);
  const scenes = await run('window.scenes'), writing = [];
  for (const [name, views] of Object.entries(scenes)) for (const view of views) {
    if (only.length && !only.includes(name)) continue;
    const data = await run(`shoot('${name}', '${view}', ${+(process.env.APART || 1)}).catch(e => 'error ' + e.stack)`);
    if (data.startsWith('error')) { console.log(name, view, data); process.exitCode = 1; continue; }
    const file = `${name}${view === 'tall' ? '-tall' : ''}`, png = path.join(tmp, `${file}.png`);
    fs.writeFileSync(png, Buffer.from(data.split(',')[1], 'base64'));
    if (process.env.DRAFT) continue;
    for (const [w, end] of view === 'tall' ? [[1200, '']] : [[2560, ''], [1280, '-1280']]) writing.push(convert([png, '-resize', `${w}x>`, '-quality', '84', '-define', 'webp:method=6', '-define', 'webp:alpha-quality=90', path.join(media, `${file}${end}.webp`)]));
    if (name === 'home' && view === 'wide') writing.push(convert([png, '-background', 'black', '-flatten', '-resize', '1200x', '-gravity', 'center', '-extent', '1200x630', '-quality', '86', path.join(media, 'og.jpg')]));
  }
  // the logo on its own, for the top of the page before it moves
  if (!only.length || only.includes('atom')) {
    const data = await run(`shootAtom(560)`), png = path.join(tmp, 'atom.png');
    fs.writeFileSync(png, Buffer.from(data.split(',')[1], 'base64'));
    writing.push(convert([png, '-quality', '88', path.join(media, 'atom.webp')]));
  }
  await Promise.all(writing);
  mark('done');
  app.quit();
}).catch(e => { console.error(e); app.exit(1); });

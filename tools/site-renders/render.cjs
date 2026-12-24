// Makes the pictures on the site: `DEPS=<node_modules> electron tools/site-renders/render.cjs [scene ...]` (see README.md here).
//   1. photographs every panel in panels.html at three times its size
//   2. stands them up in stage.js and writes ../../site/assets/renders/<scene>[-tall].webp through ImageMagick
const { app, BrowserWindow } = require('electron');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const here = __dirname, deps = process.env.DEPS || path.join(here, '../../node_modules'), tmp = process.env.OUT || path.join(app.getPath('temp'), 'hadron-renders');
const samples = +(process.env.SAMPLES || 256), only = process.argv.slice(2).filter(a => !a.startsWith('-') && !a.endsWith('.cjs')), media = path.join(here, '../../site/assets/renders');
fs.mkdirSync(path.join(tmp, 'shots'), { recursive: true });
app.commandLine.appendSwitch('force-device-scale-factor', '1');

const icon = n => fs.readFileSync(path.join(deps, 'lucide-static/icons', `${n}.svg`), 'utf8').replace(/<!--.*?-->/gs, '').trim().replace(/^<svg[^>]*>/, '<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round">');
const brand = (n, s) => fs.readFileSync(path.join(deps, 'simple-icons/icons', `${n}.svg`), 'utf8').replace('<svg', `<svg width="${s}" height="${s}" fill="currentColor"`);
const BRANDS = Object.fromEntries([['claude', '#e58a68'], ['cursor', '#f2f2f4'], ['zedindustries', '#8fb4ff']].map(([k, color]) => [k, { color, svg: brand(k, 92) }]));
BRANDS.terminal = { color: '#ffb27d', svg: icon('square-terminal').replace('<svg', '<svg width="100" height="100" style="width:100px;height:100px;color:#ffb27d;stroke-width:1.5"') };
const ICONS = Object.fromEntries(['panel-left', 'layers', 'gauge', 'globe', 'moon', 'shield', 'cpu', 'square-terminal', 'key-round'].map(n => [n, icon(n)]));

const types = { '.html': 'text/html', '.js': 'text/javascript', '.png': 'image/png' };
const server = http.createServer((q, r) => {
  const u = decodeURIComponent(q.url.split('?')[0]), file = u.startsWith('/deps/') ? path.join(deps, u.slice(6)) : u.startsWith('/shots/') ? path.join(tmp, u) : path.join(here, u);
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
    console.log(boxes.length, 'panels');
  }
  if (process.env.PANELS) return app.quit();
  if (!process.env.KEEP) { const old = win; win = open(false); old.destroy(); }
  await win.loadURL(`${url}/stage.html`);
  for (let i = 0; i < 100 && !(await run('!!window.ready')); i++) await wait(100);
  const scenes = await run('window.scenes');
  for (const [name, views] of Object.entries(scenes)) for (const view of views) {
    if (only.length && !only.includes(name)) continue;
    const t = Date.now(), data = await run(`shoot('${name}', '${view}', ${samples}).catch(e => 'error ' + e.stack)`);
    if (data.startsWith('error')) { console.log(name, view, data); continue; }
    const file = `${name}${view === 'tall' ? '-tall' : ''}`, png = path.join(tmp, `${file}.png`);
    fs.writeFileSync(png, Buffer.from(data.split(',')[1], 'base64'));
    if (!process.env.DRAFT) for (const [w, end] of view === 'tall' ? [[1200, '']] : [[2560, ''], [1280, '-1280']]) execFileSync('magick', [png, '-resize', `${w}x>`, '-quality', '84', '-define', 'webp:method=6', '-define', 'webp:alpha-quality=90', path.join(media, `${file}${end}.webp`)]);
    if (!process.env.DRAFT && name === 'home' && view === 'wide') execFileSync('magick', [png, '-background', 'black', '-flatten', '-resize', '1200x', '-gravity', 'center', '-extent', '1200x630', '-quality', '86', path.join(media, 'og.jpg')]);
    console.log(name, view, `${((Date.now() - t) / 1000).toFixed(1)} s`);
  }
  app.quit();
}).catch(e => { console.error(e); app.exit(1); });

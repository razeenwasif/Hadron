// The lists and drawings inside the panels. All of it is made up.
const $ = id => document.getElementById(id), html = (id, s) => { $(id).innerHTML = Array.isArray(s) ? s.join('') : s; };
let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const text = (x, y, t, o = '') => `<text x="${x}" y="${y}" fill="#8d8d96" font-family="JetBrains Mono" font-size="12" ${o}>${t}</text>`;

/* home: the dots that rise from the foot of Hadron's start page, drawn the way the app draws them (HomeDither.tsx) */
const B = [0, 32, 8, 40, 2, 34, 10, 42, 48, 16, 56, 24, 50, 18, 58, 26, 12, 44, 4, 36, 14, 46, 6, 38, 60, 28, 52, 20, 62, 30, 54, 22, 3, 35, 11, 43, 1, 33, 9, 41, 51, 19, 59, 27, 49, 17, 57, 25, 15, 47, 7, 39, 13, 45, 5, 37, 63, 31, 55, 23, 61, 29, 53, 21];
const STOPS = [[240, 156, 103], [232, 130, 85], [229, 107, 111]];
for (const c of document.querySelectorAll('canvas.dither')) {
  const w = c.width, h = c.height, k = 3, W = w / 2, H = h / 2; c.width = w * k; c.height = h * k;
  const g = c.getContext('2d'); g.scale(2 * k, 2 * k);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const d = Math.hypot((x - W / 2) / (W * 0.78), (y - H * 1.08) / (H * 0.6)); if (d >= 1) continue;
    if (Math.pow(1 - d, 1.7) * 0.48 * 64 <= B[(y & 7) * 8 + (x & 7)]) continue;
    const u = Math.min(1.999, x / W * 2), i = u | 0, f = u - i;
    g.fillStyle = `rgb(${STOPS[i].map((v, n) => Math.round((v + (STOPS[i + 1][n] - v) * f) * 0.5))})`; g.fillRect(x, y, 1, 1);
  }
  // as a picture, because a canvas far down the page is never painted for the photograph
  const img = new Image(); img.src = c.toDataURL(); img.style.cssText = c.style.cssText; c.replaceWith(img);
}
for (const e of document.querySelectorAll('.h-day')) e.innerHTML = Array.from({ length: 24 }, (_, i) => `<b class="${i === 11 ? 'on' : ''}"></b>`).join('');
const tab = (t, n, s, on) => `<div class="tab${on ? ' on' : ''}"><span class="tile">${t}</span><span><b>${n}</b><i>${s}</i></span></div>`;
html('h-tablist', [tab('S', 'New Tab', 'Hadron', 1), tab('R', 'The Rust Book', 'rust-lang.org'), tab('T', 'Tauri &mdash; Rust docs', 'docs.rs'), tab('M', 'Tidal locking', 'fieldguide.example'), tab('&gt;_', 'orrery', 'Terminal'), tab('/', 'projects', 'Files')]);
html('h-mail', [['Ines', 'Slides for Tuesday', '12m'], ['Theo', 'The mirror arrived', '48m'], ['Library', 'Your hold is ready', '2h']].map(([a, b, c]) => `<div class="row s13"><b style="width:54px">${a}</b><span class="soft" style="flex:1;white-space:nowrap">${b}</span><span class="mono s11 mute">${c}</span><span class="dot" style="background:var(--org)"></span></div>`));
const hit = (i, n, s, k, on) => `<div class="row" style="padding:9px 12px;border-radius:13px;${on ? 'background:var(--c2)' : ''}"><span class="tile" style="width:30px;height:30px;background:${on ? '#0e0e11' : 'var(--c1)'}">${i}</span><span style="font-size:15px">${n}</span><span class="dim s13">${s}</span><span class="s12 dim" style="margin-left:auto">${k}</span></div>`;
const hot = s => `<span style="background:#4a2a12;color:#ffd9bd;border-radius:5px;padding:0 3px">${s}</span>`, cap = t => `<div class="cap" style="margin:8px 12px 7px">${t}</div>`;
html('h-hits', [cap('TABS'), hit('R', `The ${hot('Rust')} Book`, 'rust-lang.org', '&#8629; switch to tab', 1), hit('T', `Tauri &mdash; ${hot('Rust')} docs`, 'docs.rs', ''), cap('SEARCH'), hit('?', `Search the web for ${hot('rust')}`, 'default engine', ''), cap('NOTES'), hit('#', `Lifetimes in ${hot('Rust')}`, 'edited Tuesday', '')]);

/* work */
const FI = '<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linejoin="round" style="color:#f0b04a"><path d="M4 20a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4l2 3h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2z"/></svg>', FF = '<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linejoin="round" style="color:#8d8d96"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6"/></svg>';
html('w-list', [['crates', 'Today', '', 1, 'M'], ['assets', '9 Dec', '', 1], ['docs', '4 Dec', '', 1], ['target', 'Today', '2.1 GB', 1], ['Cargo.toml', 'Today', '1.2 KB', 0, 'M'], ['README.md', '8 Dec', '4.0 KB'], ['orbits.rs', 'Today', '9.6 KB', 0, 'M'], ['kepler.rs', 'Today', '3.1 KB', 0, 'A'], ['planets.json', '2 Dec', '18 KB'], ['poster.pdf', '28 Nov', '2.4 MB'], ['mirror.stl', '21 Nov', '640 KB']].map(([n, d, s, dir, g], i) => `<div class="row" style="padding:8px 12px;border-radius:12px;${i === 7 ? 'background:#1f1510' : ''}">${dir ? FI : FF}<b style="font-weight:500;font-size:15px">${n}</b>${g ? `<span class="chip" style="padding:0 7px;font-size:11px;color:${g === 'A' ? 'var(--grn)' : 'var(--gold)'}">${g}</span>` : ''}<span style="flex:1"></span><span class="dim s13" style="width:86px">${d}</span><span class="mono s12 dim" style="width:70px;text-align:right">${s || '&mdash;'}</span></div>`));
const o = '<span style="color:var(--org)">', gr = '<span style="color:var(--grn)">', di = '<span class="mute">', e = '</span>', P = `${o}orrery${e} ${di}main${e} &#10095; `;
html('w-out', [`${P}hadron url`, 'https://docs.rs/tauri/latest/tauri/', '', `${P}cargo test`, `${di}running 4 tests${e}`, ...['orbit_closes_after_one_year', 'moon_keeps_one_face', 'kepler_holds_for_every_planet', 'eclipse_lands_on_the_right_day'].map(t => `test ${t.padEnd(34, ' ')}${gr}ok${e}`), '', `test result: ${gr}ok${e}. 4 passed; 0 failed`, `${P}<span style="display:inline-block;width:9px;height:18px;background:var(--org);vertical-align:-4px"></span>`].join('\n'));
html('w-tree', [['target', '2.1 GB', 0, 0, 58, 100, '#f0905a', '#1a0b03'], ['node_modules', '1.3 GB', 60, 0, 40, 64, '#8a4a25', '#ffe6d6'], ['assets', '61 MB', 60, 67, 23, 33, '#2a2a31', '#f5f5f7'], ['', '', 85, 67, 15, 15, '#232329', '#fff'], ['', '', 85, 85, 15, 15, '#1c1c21', '#fff']].map(([n, s, x, y, w, h, bg, c]) => `<div style="position:absolute;left:${x}%;top:${y}%;width:${w}%;height:${h}%;background:${bg};color:${c};border-radius:14px;padding:13px 15px;overflow:hidden"><div class="b">${n}</div><div class="mono s12" style="opacity:.8">${s}</div></div>`));

/* research: a page of ink, and the notes it links to */
{
  const hand = (x, y, t, s = 25, c = '#f1ece6') => `<text x="${x}" y="${y}" fill="${c}" font-family="Caveat" font-weight="600" font-size="${s}">${t}</text>`, line = (d, c = '#f1ece6', w = 2.6) => `<path d="${d}" fill="none" stroke="${c}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"/>`;
  let s = Array.from({ length: 17 }, (_, j) => Array.from({ length: 23 }, (_, i) => `<circle cx="${14 + i * 20}" cy="${10 + j * 20}" r=".9" fill="#2b2b32"/>`).join('')).join('');
  s += line('M96 168c1-24 22-41 44-40 25 1 43 20 42 43-1 24-21 41-44 40-24-1-42-19-42-43', '#8fb4ff', 3) + hand(114, 178, 'Earth', 27, '#8fb4ff');
  s += line('M330 164c2-20 20-29 41-28 24 1 40 12 40 30-1 19-19 29-42 28-23-1-40-12-39-30', '#f1ece6', 3) + hand(346, 173, 'Moon', 25);
  s += line('M192 170c36-5 82-6 126-4M304 158l15 8-14 9', '#f0905a', 3) + hand(204, 152, 'pulls the bulge', 24, '#f0905a');
  s += line('M340 122c14-26 50-27 66-6M396 112l11 5 1-13') + hand(298, 84, 'spin slows down') + hand(48, 268, 'T spin = T orbit = 27.3 d', 33) + line('M46 282c80-7 170-6 262-3', '#f0905a', 3.2) + hand(48, 322, 'same face, always', 27, '#b9b9c2');
  $('r-ink').innerHTML = s;
  const n = [[220, 138, 13, 'tidal locking', 1], [112, 76, 8, 'moons'], [332, 74, 8, 'gravity'], [86, 188, 7, 'charon'], [354, 178, 9, 'orbits'], [222, 238, 8, 'orrery'], [168, 34, 5, ''], [398, 118, 5, ''], [46, 118, 5, ''], [128, 246, 5, ''], [312, 250, 5, ''], [270, 32, 5, '']], l = [[0, 1], [0, 2], [0, 3], [0, 4], [0, 5], [1, 6], [2, 7], [1, 8], [5, 9], [5, 10], [2, 11], [4, 7], [1, 3], [4, 10], [6, 11]];
  $('r-net').innerHTML = l.map(([a, b]) => `<path d="M${n[a][0]} ${n[a][1]}L${n[b][0]} ${n[b][1]}" stroke="${a ? '#33333b' : '#7b4526'}" stroke-width="2"/>`).join('') + n.map(([x, y, r, t, on]) => `<circle cx="${x}" cy="${y}" r="${r}" fill="${on ? '#f0905a' : t ? '#c9c9d0' : '#55555e'}"/>` + (t ? `<text x="${x}" y="${y + r + 18}" text-anchor="middle" fill="${on ? '#ffb27d' : '#a5a5ae'}" font-family="Figtree" font-weight="500" font-size="14">${t}</text>` : '')).join('');
}

/* connect */
html('c-tools', [['hadron_get_active_page', 'address and text', 1], ['hadron_list_tabs', 'tabs and spaces', 1], ['hadron_search_history', 'by recency'], ['hadron_search_pdfs', 'with OCR'], ['hadron_neutron_fuzzy_find', 'files'], ['hadron_open_url', 'in Hadron']].map(([n, s, on]) => `<div class="row sp" style="background:${on ? '#1f1510' : 'var(--c1)'};border-radius:13px;padding:11px 15px"><span style="${on ? 'color:var(--hot)' : ''}">${n}</span><span class="s13 dim" style="font-family:Figtree">${s}</span></div>`));
document.body.insertAdjacentHTML('beforeend', Object.entries(window.BRANDS).map(([id, b]) => `<div data-panel="t-${id}" style="width:200px;height:200px;background:#17171a;display:grid;place-items:center;color:${b.color}">${b.svg}</div>`).join(''));

/* guard */
html('g-hosts', [['pixel.adgrid.example', 'ad'], ['beacon.trackly.example', 'tracker'], ['stats.mailhost.example', 'disguised']].map(([h, k]) => `<div class="row sp" style="background:var(--c1);border-radius:11px;padding:9px 13px"><span class="soft">${h}</span><span style="color:${k === 'disguised' ? 'var(--hot)' : 'var(--mute)'}">${k}</span></div>`));
{ const p = Array.from({ length: 50 }, (_, i) => [i * 6.1, 58 - (0.25 + 0.75 * rnd()) * 46 * Math.exp(-(((i - 31) / 17) ** 2)) - 3]); $('g-wave').innerHTML = p.map(([x, y]) => `<rect x="${x}" y="${y}" width="3.4" height="${60 - y}" rx="1.7" fill="#f0905a" opacity="${0.35 + (60 - y) / 75}"/>`).join(''); }

/* iphone */
html('p-grid', [['Tidal locking', 'fieldguide.example', 1], ['The Rust Book', 'rust-lang.org'], ['Tauri', 'docs.rs'], ['Burner', 'WebRTC off', 0, 1]].map(([n, s, on, burn], i) => `<div style="border-radius:24px;background:${burn ? '#24140a' : '#141417'};height:206px;padding:14px;display:flex;flex-direction:column;${on ? 'box-shadow:0 0 0 3px var(--org)' : ''}"><div class="b" style="font-size:14.5px">${n}</div><div class="s12 ${burn ? 'org' : 'dim'}">${s}</div><div style="margin-top:auto;display:grid;gap:7px">${burn ? '<div style="height:92px;display:grid;place-items:center"><svg width="46" height="46" viewBox="0 0 24 24" fill="none" stroke="#f0905a" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"><path d="M12 3q1 4 4 6.5t3 5.5a1 1 0 0 1-14 0 5 5 0 0 1 1-3 1 1 0 0 0 5 0c0-2-1.5-3-1.5-5q0-2 2.5-4"/></svg></div>' : [92, 74, 86, 60, 78, 40].map(w => `<span style="height:8px;border-radius:9px;background:#26262c;width:${w - i * 3}%"></span>`).join('')}</div></div>`));

/* the stack */
const layer = (id, n, title, c, items) => { const el = document.querySelector(`[data-panel="${id}"]`); el.style.setProperty('--k', c); el.innerHTML = `<div class="g">${items.map(([i, t]) => `<div>${window.ICONS[i]}<b>${t}</b></div>`).join('')}</div><div class="t"><b>${title}</b><i>${n}</i></div>`; };
layer('k-1', '47 KB', 'The shell', '#ffb27d', [['panel-left', 'Tabs, rails and home'], ['layers', 'Studios load when opened'], ['gauge', 'Size checked on every merge']]);
layer('k-2', 'WKWebView', 'The web view', '#d9d9e0', [['globe', 'Your system&rsquo;s own engine'], ['moon', 'Idle tabs go to sleep'], ['shield', 'Page scripts kept apart']]);
layer('k-3', '25 MB', 'The Rust core', '#f07a3c', [['cpu', 'Ten small crates'], ['square-terminal', 'Terminal, files, VPN'], ['key-round', 'Vault and agent']]);

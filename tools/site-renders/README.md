# Site renders

The pictures on the landing page are 3D scenes built from real HTML panels, not screenshots. In a browser with WebGL2 they are live: `site/live/` loads the panels and moves them with the mouse and the scroll. The stills are what everyone else sees, and what shows until a scene has loaded. Both come out of the same engine, so they always match.

Everything in the panels is made up: the person is "Maya", the project is orrery, and the sites end in `.example` unless they are public docs. Keep it that way. Never paste in real names, paths, mail or chats.

| File | What it holds |
| --- | --- |
| `panels.html`, `panels.js` | The interface panels, and the charts and lists drawn inside them |
| `stage.html` | Draws the stills with the page's own engine |
| `render.cjs` | The Electron script that photographs the panels and writes every file |
| `../../site/live/scenes.js` | Where each panel stands, flat and apart, and the camera, per picture |

## Running it

You need Electron, ImageMagick (`magick`), and a folder whose `node_modules` has `lucide-static` and `simple-icons`:

```sh
mkdir -p /tmp/render-deps && npm install --prefix /tmp/render-deps lucide-static simple-icons
DEPS=/tmp/render-deps/node_modules npx electron tools/site-renders/render.cjs home work
```

Name the scenes to draw, or leave them out for all of them: `home`, `work`, `research`, `connect`, `guard`, `iphone`, `stack`, and `atom` for the logo on its own.

- `KEEP=1` reuses the last panel photos. Leave it out after changing `panels.html` or `panels.js`.
- `PANELS=1` stops after the panels.
- `DRAFT=1` skips the final WebP files, for checking a layout.

Panels go to `site/assets/panels`, stills to `site/assets/stills`: wide (2560 and 1280 px) and tall (for phones). `iphone` and `stack` have one shape. `home` also writes `og.jpg`, the link preview. This folder stays outside `site/` because Firebase publishes everything in there.

Firebase serves `site/assets/` as unchanging for a year. After changing panels, count up `EDITION` in `site/live/mount.js`; after changing stills, give them a new name or folder.

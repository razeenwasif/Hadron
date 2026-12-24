# Site renders

The pictures on the landing page are 3D scenes built from real HTML panels, not screenshots. Everything in them is made up: the person is "Maya", the project is orrery, and the sites end in `.example` unless they are public docs. Keep it that way. Never paste in real names, paths, mail or chats.

| File | What it holds |
| --- | --- |
| `panels.html`, `panels.js` | The interface panels, and the charts and lists drawn inside them |
| `scenes.js` | Where each panel floats, the camera and the light, per picture |
| `stage.html`, `stage.js` | The three.js stage that averages many frames for soft shadows and depth of field |
| `render.cjs` | The Electron script that photographs the panels, renders the scenes and writes the files |

## Running it

You need Electron, ImageMagick (`magick`), and a folder whose `node_modules` has `three`, `lucide-static` and `simple-icons`:

```sh
mkdir -p /tmp/render-deps && npm install --prefix /tmp/render-deps three lucide-static simple-icons
DEPS=/tmp/render-deps/node_modules SAMPLES=256 npx electron tools/site-renders/render.cjs home work
```

Name the scenes to render, or leave them out for all of them: `home`, `work`, `research`, `connect`, `guard`, `iphone`, `stack`.

- `KEEP=1` reuses the last panel photos. Leave it out after changing `panels.html` or `panels.js`.
- `DRAFT=1` skips the final WebP files, for checking a layout.
- `SAMPLES` trades speed for smoothness. 256 is what the site ships.

Each scene comes out wide (2560 and 1280 px) and tall (for phones). `iphone` and `stack` have one shape. `home` also writes `og.jpg`, the link preview. This folder stays outside `site/` because Firebase publishes everything in there.

Firebase serves `site/assets/` as unchanging for a year, so give a picture a new name when you change it.

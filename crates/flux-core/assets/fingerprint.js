/*flux-fp*/
// Fingerprint defences (BACKLOG #60, fingerprint.rs): what a page reads back
// from a canvas, WebGL or Web Audio carries a little noise, the way Brave
// "farbles" it. The noise comes from a key for this session and this site: one
// site sees the same values all session, so it keeps working, but two sites
// can't match them up, and the next session is a stranger. Nothing changes on
// screen; only what's read back.
//
// Runs in every frame before the page's own scripts, and leaves no trace a page
// could look for. CONFIG below is filled in by Rust: this session's secret,
// whether it's on, and the hosts where Shields is off (no noise there). The site
// is the top page's, from ancestorOrigins in a frame.
(function () {
  "use strict";
  const CONFIG = __FP_CONFIG__;
  const SECRET = CONFIG.secret;

  // Capture immutable intrinsics at document-start so page prototype
  // pollution cannot bypass or break farbling/toString protection.
  const nativeCall = Function.prototype.call;
  const uncurryThis = nativeCall.bind(nativeCall);
  const defineProp = Object.defineProperty;
  const fnApply = uncurryThis(Function.prototype.apply);
  const fnCall = uncurryThis(nativeCall);
  const wmHas = uncurryThis(WeakMap.prototype.has);
  const wmGet = uncurryThis(WeakMap.prototype.get);
  const wmSet = uncurryThis(WeakMap.prototype.set);
  const setHas = uncurryThis(Set.prototype.has);
  const setAdd = uncurryThis(Set.prototype.add);

  const topHost = () => {
    try {
      const anc = location.ancestorOrigins;
      const top = anc && anc.length ? anc[anc.length - 1] : location.origin;
      return new URL(top).hostname;
    } catch (_) {
      return location.hostname;
    }
  };
  // Registrable-domain isolation (#213): handle common 2-label public suffixes
  // alongside 2-label domains so subdomains cannot cross-correlate noise.
  const TWO_LABEL = new Set([
    "co.uk", "org.uk", "ac.uk", "gov.uk",
    "com.au", "net.au", "org.au", "gov.au",
    "co.jp", "co.nz", "com.br", "co.in", "com.sg", "co.kr",
  ]);
  const site = (h) => {
    const parts = (h || "").toLowerCase().split(".").filter(Boolean);
    if (parts.length <= 2) return parts.join(".");
    const tail2 = parts.slice(-2).join(".");
    return setHas(TWO_LABEL, tail2) && parts.length >= 3 ? parts.slice(-3).join(".") : tail2;
  };

  // Two-pass keyed hash mix -> mulberry32 PRNG stream.
  const hash = (s) => {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193);
      h2 = Math.imul(h2 ^ ((c + i) & 0xff), 0x85ebca6b);
    }
    return (h1 ^ (h2 >>> 13)) >>> 0;
  };
  if (!CONFIG.on || CONFIG.off.indexOf(topHost()) !== -1) return;
  const KEY = hash(SECRET + "|" + site(topHost()));
  const stream = (salt) => {
    let a = (KEY ^ salt) >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };

  // Patched functions read as native ones.
  const ours = new WeakMap();
  const patch = (proto, name, make) => {
    const orig = proto && proto[name];
    if (typeof orig !== "function") return;
    const fn = make(orig);
    wmSet(ours, fn, orig);
    defineProp(proto, name, { value: fn, writable: true, configurable: true, enumerable: false });
  };
  patch(Function.prototype, "toString", (orig) =>
    function toString() {
      return fnCall(orig, wmHas(ours, this) ? wmGet(ours, this) : this);
    },
  );

  // ── Canvas: flip the low bit of one channel in about one pixel in 50, at
  // places fixed by the key and the image's size, so the same drawing reads
  // back the same all session.
  const farble = (data, width, height) => {
    if (!data || !width || !height) return;
    const next = stream(hash(width + "x" + height));
    const pixels = width * height;
    const count = Math.max(1, Math.floor(pixels / 50));
    for (let i = 0; i < count; i++) {
      const p = Math.floor(next() * pixels) * 4;
      const c = Math.floor(next() * 3);
      if (data[p + 3] !== 0) data[p + c] ^= 1; // leave transparent pixels transparent
    }
  };
  const C2D = window.CanvasRenderingContext2D && CanvasRenderingContext2D.prototype;
  const origGetImageData = C2D && C2D.getImageData;
  patch(C2D, "getImageData", (orig) =>
    function getImageData(sx, sy, sw, sh) {
      const img = fnApply(orig, this, arguments);
      try {
        farble(img.data, img.width, img.height);
      } catch (_) {}
      return img;
    },
  );
  // toDataURL/toBlob read the canvas as a whole: farble a copy, never the
  // canvas on screen.
  const noisyCopy = (canvas) => {
    const w = canvas.width;
    const h = canvas.height;
    if (!w || !h || !origGetImageData) return null;
    const copy = document.createElement("canvas");
    copy.width = w;
    copy.height = h;
    const ctx = copy.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(canvas, 0, 0);
    const img = fnCall(origGetImageData, ctx, 0, 0, w, h);
    farble(img.data, w, h);
    ctx.putImageData(img, 0, 0);
    return copy;
  };
  const HC = window.HTMLCanvasElement && HTMLCanvasElement.prototype;
  patch(HC, "toDataURL", (orig) =>
    function toDataURL() {
      let copy = null;
      try {
        copy = noisyCopy(this);
      } catch (_) {}
      return fnApply(orig, copy || this, arguments);
    },
  );
  patch(HC, "toBlob", (orig) =>
    function toBlob() {
      let copy = null;
      try {
        copy = noisyCopy(this);
      } catch (_) {}
      return fnApply(orig, copy || this, arguments);
    },
  );
  const OC2D = window.OffscreenCanvasRenderingContext2D && OffscreenCanvasRenderingContext2D.prototype;
  patch(OC2D, "getImageData", (orig) =>
    function getImageData() {
      const img = fnApply(orig, this, arguments);
      try {
        farble(img.data, img.width, img.height);
      } catch (_) {}
      return img;
    },
  );

  // ── WebGL: what readPixels hands back, the same way.
  for (const Ctx of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
    patch(Ctx && Ctx.prototype, "readPixels", (orig) =>
      function readPixels(x, y, width, height, format, type, pixels) {
        const out = fnApply(orig, this, arguments);
        try {
          if (pixels && pixels.BYTES_PER_ELEMENT === 1) farble(pixels, width, height);
        } catch (_) {}
        return out;
      },
    );
  }

  // ── Web Audio: a rendered buffer, and an analyser's output, nudged by a few
  // parts in ten million. Once per buffer and channel, so reading twice agrees.
  const noised = new WeakMap();
  const nudge = (arr, salt) => {
    const next = stream(salt);
    for (let i = 0; i < arr.length; i += 1 + Math.floor(next() * 7)) arr[i] += (next() - 0.5) * 2e-7;
  };
  const AB = window.AudioBuffer && AudioBuffer.prototype;
  patch(AB, "getChannelData", (orig) =>
    function getChannelData(channel) {
      const data = fnApply(orig, this, arguments);
      try {
        let done = wmGet(noised, this);
        if (!done) wmSet(noised, this, (done = new Set()));
        if (!setHas(done, channel)) {
          setAdd(done, channel);
          nudge(data, hash("audio" + channel + "|" + this.length));
        }
      } catch (_) {}
      return data;
    },
  );
  patch(AB, "copyFromChannel", (orig) =>
    function copyFromChannel(destination, channel) {
      // Through getChannelData, so both agree.
      try {
        this.getChannelData(channel);
      } catch (_) {}
      return fnApply(orig, this, arguments);
    },
  );
  const AN = window.AnalyserNode && AnalyserNode.prototype;
  patch(AN, "getFloatFrequencyData", (orig) =>
    function getFloatFrequencyData(array) {
      const out = fnApply(orig, this, arguments);
      try {
        nudge(array, hash("analyser" + array.length));
      } catch (_) {}
      return out;
    },
  );

  // ── WebRTC local/Tailscale IP leak guard: strip private, CGNAT (100.64/10),
  // link-local, ULA IPv6 (fd/fc), and .local/.ts.net ICE candidates so pages
  // cannot probe your LAN or overlay network addresses.
  const isPrivateCandidate = (line) => {
    if (!line || typeof line !== "string") return false;
    if (/(?:^|\s)(?:localhost|[^ \t]*\.(?:local|ts\.net))(?:\s|$)/i.test(line)) return true;
    const m = /\b((?:\d{1,3}\.){3}\d{1,3}|(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4})\b/i.exec(line);
    if (!m) return false;
    const addr = m[1].toLowerCase();
    if (addr.includes(".")) {
      const p = addr.split(".").map(Number);
      if (p.length !== 4 || p.some((x) => x > 255)) return false;
      const [a, b] = p;
      if (a === 10 || a === 127 || a === 0) return true;
      if (a === 169 && b === 254) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 192 && b === 168) return true;
      if (a === 100 && b >= 64 && b <= 127) return true;
      return false;
    }
    return addr === "::1" || addr.startsWith("fe80:") || /^f[cd][0-9a-f]{2}:/.test(addr);
  };
  const scrubSdp = (sdp) =>
    typeof sdp === "string"
      ? sdp
          .split(/\r?\n/)
          .filter((l) => !/^a=candidate:/i.test(l) || !isPrivateCandidate(l))
          .join("\r\n")
      : sdp;
  const wrapCandEvent = (ev) => {
    const c = ev && ev.candidate;
    if (c && isPrivateCandidate(c.candidate || c.address || "")) {
      return new Event("icecandidate");
    }
    return ev;
  };
  const RTC = window.RTCPeerConnection || window.webkitRTCPeerConnection;
  if (RTC && RTC.prototype) {
    const proto = RTC.prototype;
    const oniceDesc = Object.getOwnPropertyDescriptor(proto, "onicecandidate");
    if (oniceDesc && typeof oniceDesc.set === "function") {
      defineProp(proto, "onicecandidate", {
        configurable: true,
        enumerable: oniceDesc.enumerable,
        get: oniceDesc.get,
        set(fn) {
          if (typeof fn !== "function") return fnCall(oniceDesc.set, this, fn);
          return fnCall(oniceDesc.set, this, function (ev) {
            return fnCall(fn, this, wrapCandEvent(ev));
          });
        },
      });
    }
    patch(proto, "addEventListener", (orig) =>
      function addEventListener(type, listener, opts) {
        if (type === "icecandidate" && typeof listener === "function") {
          const wrapped = function (ev) {
            return fnCall(listener, this, wrapCandEvent(ev));
          };
          return fnCall(orig, this, type, wrapped, opts);
        }
        return fnApply(orig, this, arguments);
      },
    );
    const ldDesc = Object.getOwnPropertyDescriptor(proto, "localDescription");
    if (ldDesc && typeof ldDesc.get === "function") {
      defineProp(proto, "localDescription", {
        configurable: true,
        enumerable: ldDesc.enumerable,
        get() {
          const d = fnCall(ldDesc.get, this);
          if (!d || !d.sdp) return d;
          return { type: d.type, sdp: scrubSdp(d.sdp) };
        },
      });
    }
  }
})();

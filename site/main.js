(() => {
  "use strict";

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const reduced = (() => {
    try {
      return matchMedia("(prefers-reduced-motion: reduce)").matches;
    } catch {
      return false;
    }
  })();

  // ── Split headline words for masked reveal ───────────────────────────────
  const splitWords = (root) => {
    let idx = 0;
    const walk = (node) => {
      Array.from(node.childNodes).forEach((child) => {
        if (child.nodeType === 3) {
          const parts = child.textContent.split(/(\s+)/);
          const frag = document.createDocumentFragment();
          parts.forEach((part) => {
            if (!part) return;
            if (/^\s+$/.test(part)) {
              frag.appendChild(document.createTextNode(" "));
              return;
            }
            const w = document.createElement("span");
            w.className = "hd-w";
            const inner = document.createElement("i");
            inner.style.setProperty("--i", String(idx++));
            inner.textContent = part;
            w.appendChild(inner);
            frag.appendChild(w);
          });
          child.replaceWith(frag);
        } else if (child.nodeType === 1) {
          walk(child);
        }
      });
    };
    walk(root);
  };
  $$("[data-split]").forEach((el) => {
    el.setAttribute("aria-label", el.textContent.trim());
    splitWords(el);
  });

  // ── Scroll reveal ────────────────────────────────────────────────────────
  const revealables = $$("[data-reveal], [data-split]");
  if ("IntersectionObserver" in window && !reduced) {
    const io = new IntersectionObserver(
      (entries) => {
        entries.forEach((e) => {
          if (e.isIntersecting) {
            e.target.classList.add("is-in");
            io.unobserve(e.target);
          }
        });
      },
      { threshold: 0.12, rootMargin: "0px 0px -6% 0px" },
    );
    revealables.forEach((el) => io.observe(el));
  } else {
    revealables.forEach((el) => el.classList.add("is-in"));
  }

  // ── Nav state ────────────────────────────────────────────────────────────
  const nav = $(".hd-nav");
  if (nav) {
    const onScroll = () => nav.classList.toggle("is-scrolled", window.scrollY > 24);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
  }

  // ── Pointer spotlight on cards ───────────────────────────────────────────
  if (!reduced && matchMedia("(hover: hover)").matches) {
    $$(".hd-card, .hd-stat, .hd-plan, .hd-ios-feat, .hd-arch-layer, .hd-crate, .hd-sec-stage").forEach((card) => {
      card.addEventListener(
        "pointermove",
        (e) => {
          const r = card.getBoundingClientRect();
          card.style.setProperty("--mx", `${e.clientX - r.left}px`);
          card.style.setProperty("--my", `${e.clientY - r.top}px`);
        },
        { passive: true },
      );
    });
  }

  // ── Count-up stats ───────────────────────────────────────────────────────
  $$("[data-count]").forEach((el) => {
    const target = Number(el.getAttribute("data-count"));
    if (!Number.isFinite(target)) return;
    const decimals = Number(el.getAttribute("data-decimals") || 0);
    const sup = el.querySelector("sup");
    const write = (v) => {
      const txt = v.toFixed(decimals);
      if (el.firstChild && el.firstChild.nodeType === 3) el.firstChild.textContent = txt;
      else el.insertBefore(document.createTextNode(txt), sup || null);
    };
    if (reduced) return write(target);
    write(0);
    const run = () => {
      const start = performance.now();
      const dur = 1500;
      const tick = (now) => {
        const t = Math.min(1, (now - start) / dur);
        const eased = 1 - Math.pow(1 - t, 4);
        write(target * eased);
        if (t < 1) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    };
    if ("IntersectionObserver" in window) {
      const io = new IntersectionObserver((entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          io.disconnect();
          run();
        }
      });
      io.observe(el);
    } else {
      write(target);
    }
  });

  // ── Warm aurora (WebGL with 2D fallback) ─────────────────────────────────
  const initAurora = (canvas) => {
    if (!canvas) return;
    let gl = null;
    try {
      gl = canvas.getContext("webgl", { alpha: false, antialias: false, powerPreference: "low-power" });
    } catch {
      gl = null;
    }

    const fallback = () => {
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      const draw = () => {
        const w = (canvas.width = canvas.clientWidth);
        const h = (canvas.height = canvas.clientHeight);
        ctx.fillStyle = "#000";
        ctx.fillRect(0, 0, w, h);
        const g1 = ctx.createRadialGradient(w * 0.34, h * 0.98, 10, w * 0.34, h * 0.98, h * 0.7);
        g1.addColorStop(0, "rgba(229,98,43,.42)");
        g1.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = g1;
        ctx.fillRect(0, 0, w, h);
        const g2 = ctx.createRadialGradient(w * 0.68, h * 0.98, 10, w * 0.68, h * 0.98, h * 0.62);
        g2.addColorStop(0, "rgba(255,178,125,.3)");
        g2.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = g2;
        ctx.fillRect(0, 0, w, h);
        canvas.classList.add("is-ready");
      };
      draw();
      window.addEventListener("resize", draw);
    };

    if (!gl) return fallback();

    const compile = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      return gl.getShaderParameter(s, gl.COMPILE_STATUS) ? s : null;
    };
    const vs = compile(gl.VERTEX_SHADER, "attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}");
    // A ringless gas giant rising under the headline, drawn as warm ordered-dither dots like Hadron's own
    // home screen: lit from above and behind (the light leans toward the cursor), bands drifting, a thin
    // atmosphere and a few dither stars. Everything is in canvas pixels, y measured from the top.
    const fs = compile(
      gl.FRAGMENT_SHADER,
      `precision highp float;
uniform vec2 uRes;uniform vec2 uMouse;uniform float uTime;uniform float uLimb;uniform float uRad;uniform float uCell;
float h(vec2 p){vec3 q=fract(vec3(p.xyx)*.1031);q+=dot(q,q.yzx+33.33);return fract((q.x+q.y)*q.z);}
float n(vec2 p){vec2 i=floor(p),f=fract(p);vec2 u=f*f*(3.-2.*f);
  return mix(mix(h(i),h(i+vec2(1,0)),u.x),mix(h(i+vec2(0,1)),h(i+vec2(1,1)),u.x),u.y);}
float fbm(vec2 p){float v=0.,a=.5;for(int i=0;i<3;i++){v+=a*n(p);p=p*2.03+vec2(1.7,9.2);a*=.5;}return v;}
float b2(vec2 a){a=floor(a);return fract(a.x/2.+a.y*a.y*.75);}
float b4(vec2 a){return b2(.5*a)*.25+b2(a);}
float b8(vec2 a){return b4(.5*a)*.25+b2(a);}
void main(){
  vec2 fr=vec2(gl_FragCoord.x,uRes.y-gl_FragCoord.y);
  vec2 cell=floor(fr/uCell);
  vec2 cc=(cell+.5)*uCell;
  vec2 m=uMouse-.5;
  vec2 C=vec2(uRes.x*.5+m.x*uRes.x*.03,uLimb+uRad);
  vec3 L=normalize(vec3(m.x*1.3+.12,.92,-.34));
  vec3 cLo=vec3(.62,.2,.05),cMid=vec3(.96,.45,.18),cHi=vec3(1.,.8,.6);
  float v=0.,soft=0.;vec3 tint=cMid;
  vec2 d=(cc-C)/uRad;float r=length(d);
  if(r<1.){
    vec3 N=vec3(d.x,-d.y,sqrt(1.-r*r));
    float lit=max(dot(N,L),0.);
    float ct=cos(1.05),st=sin(1.05);
    vec3 P=vec3(N.x,N.y*ct-N.z*st,N.y*st+N.z*ct);
    float lat=P.y,lon=atan(P.x,P.z)+uTime*.012;
    float sw=fbm(vec2(lon*4.,lat*7.)+vec2(uTime*.03,0.));
    float bands=.5+.5*sin(lat*34.+sw*3.4);
    float storm=fbm(vec2(lon*9.-uTime*.05,lat*26.));
    float alb=.22+.62*smoothstep(.25,.85,bands)+.35*(storm-.45);
    v=lit*alb*1.3+pow(1.-N.z,6.)*lit*.55;
    tint=mix(cLo,mix(cMid,cHi,smoothstep(.5,.95,bands)),smoothstep(.0,.5,v));
  }else{
    float alt=(r-1.)*uRad;
    vec2 dn=d/r;
    float f=max(dot(vec3(dn.x,-dn.y,0.),L)+.2,0.);
    float atm=exp(-alt/(uCell*4.5))*f;
    v=atm*.9;
    tint=mix(cMid,cHi,clamp(atm*1.2,0.,1.));
    float s=h(cell+17.);
    float tw=.55+.45*sin(uTime*(.5+s*1.6)+s*60.);
    float sky=smoothstep(uCell*10.,uCell*40.,alt)*mix(.35,1.,smoothstep(.12,.42,abs(fr.x/uRes.x-.5)));
    if(s>.9968){v=max(v,tw*(.3+.5*fract(s*977.))*sky);tint=mix(tint,cHi,.5);}
  }
  vec2 pd=(fr-C)/uRad;float pr=length(pd);
  if(pr>=1.){
    vec2 pn=pd/pr;
    float pf=max(dot(vec3(pn.x,-pn.y,0.),L)+.2,0.);
    float pa=(pr-1.)*uRad;
    soft=exp(-pa/(uRad*.05))*pf*.22+exp(-pa/1.6)*pf*.55;
  }else{
    vec3 Np=vec3(pd.x,-pd.y,sqrt(1.-pr*pr));
    soft=max(dot(Np,L),0.)*.06;
  }
  float on=step(b8(cell)+.02,v);
  vec2 lp=(fr-cc)/uCell;
  float dotm=smoothstep(.4,.28,length(lp));
  vec3 col=tint*on*dotm*(.55+.45*clamp(v,0.,1.));
  col+=vec3(.95,.42,.15)*soft;
  col=col/(1.+col*.25);
  gl_FragColor=vec4(clamp(col,0.,1.),1.);
}`,
    );
    const prog = vs && fs ? gl.createProgram() : null;
    if (!prog) return fallback();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return fallback();
    gl.useProgram(prog);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, "p");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const uRes = gl.getUniformLocation(prog, "uRes");
    const uMouse = gl.getUniformLocation(prog, "uMouse");
    const uTime = gl.getUniformLocation(prog, "uTime");
    const uLimb = gl.getUniformLocation(prog, "uLimb");
    const uRad = gl.getUniformLocation(prog, "uRad");
    const uCell = gl.getUniformLocation(prog, "uCell");

    let tx = 0.5,
      ty = 0.5,
      cx = 0.5,
      cy = 0.5,
      time = 0,
      last = performance.now(),
      raf = 0,
      visible = true;

    // Where the planet's rim sits: in the gap between the meta strip and the showcase, but always inside
    // the first screen. The canvas only reaches a little past the rim; the showcase covers the rest.
    const hero = canvas.parentElement;
    const meta = $(".hd-meta-strip", hero);
    const show = $(".hd-showcase-wrap", hero);
    const topIn = (el) => {
      let y = 0;
      for (let e = el; e && e !== hero; e = e.offsetParent) y += e.offsetTop;
      return y;
    };
    let dpr = 1,
      lastW = -1,
      vh = 0,
      limb = 0,
      rad = 0,
      cell = 5;
    const resize = () => {
      dpr = Math.min(1.5, window.devicePixelRatio || 1);
      const vw = hero.clientWidth;
      // phones change innerHeight as the URL bar hides; only re-read it when the width changes
      if (vw !== lastW) {
        lastW = vw;
        vh = window.innerHeight;
      }
      const mb = meta ? topIn(meta) + meta.offsetHeight : vh * 0.8;
      const sb = show ? topIn(show) : mb + 120;
      limb = Math.min(mb + (sb - mb) * 0.55, vh - 64);
      canvas.style.height = `${Math.round(limb + Math.max(460, vh * 0.55))}px`;
      rad = Math.max(vw * 1.15, 980);
      cell = vw < 600 ? 4 : 5;
      const w = Math.max(1, Math.floor(canvas.clientWidth * dpr));
      const h = Math.max(1, Math.floor(canvas.clientHeight * dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      gl.viewport(0, 0, canvas.width, canvas.height);
      if (!raf) raf = requestAnimationFrame(frame);
    };

    const frame = (now) => {
      if (!visible) {
        raf = 0;
        return;
      }
      const dt = Math.min(0.05, Math.max(0.001, (now - last) / 1000));
      last = now;
      if (!reduced) time += dt;
      cx += (tx - cx) * Math.min(1, dt * 4);
      cy += (ty - cy) * Math.min(1, dt * 4);
      gl.uniform2f(uRes, canvas.width, canvas.height);
      gl.uniform2f(uMouse, cx, 1 - cy);
      gl.uniform1f(uTime, time + 40);
      gl.uniform1f(uLimb, limb * dpr);
      gl.uniform1f(uRad, rad * dpr);
      gl.uniform1f(uCell, Math.round(cell * dpr));
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      canvas.classList.add("is-ready");
      raf = reduced ? 0 : requestAnimationFrame(frame);
    };

    resize();
    window.addEventListener("resize", resize);
    window.addEventListener(
      "pointermove",
      (e) => {
        const r = canvas.getBoundingClientRect();
        if (!r.width || !r.height) return;
        tx = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
        ty = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height));
      },
      { passive: true },
    );
    if ("IntersectionObserver" in window) {
      new IntersectionObserver((entries) => {
        visible = entries.some((e) => e.isIntersecting);
        if (visible && !raf) {
          last = performance.now();
          raf = requestAnimationFrame(frame);
        }
      }).observe(canvas);
    }
    canvas.addEventListener("webglcontextlost", (e) => {
      e.preventDefault();
      visible = false;
    });
    if (!raf) raf = requestAnimationFrame(frame);
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(resize);
    window.addEventListener("load", resize);
  };
  initAurora($("#hdAurora"));

  // ── Live feature cards ───────────────────────────────────────────────────
  // Each mock plays a short loop while it is on screen and stops when it leaves. With reduced motion (or no
  // IntersectionObserver) nothing runs and the static markup stays as written.
  const STOP = {};
  const live = (el, run) => {
    if (!el || reduced || !("IntersectionObserver" in window)) return;
    let gen = 0,
      on = false;
    const start = async () => {
      const my = ++gen;
      const wait = (ms) =>
        new Promise((res, rej) => setTimeout(() => (my === gen && on ? res() : rej(STOP)), ms));
      el.classList.add("is-live");
      try {
        for (;;) await run(wait);
      } catch (e) {
        if (e !== STOP) console.error(e);
      }
    };
    new IntersectionObserver(
      (entries) => {
        const vis = entries[entries.length - 1].isIntersecting;
        if (vis && !on) {
          on = true;
          start();
        } else if (!vis && on) {
          on = false;
          gen++;
        }
      },
      { threshold: 0.3 },
    ).observe(el);
  };
  const jitter = (a, b) => a + Math.random() * (b - a);
  const el = (tag, cls, html) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (html != null) e.innerHTML = html;
    return e;
  };
  const typeInto = async (node, text, wait, lo = 45, hi = 95) => {
    for (const ch of text) {
      node.textContent += ch;
      await wait(jitter(lo, hi));
    }
  };

  // Tachyon: the crate's real test run.
  live($('[data-live="term"]'), async (wait) => {
    const term = $('[data-live="term"]');
    const tests = [
      "lists_and_sorts_entries_preserving_dirs_first",
      "fuzzy_search_finds_nested_files_with_positions",
      "parses_git_porcelain_v2_and_subdir_status",
      "storage_lens_flags_heavy_caches_and_sorts_largest_first",
      "preview_detects_markdown_code_and_zero_copy_tensors",
      "preview_mkdir_rename_undo_and_archive_roundtrip",
      "copy_items_deduplicates_when_pasting_into_same_directory",
      "move_items_rejects_self_or_descendant_drop",
      "converts_images_in_parallel_and_resizes",
      "converts_structured_data_csv_json_toml_yaml_md_html",
      "smart_shrink_and_archive_compression_reduce_size",
    ];
    const line = (html) => {
      const p = el("p", "is-new", html);
      term.append(p);
      while (term.scrollHeight > term.clientHeight + 2 && term.children.length > 1) term.firstElementChild.remove();
      return p;
    };
    const prompt = () => {
      const p = line('<b>~/hadron</b> <u>main</u> ❯ <span class="cmd"></span><span class="hd-cur"></span>');
      return $(".cmd", p);
    };
    term.textContent = "";
    const cmd = prompt();
    await wait(700);
    await typeInto(cmd, "cargo test -p flux-neutron", wait);
    await wait(380);
    $(".hd-cur", term).remove();
    line("running 11 tests");
    await wait(320);
    for (const t of tests) {
      line(`<span class="ok">test</span><span class="nm">${t}</span><span>... <span class="ok">ok</span></span>`).classList.add("t");
      await wait(jitter(110, 260));
    }
    await wait(200);
    line('test result: <span class="ok">ok</span>. 11 passed; 0 failed; 0 ignored');
    await wait(260);
    prompt();
    await wait(3600);
  });

  // Neutron: walk the selection down the list, then let the Storage Lens measure.
  {
    const viz = $('[data-live="files"]');
    live(viz, async (wait) => {
      const rows = $$(".hd-file", viz);
      const bars = $$(".hd-bar i", viz);
      const sizes = $$(".hd-lens-row span:last-child", viz);
      const finals = sizes.map((s) => s.dataset.v || (s.dataset.v = s.textContent));
      bars.forEach((b) => {
        b.style.transition = "none";
        b.style.transform = "scaleX(0)";
      });
      sizes.forEach((s) => (s.textContent = "—"));
      rows.forEach((r, k) => r.classList.toggle("is-sel", k === 0));
      await wait(500);
      void viz.offsetWidth;
      for (let k = 0; k < bars.length; k++) {
        bars[k].style.transition = "transform 1.3s cubic-bezier(.16,1,.3,1)";
        bars[k].style.transform = "none";
        const [num, unit] = finals[k].split(" ");
        const target = parseFloat(num);
        const dec = num.includes(".") ? 1 : 0;
        for (let f = 1; f <= 12; f++) {
          const e = 1 - Math.pow(1 - f / 12, 3);
          sizes[k].textContent = `${(target * e).toFixed(dec)} ${unit}`;
          await wait(45);
        }
      }
      for (const i of [1, 2, 1, 0]) {
        await wait(1100);
        rows.forEach((r, k) => r.classList.toggle("is-sel", k === i));
      }
      await wait(1600);
    });
  }

  // Trail: visits arrive, dwell time counts, the note gets saved.
  {
    const trail = $('[data-live="trail"]');
    live(trail, async (wait) => {
      const ps = $$("p", trail);
      const spec = ps.map((p) => {
        const sp = $("span", p);
        if (!p.dataset.on) {
          p.dataset.on = p.classList.contains("is-on") ? "1" : "";
          p.dataset.v = sp.textContent;
        }
        return { p, sp, on: !!p.dataset.on, v: p.dataset.v };
      });
      ps.forEach((p) => p.classList.remove("is-shown", "is-on", "is-flash"));
      await wait(500);
      for (const { p, sp, on, v } of spec) {
        const mins = parseInt(v, 10);
        p.classList.add("is-shown");
        if (Number.isNaN(mins)) {
          sp.textContent = "saving…";
          p.classList.add("is-on");
          await wait(700);
          sp.textContent = v;
          p.classList.add("is-flash");
        } else {
          if (on) p.classList.add("is-on");
          for (let m = 0; m <= mins; m++) {
            sp.textContent = `${m}m`;
            await wait(on ? 170 : 120);
          }
        }
        await wait(380);
      }
      await wait(3000);
      ps.forEach((p) => p.classList.remove("is-shown"));
      await wait(500);
    });
  }

  // Shields: requests get blocked as the page loads.
  {
    const viz = $('[data-live="shield"]');
    live(viz, async (wait) => {
      const num = $(".hd-shield strong", viz).firstChild;
      const feed = $(".hd-shield-feed", viz);
      const chips = $$(".hd-chips span", viz);
      const hits = [
        ["doubleclick.net", "ad"],
        ["google-analytics.com", "tr"],
        ["connect.facebook.net", "tr"],
        ["googlesyndication.com", "ad"],
        ["hotjar.com", "tr"],
        ["segment.io", "tr"],
        ["stats.example.com", "cname"],
        ["amazon-adsystem.com", "ad"],
        ["bat.bing.com", "tr"],
        ["clarity.ms", "tr"],
        ["criteo.com", "ad"],
        ["mixpanel.com", "tr"],
        ["scorecardresearch.com", "tr"],
        ["taboola.com", "ad"],
        ["snap.licdn.com", "tr"],
        ["adservice.google.com", "ad"],
        ["heapanalytics.com", "tr"],
      ];
      let tr = 0,
        ad = 0;
      num.nodeValue = "0";
      feed.textContent = "";
      chips[0].textContent = "trackers 0";
      chips[1].textContent = "ads 0";
      chips[2].classList.remove("is-hot");
      await wait(700);
      for (let i = 0; i < hits.length; i++) {
        const [host, kind] = hits[i];
        if (kind === "ad") ad++;
        else tr++;
        num.nodeValue = String(i + 1);
        feed.textContent = `✕ ${host}`;
        feed.classList.remove("is-tick");
        void feed.offsetWidth;
        feed.classList.add("is-tick");
        chips[0].textContent = `trackers ${tr}`;
        chips[1].textContent = `ads ${ad}`;
        chips[0].classList.toggle("is-hot", kind !== "ad");
        chips[1].classList.toggle("is-hot", kind === "ad");
        chips[2].classList.toggle("is-hot", kind === "cname");
        await wait(kind === "cname" ? 900 : jitter(160, 380));
      }
      chips[1].classList.remove("is-hot");
      chips[0].classList.add("is-hot");
      await wait(3400);
    });
  }

  // AI: the answer streams in and each citation lights its source.
  {
    const viz = $('[data-live="ai"]');
    live(viz, async (wait) => {
      const ans = $(".hd-answer", viz);
      const [srcs, models] = $$(".hd-chips", viz);
      const src = $$("span", srcs);
      const mods = $$("span", models);
      const parts = ans.dataset.parts
        ? JSON.parse(ans.dataset.parts)
        : JSON.parse((ans.dataset.parts = JSON.stringify(ans.innerHTML.split(/<sup>\d<\/sup>/).filter(Boolean))));
      const mi = (Number(viz.dataset.m || 0) + 1) % mods.length;
      viz.dataset.m = String(mi);
      mods.forEach((m, k) => m.classList.toggle("is-hot", k === mi));
      src.forEach((s) => s.classList.remove("is-hot"));
      ans.textContent = "";
      const cur = el("span", "hd-cur");
      ans.append(cur);
      await wait(600);
      for (let k = 0; k < parts.length; k++) {
        const t = document.createTextNode(k ? " " : "");
        ans.insertBefore(t, cur);
        for (const w of parts[k].trim().split(" ")) {
          t.nodeValue += (t.nodeValue && !t.nodeValue.endsWith(" ") ? " " : "") + w;
          await wait(jitter(55, 120));
        }
        const sup = el("sup", "is-new", String(k + 1));
        ans.insertBefore(sup, cur);
        src.forEach((s, j) => s.classList.toggle("is-hot", j === k));
        await wait(650);
      }
      cur.remove();
      src.forEach((s) => s.classList.add("is-hot"));
      await wait(3600);
    });
  }

  // Quick search: type, filter, arrow down, switch.
  {
    const pal = $('[data-live="palette"]');
    live(pal, async (wait) => {
      const input = $(".hd-palette-in", pal);
      let q = $(".q", input);
      if (!q) {
        [...input.childNodes].forEach((n) => n.nodeType === 3 && n.remove());
        q = el("span", "q");
        input.append(q, el("span", "hd-cur"));
        pal.style.minHeight = `${pal.offsetHeight}px`;
      }
      const rows = $$(".hd-pal-row", pal);
      const show = () => {
        const s = q.textContent.toLowerCase();
        const vis = rows.filter((r) => r.dataset.k.includes(s));
        rows.forEach((r) => r.classList.toggle("is-out", !vis.includes(r)));
        return vis;
      };
      const select = (r) => rows.forEach((x) => x.classList.toggle("is-sel", x === r));
      const go = async (r) => {
        r.classList.add("is-go");
        await wait(650);
        r.classList.remove("is-go");
      };
      const typeQ = async (text) => {
        for (const ch of text) {
          q.textContent += ch;
          select(show()[0]);
          await wait(jitter(90, 160));
        }
      };
      const clear = async () => {
        while (q.textContent) {
          q.textContent = q.textContent.slice(0, -1);
          show();
          await wait(45);
        }
        select(rows[0]);
      };
      q.textContent = "";
      show();
      select(rows[0]);
      await wait(1100);
      await typeQ("rust");
      await wait(700);
      select(show()[1]);
      await wait(700);
      await go(show()[1]);
      await wait(500);
      await clear();
      await wait(800);
      await typeQ("mail");
      await wait(700);
      await go(show()[0]);
      await wait(900);
      await clear();
      await wait(1200);
    });
  }

  // Spaces: switch spaces; each keeps its own tabs and sign-in.
  {
    const viz = $('[data-live="spaces"]');
    live(viz, async (wait) => {
      const [seg, auth] = $$(".hd-seg", viz);
      const opts = $$("span", seg);
      const ins = $$("span", auth);
      const tabs = $(".hd-space-tabs", viz);
      let pill = $(".hd-seg-pill", seg);
      if (!pill) {
        pill = el("i", "hd-seg-pill");
        seg.prepend(pill);
      }
      const spaces = [
        { tabs: ["Inbox", "YouTube", "Photos"], signed: 0 },
        { tabs: ["GitLab", "Calendar", "Docs"], signed: 0 },
        { tabs: ["arXiv", "Scholar", "Wikipedia"], signed: 1 },
      ];
      for (let i = 0; i < spaces.length; i++) {
        opts.forEach((o, k) => o.classList.toggle("is-on", k === i));
        pill.style.width = `${opts[i].offsetWidth}px`;
        pill.style.transform = `translateX(${opts[i].offsetLeft - 4}px)`;
        ins.forEach((o, k) => o.classList.toggle("is-on-w", k === spaces[i].signed));
        tabs.classList.add("is-swap");
        await wait(220);
        tabs.innerHTML = spaces[i].tabs.map((t) => `<span>${t}</span>`).join("");
        tabs.classList.remove("is-swap");
        await wait(2000);
      }
    });
  }

  // Vault: fill from the bar, then the password lands dot by dot.
  {
    const viz = $('[data-live="vault"]');
    live(viz, async (wait) => {
      const [top, bottom] = $$(".hd-chips", viz);
      const [fill, acct, pass] = $$("span", top);
      const feats = $$("span", bottom);
      fill.classList.remove("is-press");
      acct.classList.remove("is-hot");
      pass.textContent = "password";
      pass.classList.add("is-empty");
      feats.forEach((f) => f.classList.remove("is-hot"));
      await wait(1000);
      fill.classList.add("is-press");
      await wait(420);
      fill.classList.remove("is-press");
      acct.classList.add("is-hot");
      await wait(380);
      pass.classList.remove("is-empty");
      pass.textContent = "";
      for (let i = 0; i < 10; i++) {
        pass.textContent += "•";
        await wait(38);
      }
      await wait(200);
      pass.textContent += " ✓";
      for (const f of feats) {
        f.classList.add("is-hot");
        await wait(500);
        f.classList.remove("is-hot");
      }
      await wait(1600);
    });
  }

  // ── Showcase tabs + lightbox ─────────────────────────────────────────────
  const shots = [
    {
      title: "Home & Rails",
      src: "./assets/hadron-home.webp",
      full: "./assets/hadron-home.png",
      alt: "Hadron Home with a live clock, search, Mailbox, Open tabs and Scratchpad widgets beside the vertical tab rail",
      caption: "Stratus Graphite home · vertical rails · live widgets · warm dither",
    },
    {
      title: "Neutron Files",
      src: "./assets/hadron-files.webp",
      full: "./assets/hadron-files.png",
      alt: "Hadron Neutron file explorer in pitch-black styling with list view and inspector",
      caption: "Neutron explorer · List, Grid & Miller columns · Git status · Storage Lens · Inspector",
    },
  ];
  const tabsEl = $("#hdTabs");
  const shotImg = $("#hdShotImg");
  const shotCaption = $("#hdShotCaption");
  let shotIdx = 0;

  const setShot = (i, { swap = true } = {}) => {
    shotIdx = (i + shots.length) % shots.length;
    const s = shots[shotIdx];
    $$(".hd-tab", tabsEl || document).forEach((t, n) => {
      t.classList.toggle("is-active", n === shotIdx);
      t.setAttribute("aria-selected", String(n === shotIdx));
    });
    if (shotImg) {
      const apply = () => {
        shotImg.src = s.src;
        shotImg.alt = s.alt;
        shotImg.classList.remove("is-swapping");
      };
      if (swap && !reduced) {
        shotImg.classList.add("is-swapping");
        setTimeout(apply, 220);
      } else {
        apply();
      }
    }
    if (shotCaption) shotCaption.textContent = s.caption;
  };

  if (tabsEl) {
    tabsEl.innerHTML = shots
      .map(
        (s, n) =>
          `<button class="hd-tab${n === 0 ? " is-active" : ""}" type="button" role="tab" aria-selected="${n === 0}">${s.title}</button>`,
      )
      .join("");
    $$(".hd-tab", tabsEl).forEach((t, n) => t.addEventListener("click", () => setShot(n)));
    $("#hdPrev")?.addEventListener("click", () => setShot(shotIdx - 1));
    $("#hdNext")?.addEventListener("click", () => setShot(shotIdx + 1));
  }

  // Subtle parallax tilt on the showcase frame
  const showcase = $(".hd-showcase");
  if (showcase && !reduced) {
    const onScroll = () => {
      const r = showcase.getBoundingClientRect();
      const vh = window.innerHeight;
      const p = Math.min(1, Math.max(0, (vh - r.top) / (vh + r.height)));
      const scale = 0.965 + Math.min(1, p * 1.6) * 0.035;
      showcase.style.transform = `scale(${scale.toFixed(4)})`;
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
  }

  // Lightbox
  const lb = $("#hdLightbox");
  if (lb && typeof lb.showModal === "function") {
    const lbImg = $("#hdLbImg");
    const lbTitle = $("#hdLbTitle");
    const lbTag = $("#hdLbTag");
    const lbCap = $("#hdLbCaption");
    let lbIdx = 0;
    const paint = () => {
      const s = shots[lbIdx];
      lbImg.src = s.full;
      lbImg.alt = s.alt;
      lbTitle.textContent = s.title;
      lbTag.textContent = `${lbIdx + 1} / ${shots.length}`;
      lbCap.textContent = s.caption;
    };
    const open = (i) => {
      lbIdx = (i + shots.length) % shots.length;
      paint();
      if (!lb.open) lb.showModal();
    };
    $$("[data-lightbox]").forEach((btn) =>
      btn.addEventListener("click", () => {
        const key = btn.getAttribute("data-lightbox");
        open(key === "current" ? shotIdx : Math.max(0, shots.findIndex((s) => s.title.toLowerCase().includes(key))));
      }),
    );
    $("#hdLbPrev")?.addEventListener("click", () => open(lbIdx - 1));
    $("#hdLbNext")?.addEventListener("click", () => open(lbIdx + 1));
    $("#hdLbClose")?.addEventListener("click", () => lb.close());
    lb.addEventListener("click", (e) => {
      if (e.target === lb) lb.close();
    });
    lb.addEventListener("keydown", (e) => {
      if (e.key === "ArrowLeft") open(lbIdx - 1);
      if (e.key === "ArrowRight") open(lbIdx + 1);
    });
  }

  // ── Copy buttons ─────────────────────────────────────────────────────────
  $$("[data-copy]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const text = btn.getAttribute("data-copy").replace(/\\n/g, "\n");
      const label = btn.textContent;
      try {
        await navigator.clipboard.writeText(text);
        btn.textContent = "Copied";
        btn.classList.add("is-copied");
        setTimeout(() => {
          btn.textContent = label;
          btn.classList.remove("is-copied");
        }, 1800);
      } catch {
        btn.textContent = "Select text";
      }
    });
  });

  // ── Billing toggle (pricing) ─────────────────────────────────────────────
  const toggle = $("#hdBilling");
  if (toggle) {
    const apply = (mode) => {
      $$("button", toggle).forEach((b) => {
        const on = b.dataset.mode === mode;
        b.classList.toggle("is-on", on);
        b.setAttribute("aria-pressed", String(on));
      });
      $$("[data-m]").forEach((el) => {
        const v = mode === "annual" ? el.dataset.a : el.dataset.m;
        if (v !== undefined) el.textContent = v;
      });
    };
    $$("button", toggle).forEach((b) => b.addEventListener("click", () => apply(b.dataset.mode)));
    apply("annual");
  }

  // ── 1-Year Free Launch Pass claim (pricing) ───────────────────────────────
  const claimForm = $("#hdFreeYearForm");
  if (claimForm) {
    const emailInput = $("#hdFreeYearEmail");
    const submitBtn = $("#hdFreeYearBtn");
    const statusEl = $("#hdFreeYearStatus");
    const tokenWrap = $("#hdFreeYearTokenWrap");
    const tokenPreview = $("#hdFreeYearTokenPreview");
    const copyBtn = $("#hdFreeYearCopyBtn");
    let issuedToken = "";

    if (copyBtn) {
      copyBtn.addEventListener("click", async () => {
        if (!issuedToken) return;
        try {
          await navigator.clipboard.writeText(issuedToken);
          copyBtn.textContent = "Copied!";
          setTimeout(() => {
            copyBtn.textContent = "Copy Key for Hadron Settings";
          }, 2000);
        } catch {
          copyBtn.textContent = "Select key above";
        }
      });
    }

    claimForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const email = String(emailInput?.value || "").trim();
      if (!email || !email.includes("@")) {
        if (statusEl) {
          statusEl.textContent = "Enter a valid email address.";
          statusEl.classList.add("is-error");
        }
        return;
      }
      if (submitBtn) submitBtn.disabled = true;
      if (statusEl) {
        statusEl.textContent = "Minting your 365-day Ed25519 entitlement key…";
        statusEl.classList.remove("is-error");
      }
      try {
        const resp = await fetch("/api/v1/promo/claim-free-year", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email }),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.token) {
          throw new Error(data.error || `Request failed (${resp.status})`);
        }
        issuedToken = data.token;
        const expText = data.expires_at
          ? new Date(data.expires_at * 1000).toLocaleDateString("en-US", {
              month: "short",
              day: "numeric",
              year: "numeric",
            })
          : "1 year";
        if (statusEl) {
          statusEl.textContent = data.already_claimed
            ? `Pass already active for ${email} (valid until ${expText}).`
            : `1-Year Free Pass issued (valid until ${expText})! Paste into Hadron → Settings → Hadron+:`;
        }
        if (tokenPreview) {
          const parts = issuedToken.split(".");
          tokenPreview.textContent =
            parts.length === 3
              ? `${parts[0]}.${parts[1].slice(0, 14)}…${parts[1].slice(-8)}.${parts[2].slice(0, 10)}…`
              : issuedToken;
        }
        if (tokenWrap) tokenWrap.style.display = "flex";
      } catch (err) {
        if (statusEl) {
          statusEl.textContent = err instanceof Error ? err.message : "Could not claim free pass.";
          statusEl.classList.add("is-error");
        }
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });
  }

  // ── Live GitHub release hydration ────────────────────────────────────────
  const hasReleaseSlots = $("[data-rel]");
  if (hasReleaseSlots) {
    fetch("https://api.github.com/repos/razeenwasif/Hadron/releases/latest", {
      headers: { Accept: "application/vnd.github+json" },
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((rel) => {
        if (!rel || !rel.tag_name) return;
        const set = (name, text) => $$(`[data-rel="${name}"]`).forEach((el) => (el.textContent = text));
        set("tag", rel.tag_name);
        if (rel.html_url) $$('[data-rel="link"]').forEach((a) => (a.href = rel.html_url));
        const asset = Array.isArray(rel.assets)
          ? rel.assets.find((a) => a.name && /\.(dmg|tar\.gz)$/.test(a.name)) || rel.assets[0]
          : null;
        if (asset) {
          set("asset", asset.name);
          if (typeof asset.size === "number") {
            const mb = `${(asset.size / (1024 * 1024)).toFixed(0)} MB`;
            set("size", mb);
          }
          if (asset.browser_download_url) {
            $$('[data-rel="download"]').forEach((a) => (a.href = asset.browser_download_url));
          }
        }
        if (rel.published_at) {
          const d = new Date(rel.published_at);
          if (!Number.isNaN(d.getTime())) {
            set("date", d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }));
          }
        }
      })
      .catch(() => {
        /* keep static fallback */
      });
  }

  // ── Built-in VPN Switcher ────────────────────────────────────────────────
  const vpnSwitch = $("#hdVpnSwitch");
  if (vpnSwitch) {
    const profiles = {
      warp: {
        profile: "Cloudflare WARP · Anonymous",
        endpoint: "engage.cloudflareclient.com:2408",
        dns: "1.1.1.1 (no DNS leak)",
        rx: "14.8 MB rx · 1.9 MB tx",
      },
      wg: {
        profile: "Imported .conf · NL-FREE-1",
        endpoint: "nl-free-01.protonvpn.net:51820",
        dns: "10.2.0.1 (in-tunnel)",
        rx: "28.4 MB rx · 3.6 MB tx",
      },
    };
    const pEl = $("#hdVpnProfile");
    const eEl = $("#hdVpnEndpoint");
    const dEl = $("#hdVpnDns");
    const rEl = $("#hdVpnRx");
    $$("button", vpnSwitch).forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.vpn;
        const cfg = profiles[key];
        if (!cfg) return;
        $$("button", vpnSwitch).forEach((b) => {
          const on = b === btn;
          b.classList.toggle("is-on", on);
          b.setAttribute("aria-selected", String(on));
        });
        if (pEl) pEl.textContent = cfg.profile;
        if (eEl) eEl.textContent = cfg.endpoint;
        if (dEl) dEl.textContent = cfg.dns;
        if (rEl) rEl.textContent = cfg.rx;
      });
    });
  }

  // ── AI Security Sentinel Scenario Switcher ───────────────────────────────
  const sentinelTabs = $("#hdSentinelTabs");
  if (sentinelTabs) {
    const scenarios = {
      oauth: {
        badge: "OAUTH CONSENT GUARD · CHROME LAYER",
        title: "Broad mailbox scope requested on verified OAuth host",
        detail:
          "Real accounts.google.com screen, suspicious scope mix (mail.modify + drive.readonly). Flagged locally before you approve.",
        layer: "Check: scope_analyzer + local Gemma verdict",
        audit: "sealed log: aes256 · tab#14 · confirm=required",
        tier: "commit",
      },
      injection: {
        badge: "HARDENED AGENCY · UNTRUSTED_CONTENT FENCE",
        title: "Hidden page directive attempted tool execution",
        detail:
          "Page text instructed the agent to read another open bank tab. Blocked by the Read != Act capability gate and per-tab scoping.",
        layer: "Check: agent_firewall + cross-tab scope lock",
        audit: "sealed log: aes256 · tab#09 · blocked=exec",
        tier: "blocked",
      },
      lookalike: {
        badge: "PHISHING GUARD · RENDERED VIEW CHECK",
        title: "Unknown domain impersonates your Vault login",
        detail:
          "Matched visual layout and homograph similarity against a saved Vault origin. Local warning shown cleanly above the webview.",
        layer: "Check: homograph_floor + rendered_similarity",
        audit: "sealed log: aes256 · tab#22 · advisory=warn",
        tier: "read",
      },
    };
    const badgeEl = $("#hdSentBadge");
    const titleEl = $("#hdSentTitle");
    const detailEl = $("#hdSentDetail");
    const layerEl = $("#hdSentLayer");
    const auditEl = $("#hdSentAudit");
    const tiersEl = $("#hdSentTiers");
    $$("button", sentinelTabs).forEach((btn) => {
      btn.addEventListener("click", () => {
        const sc = scenarios[btn.dataset.sentinel];
        if (!sc) return;
        $$("button", sentinelTabs).forEach((b) => {
          const on = b === btn;
          b.classList.toggle("is-on", on);
          b.setAttribute("aria-selected", String(on));
        });
        if (badgeEl) badgeEl.textContent = sc.badge;
        if (titleEl) titleEl.textContent = sc.title;
        if (detailEl) detailEl.textContent = sc.detail;
        if (layerEl) layerEl.textContent = sc.layer;
        if (auditEl) auditEl.textContent = sc.audit;
        if (tiersEl) {
          $$("span", tiersEl).forEach((chip) => {
            chip.classList.toggle("is-hot", chip.dataset.tier === sc.tier);
          });
        }
      });
    });
  }

  // ── iPhone Showcase & Notch Island Toggle ────────────────────────────────
  const phoneTabs = $("#hdPhoneTabs");
  if (phoneTabs) {
    const panes = $$(".hd-phone-pane");
    $$("button", phoneTabs).forEach((btn) => {
      btn.addEventListener("click", () => {
        const target = btn.dataset.phone;
        if (!target) return;
        $$("button", phoneTabs).forEach((b) => {
          const on = b === btn;
          b.classList.toggle("is-on", on);
          b.setAttribute("aria-selected", String(on));
        });
        panes.forEach((p) => p.classList.toggle("is-active", p.dataset.phonePane === target));
      });
    });
  }

  const notchIsland = $("#hdNotchIsland");
  const notchToggle = $("#hdNotchToggle");
  if (notchIsland && notchToggle) {
    notchToggle.addEventListener("click", () => {
      const expanded = notchIsland.classList.toggle("is-expanded");
      notchToggle.setAttribute("aria-expanded", String(expanded));
    });
  }
})();

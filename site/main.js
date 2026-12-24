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
    $$(".hd-card, .hd-plan").forEach((card) => {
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
uniform vec2 uRes;uniform vec2 uMouse;uniform float uTime;uniform float uLimb;uniform float uRad;uniform float uCell;uniform vec4 uRing[3];uniform vec3 uHand;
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
  // the dots swell under the pointer, and a click sends a ring through them (see live/dither.js)
    vec2 hm=(cc-uHand.xy)/(uCell*17.);float add=uHand.z*.2*exp(-dot(hm,hm))*step(r,1.);
  for(int i=0;i<3;i++){if(uRing[i].z>2.4)continue;
    float rr=(length(cc-uRing[i].xy)/uCell-uRing[i].z*100.)/(3.+uRing[i].z*7.);
    add+=uRing[i].w*.7*exp(-rr*rr)*exp(-uRing[i].z*1.9);}
  v+=add*(r<1.?1.:.6);tint=mix(tint,cMid,clamp(add*2.,0.,1.)*.7);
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
    const uRing = gl.getUniformLocation(prog, "uRing");
    const uHand = gl.getUniformLocation(prog, "uHand");
    const rings = [0, 1, 2].map(() => [0, 0, 9, 0]);
    let ringAt = 0,
      hand = 0,
      handOn = false;
    window.addEventListener("hd-ripple", ({ detail }) => {
      const b = canvas.getBoundingClientRect();
      rings[ringAt++ % 3] = [(detail.x - b.left) * dpr, (detail.y - b.top) * dpr, 0, detail.strength];
    });

    let tx = 0.5,
      ty = 0.5,
      cx = 0.5,
      cy = 0.5,
      time = 0,
      last = performance.now(),
      raf = 0,
      visible = true;

    // Where the planet's rim sits: in the gap between the buttons and the picture, but always inside
    // the first screen. The canvas only reaches a little past the rim; the picture covers the rest.
    const hero = canvas.parentElement;
    const above = $(".hd-cta-row", hero);
    const show = $(".hd-hero-shot", hero);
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
      const mb = above ? topIn(above) + above.offsetHeight : vh * 0.8;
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
      hand += ((handOn ? 1 : 0) - hand) * Math.min(1, dt * 4);
      for (const ring of rings) ring[2] += dt;
      gl.uniform4fv(uRing, rings.flat());
      gl.uniform3f(uHand, cx * canvas.width, cy * canvas.height, hand);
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
        handOn = !reduced && e.pointerType !== "touch" && e.clientY < r.bottom;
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

  // ── The live scenes, logo and dots ───────────────────────────────────────
  if (!reduced && !navigator.connection?.saveData && $("[data-stage]")) {
    import("./live/index.js").then((live) => live.mountLive()).catch((e) => console.warn("The page stays still.", e));
  }

  // ── Lightbox ─────────────────────────────────────────────────────────────
  // Every picture on the page opens full size, and the arrows walk through them in page order.
  const shots = $$("[data-lightbox]").map((btn) => ({ key: btn.dataset.lightbox, title: btn.getAttribute("aria-label").replace(/^See (.*) full size$/, "$1"), img: $("img", btn) }));
  const lb = $("#hdLightbox");
  if (lb && typeof lb.showModal === "function") {
    const lbImg = $("#hdLbImg");
    const lbTitle = $("#hdLbTitle");
    const lbTag = $("#hdLbTag");
    const lbCap = $("#hdLbCaption");
    let lbIdx = 0;
    const paint = () => {
      const s = shots[lbIdx];
      // phones have their own, taller picture
      lbImg.src = matchMedia("(max-width: 720px)").matches ? s.img.currentSrc || s.img.src : s.img.getAttribute("src");
      lbImg.alt = s.img.alt;
      lbTitle.textContent = s.title.charAt(0).toUpperCase() + s.title.slice(1);
      lbTag.textContent = `${lbIdx + 1} / ${shots.length}`;
      lbCap.textContent = s.img.alt;
    };
    const open = (i) => {
      lbIdx = (i + shots.length) % shots.length;
      paint();
      if (!lb.open) lb.showModal();
    };
    $$("[data-lightbox]").forEach((btn) =>
      btn.addEventListener("click", () => open(shots.findIndex((s) => s.key === btn.dataset.lightbox))),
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

})();

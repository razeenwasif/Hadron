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
    $$(".hd-card, .hd-stat, .hd-plan").forEach((card) => {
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
    const fs = compile(
      gl.FRAGMENT_SHADER,
      `precision highp float;
uniform vec2 uRes;uniform vec2 uMouse;uniform float uTime;
float h(vec2 p){vec3 q=fract(vec3(p.xyx)*.1031);q+=dot(q,q.yzx+33.33);return fract((q.x+q.y)*q.z);}
float n(vec2 p){vec2 i=floor(p),f=fract(p);vec2 u=f*f*(3.-2.*f);
  return mix(mix(h(i),h(i+vec2(1,0)),u.x),mix(h(i+vec2(0,1)),h(i+vec2(1,1)),u.x),u.y);}
float fbm(vec2 p){float v=0.,a=.52;mat2 r=mat2(.84,.54,-.54,.84);
  for(int i=0;i<4;i++){v+=a*n(p);p=r*p*2.04+vec2(1.7,9.2);a*=.5;}return v;}
float ign(vec2 f){return fract(52.9829189*fract(dot(f,vec2(.06711056,.00583715))));}
void main(){
  vec2 uv=gl_FragCoord.xy/max(uRes,vec2(1.));
  float asp=uRes.x/max(uRes.y,1.);
  vec2 p=vec2((uv.x-.5)*asp,uv.y);
  vec2 m=(uMouse-.5)*vec2(.22,.10);
  float t=uTime*.13;
  vec2 w=vec2(p.x*.92,uv.y*2.3)-m*.55+vec2(t*.26,-t*.16);
  vec2 q=vec2(fbm(w),fbm(w+vec2(4.3,1.9)+t*.15));
  float silk=fbm(w+1.8*q+vec2(-t*.14,t*.1));
  float rib=fbm(w*1.35-1.2*q+vec2(2.7,-t*.22));
  float arch=-.05*p.x*p.x+m.y*.035;
  float bm=smoothstep(.62,0.,uv.y-arch);
  float band=pow(clamp(1.-(uv.y-arch)/.58,0.,1.),1.85);
  float cur=bm*(.48+.62*silk)*band;
  vec2 oA=vec2(-.36*asp+m.x*.7+sin(t*.7)*.09,.04+rib*.05);
  vec2 oB=vec2(.34*asp-m.x*.6+cos(t*.6)*.10,.05+silk*.05);
  vec2 oC=vec2(m.x*.4,.11+sin(t*.48)*.025);
  float gA=exp(-dot(p-oA,p-oA)*(2.4-silk*.5))*bm;
  float gB=exp(-dot(p-oB,p-oB)*(2.5-rib*.45))*bm;
  float gC=exp(-dot(p-oC,p-oC)*2.25)*bm;
  vec3 cA=vec3(.70,.22,.05),cB=vec3(.86,.38,.10),cC=vec3(1.,.62,.30);
  vec3 plume=cA*(cur*.85+gA*.58)+cB*(gB*.62+band*pow(rib,1.3)*.54)+cC*(gC*.34+smoothstep(.45,.92,silk*cur)*.48);
  float limbY=.075+.022*cos(p.x*1.1)+(silk-.5)*.01;
  float limb=exp(-abs(uv.y-limbY)*210.)*smoothstep(1.25,.15,abs(p.x))*bm;
  plume+=mix(cB,cC,.55)*limb*.22;
  vec2 sc=floor(uv*vec2(84.,52.)+vec2(uTime*.03,0.));
  vec2 sl=fract(uv*vec2(84.,52.)+vec2(uTime*.03,0.))-.5;
  float ss=h(sc);
  float sm=step(.989,ss)*smoothstep(.42,.9,uv.y);
  float tw=.5+.5*sin(uTime*(.8+ss*1.8)+ss*40.);
  plume+=mix(vec3(1.,.9,.8),cC,.45)*smoothstep(.24,.03,length(sl))*sm*tw*.12;
  vec3 col=plume*.9;
  float sv=smoothstep(1.5,.34,length((uv-vec2(.5,.14))*vec2(asp*.72,1.05)));
  col*=mix(.25,1.,sv);
  col*=smoothstep(0.,.08,uv.y);
  col=col/(1.+col*.32);
  col+=(ign(gl_FragCoord.xy)-.5)/255.;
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

    let tx = 0.5,
      ty = 0.5,
      cx = 0.5,
      cy = 0.5,
      time = 0,
      last = performance.now(),
      raf = 0,
      visible = true;

    const resize = () => {
      const dpr = Math.min(1.25, window.devicePixelRatio || 1);
      const w = Math.max(1, Math.floor(canvas.clientWidth * dpr));
      const h = Math.max(1, Math.floor(canvas.clientHeight * dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      gl.viewport(0, 0, canvas.width, canvas.height);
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
      gl.uniform1f(uTime, time);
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
    raf = requestAnimationFrame(frame);
  };
  initAurora($("#hdAurora"));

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
})();

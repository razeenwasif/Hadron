// Tab-hibernation state preservation (BACKLOG #45 follow-up). Injected into
// every tab webview. Defines:
//   __fluxCapture()        — gather scroll + non-password form state and post it
//                            to Rust (held in RAM only, never written to disk).
//   __fluxRestore(state)   — re-apply it after a hibernated tab reloads.
// Password fields are never captured. The chrome captures a tab's state when you
// switch away from it (the page is frozen while backgrounded), so there's no
// race with the webview being destroyed at hibernation time.
(function () {
  function nativeSet(el, v) {
    try {
      var proto =
        el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype
        : el.tagName === "SELECT" ? window.HTMLSelectElement.prototype
        : window.HTMLInputElement.prototype;
      var d = Object.getOwnPropertyDescriptor(proto, "value");
      if (d && d.set) d.set.call(el, v);
      else el.value = v;
    } catch (e) {
      el.value = v;
    }
  }
  function find(f) {
    if (f.id) {
      var e = document.getElementById(f.id);
      if (e) return e;
    }
    if (f.name) {
      var list = document.getElementsByName(f.name);
      if (f.type === "radio" || f.type === "checkbox") {
        for (var i = 0; i < list.length; i++) if (list[i].value === f.v) return list[i];
      }
      return list[0] || null;
    }
    return null;
  }

  function cssPath(el) {
    if (!el || el.nodeType !== 1) return "";
    if (el.id) return "#" + CSS.escape(el.id);
    var parts = [];
    var cur = el;
    for (var depth = 0; cur && cur.nodeType === 1 && cur.tagName !== "BODY" && depth < 5; depth++) {
      var tag = cur.tagName.toLowerCase();
      var sib = cur.previousElementSibling, nth = 1;
      while (sib) { if (sib.tagName === cur.tagName) nth++; sib = sib.previousElementSibling; }
      parts.unshift(tag + ":nth-of-type(" + nth + ")");
      cur = cur.parentElement;
    }
    return parts.join(">");
  }

  window.__fluxCapture = function () {
    try {
      var skip = { password: 1, hidden: 1, file: 1, submit: 1, button: 1, reset: 1, image: 1 };
      var els = document.querySelectorAll("input, textarea, select");
      var fields = [];
      for (var i = 0; i < els.length && fields.length < 250; i++) {
        var el = els[i];
        var type = (el.type || "text").toLowerCase();
        if (skip[type] || (!el.id && !el.name)) continue;
        var f = { id: el.id || "", name: el.name || "", type: type };
        if (type === "checkbox" || type === "radio") {
          f.v = el.value;
          f.c = !!el.checked;
          fields.push(f);
        } else if (el.value != null && el.value !== "") {
          f.v = el.value;
          fields.push(f);
        }
      }
      var ces = [];
      var ceNodes = document.querySelectorAll('[contenteditable="true"], [contenteditable=""]');
      for (var j = 0; j < ceNodes.length && ces.length < 20; j++) {
        var ce = ceNodes[j];
        var form = ce.closest && ce.closest("form");
        if (form && form.querySelector('input[type="password"]')) continue;
        var txt = (ce.innerText || "").trim();
        var sel = cssPath(ce);
        if (txt && sel) ces.push({ sel: sel, text: ce.innerText });
      }
      var scs = [];
      var all = document.body ? document.body.getElementsByTagName("*") : [];
      for (var k = 0; k < all.length && scs.length < 16; k++) {
        var box = all[k];
        if (box.scrollTop > 0 || box.scrollLeft > 0) {
          var bsel = cssPath(box);
          if (bsel) scs.push({ sel: bsel, x: box.scrollLeft, y: box.scrollTop });
        }
      }
      var state = JSON.stringify({
        u: location.origin + location.pathname,
        x: window.scrollX || 0,
        y: window.scrollY || 0,
        f: fields,
        ce: ces,
        sc: scs,
      });
      var inv = window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke;
      if (inv) inv("plugin:fluxtab|hibernate_capture", { tabId: window.__FLUX_TAB_ID__, state: state });
    } catch (e) {}
  };

  // Tab sleep (tabsleep.rs) asks what a discard would lose before closing a
  // page: text the user typed and hasn't sent, or a leave-page prompt. Only
  // trusted input counts (not a page filling its own fields), and a submit
  // clears it. Handlers added with addEventListener("beforeunload") aren't
  // seen: patching it would show in the page, and the edits are what matter.
  var edited = false;
  addEventListener(
    "input",
    function (e) {
      var t = e.target;
      if (!e.isTrusted || !t) return;
      if (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) edited = true;
    },
    true,
  );
  addEventListener(
    "submit",
    function () {
      edited = false;
    },
    true,
  );
  window.__fluxSleepVeto = function () {
    if (edited) return "unsaved edits";
    if (typeof window.onbeforeunload === "function") return "a leave-page prompt";
    return "";
  };

  function applyRestore(s) {
    if (s.u && location.origin + location.pathname !== s.u) return; // different page now
    var f = s.f || [];
    for (var i = 0; i < f.length; i++) {
      var el = find(f[i]);
      if (!el) continue;
      if (f[i].type === "checkbox" || f[i].type === "radio") el.checked = !!f[i].c;
      else nativeSet(el, f[i].v);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }
    var ces = s.ce || [];
    for (var j = 0; j < ces.length; j++) {
      try {
        var node = document.querySelector(ces[j].sel);
        if (node && node.isContentEditable && node.innerText !== ces[j].text) {
          node.innerText = ces[j].text;
          node.dispatchEvent(new Event("input", { bubbles: true }));
        }
      } catch (e) {}
    }
    var scs = s.sc || [];
    for (var k = 0; k < scs.length; k++) {
      try {
        var box = document.querySelector(scs[k].sel);
        if (box) { box.scrollLeft = scs[k].x || 0; box.scrollTop = scs[k].y || 0; }
      } catch (e) {}
    }
    if (typeof s.x === "number" || typeof s.y === "number") window.scrollTo(s.x || 0, s.y || 0);
  }

  window.__fluxRestore = function (s) {
    try {
      if (!s) return;
      applyRestore(s);
      requestAnimationFrame(function () { applyRestore(s); });
      setTimeout(function () { applyRestore(s); }, 150);
    } catch (e) {}
  };
})();

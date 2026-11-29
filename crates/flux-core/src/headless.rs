//! True headless browser mode (`hadron --headless`) — native offscreen `WKWebView`
//! automation over newline-delimited JSON (`--stdio` default or `--socket <path>`).
//!
//! Runs with `NSApplicationActivationPolicyProhibited` and an ephemeral
//! `WKWebsiteDataStore::nonPersistentDataStore` so agents can drive real websites
//! and localhost dev servers (DOM snapshots, clicks, inputs, keys, viewport resize,
//! wait conditions, console/network telemetry, JS eval, screenshots) without opening
//! a visible window, stealing focus, or exposing the user's real cookies/Vault.

#![cfg_attr(not(test), deny(clippy::string_slice, clippy::indexing_slicing))]

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const DEFAULT_WIDTH: u32 = 1280;
pub const DEFAULT_HEIGHT: u32 = 800;
pub const MIN_WIDTH: u32 = 320;
pub const MAX_WIDTH: u32 = 3840;
pub const MIN_HEIGHT: u32 = 240;
pub const MAX_HEIGHT: u32 = 2160;
pub const MAX_TEXT_INPUT: usize = 8000;

pub const ALLOWED_KEYS: &[&str] = &[
    "Enter",
    "Tab",
    "Escape",
    "Up",
    "Down",
    "Left",
    "Right",
    "ArrowUp",
    "ArrowDown",
    "ArrowLeft",
    "ArrowRight",
    "PageUp",
    "PageDown",
    "Home",
    "End",
    "Backspace",
    "Space",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HeadlessConfig {
    pub socket: Option<PathBuf>,
    pub width: u32,
    pub height: u32,
}

impl Default for HeadlessConfig {
    fn default() -> Self {
        Self {
            socket: None,
            width: DEFAULT_WIDTH,
            height: DEFAULT_HEIGHT,
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct HeadlessRequest {
    #[serde(default)]
    pub id: Value,
    #[serde(default)]
    pub action: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Serialize)]
pub struct HeadlessResponse {
    pub id: Value,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub fn clamp_viewport(width: u32, height: u32) -> (u32, u32) {
    (
        width.clamp(MIN_WIDTH, MAX_WIDTH),
        height.clamp(MIN_HEIGHT, MAX_HEIGHT),
    )
}

pub fn validate_headless_url(raw: &str) -> Result<String, String> {
    if raw.contains(char::is_control) {
        return Err("URL contains invalid control characters".to_string());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("URL must not be empty".to_string());
    }
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return Err("Only http:// and https:// URLs are allowed in headless mode".to_string());
    }
    Ok(trimmed.to_string())
}

pub fn is_allowed_key(name: &str) -> bool {
    ALLOWED_KEYS.contains(&name)
}

pub fn parse_headless_args(
    args: impl Iterator<Item = String>,
) -> Result<HeadlessConfig, String> {
    let mut cfg = HeadlessConfig::default();
    let mut iter = args;
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--stdio" => cfg.socket = None,
            "--socket" => {
                let path = iter
                    .next()
                    .ok_or_else(|| "Missing path after --socket".to_string())?;
                if path.trim().is_empty() {
                    return Err("--socket path must not be empty".to_string());
                }
                cfg.socket = Some(PathBuf::from(path));
            }
            "--width" => {
                let raw = iter
                    .next()
                    .ok_or_else(|| "Missing number after --width".to_string())?;
                let parsed: u32 = raw
                    .parse()
                    .map_err(|_| format!("Invalid --width value: {raw}"))?;
                cfg.width = parsed;
            }
            "--height" => {
                let raw = iter
                    .next()
                    .ok_or_else(|| "Missing number after --height".to_string())?;
                let parsed: u32 = raw
                    .parse()
                    .map_err(|_| format!("Invalid --height value: {raw}"))?;
                cfg.height = parsed;
            }
            other => return Err(format!("Unknown --headless flag: {other}")),
        }
    }
    let (w, h) = clamp_viewport(cfg.width, cfg.height);
    cfg.width = w;
    cfg.height = h;
    Ok(cfg)
}

pub fn run_cli(args: impl Iterator<Item = String>) -> i32 {
    let cfg = match parse_headless_args(args) {
        Ok(c) => c,
        Err(msg) => {
            use std::io::Write;
            let _ = writeln!(std::io::stderr(), "hadron --headless: {msg}");
            return 2;
        }
    };
    #[cfg(target_os = "macos")]
    {
        mac::run_headless(cfg)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = cfg;
        use std::io::Write;
        let _ = writeln!(
            std::io::stderr(),
            "hadron --headless: true headless WKWebView mode currently requires macOS"
        );
        1
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use std::collections::HashMap;
    use std::ffi::{c_void, CStr};
    use std::io::{self, BufRead, BufReader, BufWriter, Write};
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::net::{UnixListener, UnixStream};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{mpsc, Arc, Mutex};
    use std::time::{Duration, Instant};

    use base64::Engine as _;
    use block::ConcreteBlock;
    use objc::runtime::{Object, BOOL, NO, YES};
    use objc::{class, msg_send, sel, sel_impl, Encode, Encoding};
    use serde_json::json;

    #[link(name = "WebKit", kind = "framework")]
    extern "C" {}
    #[link(name = "AppKit", kind = "framework")]
    extern "C" {}
    #[link(name = "Foundation", kind = "framework")]
    extern "C" {}

    extern "C" {
        static _dispatch_main_q: c_void;
        fn dispatch_async_f(
            queue: *const c_void,
            context: *mut c_void,
            work: extern "C" fn(*mut c_void),
        );
    }

    #[repr(C)]
    #[derive(Clone, Copy, Debug, Default)]
    struct Point {
        x: f64,
        y: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Debug, Default)]
    struct Size {
        width: f64,
        height: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Debug, Default)]
    struct Rect {
        origin: Point,
        size: Size,
    }

    unsafe impl Encode for Point {
        fn encode() -> Encoding {
            unsafe { Encoding::from_str("{CGPoint=dd}") }
        }
    }

    unsafe impl Encode for Size {
        fn encode() -> Encoding {
            unsafe { Encoding::from_str("{CGSize=dd}") }
        }
    }

    unsafe impl Encode for Rect {
        fn encode() -> Encoding {
            unsafe { Encoding::from_str("{CGRect={CGPoint=dd}{CGSize=dd}}") }
        }
    }

    const HEADLESS_WORLD: &str = "hadron-headless";
    const TELEMETRY_INIT_JS: &str = r#"(() => {
  const sym = Symbol.for('__hadronHeadlessTelemetry');
  if (window[sym]) return;
  const store = { console: [], network: [] };
  Object.defineProperty(window, sym, { value: store, enumerable: false, configurable: false });
  const pushBounded = (arr, item) => {
    arr.push(item);
    if (arr.length > 200) arr.splice(0, arr.length - 200);
  };
  const clip = (v) => {
    try {
      if (typeof v === 'string') return v.slice(0, 1000);
      return JSON.stringify(v).slice(0, 1000);
    } catch (_) {
      return String(v).slice(0, 1000);
    }
  };
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const orig = console[level];
    if (typeof orig !== 'function') continue;
    console[level] = function (...args) {
      pushBounded(store.console, {
        level,
        text: args.map(clip).join(' '),
        ts: Date.now()
      });
      return orig.apply(this, args);
    };
  }
  window.addEventListener('error', (ev) => {
    pushBounded(store.console, {
      level: 'pageerror',
      text: String(ev.message || 'Uncaught error').slice(0, 1000),
      source: ev.filename ? `${ev.filename}:${ev.lineno || 0}:${ev.colno || 0}` : undefined,
      ts: Date.now()
    });
  });
  window.addEventListener('unhandledrejection', (ev) => {
    pushBounded(store.console, {
      level: 'unhandledrejection',
      text: clip(ev.reason),
      ts: Date.now()
    });
  });
  if (typeof window.fetch === 'function') {
    const origFetch = window.fetch.bind(window);
    window.fetch = async function (input, init) {
      const started = Date.now();
      const url = typeof input === 'string' ? input : String(input?.url || '');
      const method = String(init?.method || (typeof input === 'object' && input?.method) || 'GET').toUpperCase();
      try {
        const res = await origFetch(input, init);
        pushBounded(store.network, {
          kind: 'fetch',
          method,
          url: url.slice(0, 1000),
          status: res.status,
          ok: res.ok,
          duration_ms: Date.now() - started,
          ts: started
        });
        return res;
      } catch (err) {
        pushBounded(store.network, {
          kind: 'fetch',
          method,
          url: url.slice(0, 1000),
          error: clip(err?.message || err),
          duration_ms: Date.now() - started,
          ts: started
        });
        throw err;
      }
    };
  }
  if (typeof XMLHttpRequest === 'function') {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) {
      this.__hadronNet = { method: String(method || 'GET').toUpperCase(), url: String(url || '') };
      return origOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      const started = Date.now();
      const meta = this.__hadronNet || { method: 'GET', url: '' };
      this.addEventListener('loadend', () => {
        pushBounded(store.network, {
          kind: 'xhr',
          method: meta.method,
          url: meta.url.slice(0, 1000),
          status: this.status,
          ok: this.status >= 200 && this.status < 400,
          duration_ms: Date.now() - started,
          ts: started
        });
      });
      return origSend.apply(this, arguments);
    };
  }
})();"#;

    const SECRET_FIELD_JS: &str = r#"el => el.type === 'password' || /^(?:cc-|current-password|new-password|one-time-code)/.test(el.autocomplete || '') || /(?:password|passcode|cvv|cvc|card.?number|ssn)/i.test([el.name, el.id, el.getAttribute?.('aria-label'), el.placeholder].join(' '))"#;

    fn js_literal(v: &Value) -> String {
        serde_json::to_string(v)
            .unwrap_or_else(|_| "null".to_string())
            .replace('\u{2028}', "\\u2028")
            .replace('\u{2029}', "\\u2029")
    }

    fn dispatch_to_main<F: FnOnce() + Send + 'static>(work: F) {
        extern "C" fn trampoline<F: FnOnce() + Send + 'static>(ctx: *mut c_void) {
            unsafe {
                let pool: *mut Object = msg_send![class!(NSAutoreleasePool), new];
                let boxed = Box::from_raw(ctx as *mut F);
                (*boxed)();
                if !pool.is_null() {
                    let _: () = msg_send![pool, drain];
                }
            }
        }
        let boxed = Box::new(work);
        let ptr = Box::into_raw(boxed) as *mut c_void;
        unsafe {
            dispatch_async_f(std::ptr::addr_of!(_dispatch_main_q), ptr, trampoline::<F>);
        }
    }

    fn run_on_main<R: Send + 'static, F: FnOnce() -> R + Send + 'static>(
        work: F,
    ) -> Result<R, String> {
        let (tx, rx) = mpsc::channel();
        dispatch_to_main(move || {
            let _ = tx.send(work());
        });
        rx.recv_timeout(Duration::from_secs(15))
            .map_err(|_| "Timed out waiting for macOS main run loop".to_string())
    }

    unsafe fn nsstring(s: &str) -> *mut Object {
        let obj: *mut Object = msg_send![class!(NSString), alloc];
        msg_send![obj, initWithBytes: s.as_ptr() length: s.len() encoding: 4usize]
    }

    unsafe fn obj_to_string(obj: *mut Object) -> String {
        if obj.is_null() {
            return String::new();
        }
        let utf8: *const std::os::raw::c_char = msg_send![obj, UTF8String];
        if utf8.is_null() {
            String::new()
        } else {
            CStr::from_ptr(utf8).to_string_lossy().into_owned()
        }
    }

    unsafe fn held_world(world_name: Option<&str>) -> *mut Object {
        let Some(name) = world_name else {
            return msg_send![class!(WKContentWorld), pageWorld];
        };
        static HELD: Mutex<usize> = Mutex::new(0);
        let mut guard = HELD.lock().unwrap_or_else(|e| e.into_inner());
        if *guard == 0 {
            let ns = nsstring(name);
            let w: *mut Object = msg_send![class!(WKContentWorld), worldWithName: ns];
            let _: *mut Object = msg_send![w, retain];
            let _: () = msg_send![ns, release];
            *guard = w as usize;
        }
        *guard as *mut Object
    }

    #[derive(Clone, Debug)]
    struct PageRecord {
        webview_ptr: usize,
        width: u32,
        height: u32,
    }

    struct EngineState {
        window_ptr: usize,
        default_width: u32,
        default_height: u32,
        pages: HashMap<String, PageRecord>,
        active_page: Option<String>,
        seq: u64,
        shutdown: AtomicBool,
    }

    type SharedEngine = Arc<Mutex<EngineState>>;

    fn resolve_page_ptr(engine: &SharedEngine, page_id: Option<&str>) -> Result<(String, PageRecord), String> {
        let guard = engine.lock().unwrap_or_else(|e| e.into_inner());
        let id = match page_id {
            Some(s) if !s.trim().is_empty() => s.trim().to_string(),
            _ => guard
                .active_page
                .clone()
                .ok_or_else(|| "No headless page is open; call action 'open' first.".to_string())?,
        };
        let rec = guard
            .pages
            .get(&id)
            .cloned()
            .ok_or_else(|| format!("Unknown headless page_id '{id}'"))?;
        Ok((id, rec))
    }

    fn ensure_page(
        engine: &SharedEngine,
        requested_id: Option<&str>,
        width_opt: Option<u32>,
        height_opt: Option<u32>,
    ) -> Result<(String, PageRecord), String> {
        let (window_ptr, target_id, existing, w, h) = {
            let mut guard = engine.lock().unwrap_or_else(|e| e.into_inner());
            let target_id = match requested_id {
                Some(s) if !s.trim().is_empty() => s.trim().to_string(),
                _ => guard.active_page.clone().unwrap_or_else(|| {
                    guard.seq += 1;
                    format!("page-{}", guard.seq)
                }),
            };
            let existing = guard.pages.get(&target_id).cloned();
            let base_w = existing.as_ref().map(|p| p.width).unwrap_or(guard.default_width);
            let base_h = existing.as_ref().map(|p| p.height).unwrap_or(guard.default_height);
            let (w, h) = clamp_viewport(width_opt.unwrap_or(base_w), height_opt.unwrap_or(base_h));
            (guard.window_ptr, target_id, existing, w, h)
        };

        if let Some(mut rec) = existing {
            if rec.width != w || rec.height != h {
                set_page_viewport_native(window_ptr, rec.webview_ptr, w, h)?;
                rec.width = w;
                rec.height = h;
                let mut guard = engine.lock().unwrap_or_else(|e| e.into_inner());
                guard.pages.insert(target_id.clone(), rec.clone());
                guard.active_page = Some(target_id.clone());
            } else {
                let mut guard = engine.lock().unwrap_or_else(|e| e.into_inner());
                guard.active_page = Some(target_id.clone());
            }
            return Ok((target_id, rec));
        }

        let wv_ptr = run_on_main(move || unsafe {
            let win = window_ptr as *mut Object;
            if win.is_null() {
                return Err("Offscreen NSWindow is not initialized".to_string());
            }
            let new_size = Size {
                width: w as f64,
                height: h as f64,
            };
            let _: () = msg_send![win, setContentSize: new_size];

            let cfg: *mut Object = msg_send![class!(WKWebViewConfiguration), new];
            let store: *mut Object = msg_send![class!(WKWebsiteDataStore), nonPersistentDataStore];
            let _: () = msg_send![cfg, setWebsiteDataStore: store];

            let ucc: *mut Object = msg_send![cfg, userContentController];
            if !ucc.is_null() {
                let page_world = held_world(None);
                let src = nsstring(TELEMETRY_INIT_JS);
                let script_alloc: *mut Object = msg_send![class!(WKUserScript), alloc];
                let user_script: *mut Object = msg_send![
                    script_alloc,
                    initWithSource: src
                    injectionTime: 0usize
                    forMainFrameOnly: YES
                    inContentWorld: page_world
                ];
                let _: () = msg_send![src, release];
                if !user_script.is_null() {
                    let _: () = msg_send![ucc, addUserScript: user_script];
                    let _: () = msg_send![user_script, release];
                }
            }

            let frame = Rect {
                origin: Point { x: 0.0, y: 0.0 },
                size: Size {
                    width: w as f64,
                    height: h as f64,
                },
            };
            let wv_alloc: *mut Object = msg_send![class!(WKWebView), alloc];
            let wk: *mut Object = msg_send![wv_alloc, initWithFrame: frame configuration: cfg];
            let _: () = msg_send![cfg, release];
            if wk.is_null() {
                return Err("Failed to allocate WKWebView".to_string());
            }
            let occl_sel = sel!(_setWindowOcclusionDetectionEnabled:);
            let known: BOOL = msg_send![wk, respondsToSelector: occl_sel];
            if known == YES {
                let _: () = msg_send![wk, _setWindowOcclusionDetectionEnabled: NO];
            }
            let content_view: *mut Object = msg_send![win, contentView];
            if !content_view.is_null() {
                let _: () = msg_send![content_view, addSubview: wk];
            }
            Ok(wk as usize)
        })??;

        let rec = PageRecord {
            webview_ptr: wv_ptr,
            width: w,
            height: h,
        };
        let mut guard = engine.lock().unwrap_or_else(|e| e.into_inner());
        guard.pages.insert(target_id.clone(), rec.clone());
        guard.active_page = Some(target_id.clone());
        Ok((target_id, rec))
    }

    fn set_page_viewport_native(
        window_ptr: usize,
        webview_ptr: usize,
        w: u32,
        h: u32,
    ) -> Result<(), String> {
        run_on_main(move || unsafe {
            let win = window_ptr as *mut Object;
            let wk = webview_ptr as *mut Object;
            if !win.is_null() {
                let sz = Size {
                    width: w as f64,
                    height: h as f64,
                };
                let _: () = msg_send![win, setContentSize: sz];
            }
            if !wk.is_null() {
                let frame = Rect {
                    origin: Point { x: 0.0, y: 0.0 },
                    size: Size {
                        width: w as f64,
                        height: h as f64,
                    },
                };
                let _: () = msg_send![wk, setFrame: frame];
            }
        })
    }

    fn eval_js_json(
        webview_ptr: usize,
        world_name: Option<&'static str>,
        body: String,
        timeout: Duration,
    ) -> Result<Value, String> {
        let (tx, rx) = mpsc::channel::<Result<String, String>>();
        dispatch_to_main(move || unsafe {
            let wk = webview_ptr as *mut Object;
            if wk.is_null() {
                let _ = tx.send(Err("Invalid WKWebView reference".to_string()));
                return;
            }
            let tx = Mutex::new(Some(tx));
            let block = ConcreteBlock::new(move |result: *mut Object, err: *mut Object| {
                let out = if !err.is_null() {
                    let desc: *mut Object = msg_send![err, localizedDescription];
                    Err(format!("WebKit JS error: {}", obj_to_string(desc)))
                } else if result.is_null() {
                    Ok("null".to_string())
                } else {
                    let is_str: BOOL = msg_send![result, isKindOfClass: class!(NSString)];
                    if is_str == YES {
                        Ok(obj_to_string(result))
                    } else {
                        Ok("null".to_string())
                    }
                };
                if let Some(sender) = tx.lock().ok().and_then(|mut s| s.take()) {
                    let _ = sender.send(out);
                }
            });
            let block = block.copy();
            let world = held_world(world_name);
            let source = nsstring(&body);
            let args: *mut Object = msg_send![class!(NSDictionary), dictionary];
            let no_frame: *mut Object = std::ptr::null_mut();
            let _: () = msg_send![wk,
                callAsyncJavaScript: source
                arguments: args
                inFrame: no_frame
                inContentWorld: world
                completionHandler: &*block];
            let _: () = msg_send![source, release];
        });

        let raw = rx
            .recv_timeout(timeout)
            .map_err(|_| "Timed out waiting for page JavaScript".to_string())??;
        serde_json::from_str::<Value>(&raw)
            .map_err(|e| format!("Failed to parse JS JSON response: {e}"))
    }

    fn wait_until_loaded(webview_ptr: usize, timeout: Duration) -> Result<(), String> {
        let started = Instant::now();
        // Yield briefly so WebKit begins navigation before checking `isLoading`.
        std::thread::sleep(Duration::from_millis(80));
        while started.elapsed() < timeout {
            let loading = run_on_main(move || unsafe {
                let wk = webview_ptr as *mut Object;
                if wk.is_null() {
                    return false;
                }
                let flag: BOOL = msg_send![wk, isLoading];
                flag == YES
            })?;
            if !loading {
                std::thread::sleep(Duration::from_millis(250));
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        Err(format!(
            "Page did not finish loading within {}ms",
            timeout.as_millis()
        ))
    }

    fn read_snapshot(
        page_id: &str,
        rec: &PageRecord,
        max_chars: u64,
    ) -> Result<Value, String> {
        let limit = max_chars.clamp(1_000, 100_000);
        let pid_lit = js_literal(&json!(page_id));
        let body = format!(
            r#"
const secretFn = {SECRET_FIELD_JS};
const shown = (el) => {{
  const box = el.getBoundingClientRect();
  const st = getComputedStyle(el);
  return box.width > 0 && box.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
}};
const cssHint = (el) => {{
  if (el.id && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(el.id)) return '#' + el.id;
  const tag = el.tagName.toLowerCase();
  const tid = el.getAttribute?.('data-testid');
  if (tid) return `${{tag}}[data-testid="${{tid.replace(/"/g, '\\"')}}"]`;
  const name = el.getAttribute?.('name');
  if (name) return `${{tag}}[name="${{name.replace(/"/g, '\\"')}}"]`;
  const cls = typeof el.className === 'string'
    ? el.className.trim().split(/\s+/).filter(c => /^[A-Za-z_][A-Za-z0-9_-]*$/.test(c)).slice(0, 2)
    : [];
  return cls.length ? `${{tag}}.${{cls.join('.')}}` : tag;
}};
const named = (el) => String(
  el.getAttribute?.('aria-label') ||
  el.placeholder ||
  el.innerText ||
  el.value ||
  el.title ||
  el.name ||
  el.getAttribute?.('alt') ||
  ''
).replace(/\s+/g, ' ').trim().slice(0, 100);
const found = [...document.querySelectorAll(
  'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[contenteditable=true]'
)].filter(shown).slice(0, 300);
globalThis.__hadronElements = found;
const docEl = document.documentElement;
const scrollW = docEl ? docEl.scrollWidth : window.innerWidth;
const clientW = docEl ? docEl.clientWidth : window.innerWidth;
return JSON.stringify({{
  page_id: {pid_lit},
  url: location.href,
  title: document.title || '',
  text: String(document.body?.innerText ?? '').slice(0, {limit}),
  viewport: {{
    width: {width},
    height: {height},
    scrollWidth: scrollW,
    clientWidth: clientW,
    overflowX: scrollW > clientW + 1
  }},
  elements: found.map((el, i) => ({{
    ref: i + 1,
    kind: el.getAttribute?.('role') || el.type || el.tagName.toLowerCase(),
    name: named(el),
    selector: cssHint(el),
    secret: Boolean(secretFn(el))
  }}))
}});
"#,
            width = rec.width,
            height = rec.height
        );
        eval_js_json(
            rec.webview_ptr,
            Some(HEADLESS_WORLD),
            body,
            Duration::from_secs(10),
        )
    }

    fn req_str<'a>(params: &'a Value, key: &str) -> Result<&'a str, String> {
        params
            .get(key)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| format!("Missing required string parameter '{key}'"))
    }

    fn opt_str<'a>(params: &'a Value, key: &str) -> Option<&'a str> {
        params.get(key).and_then(Value::as_str)
    }

    fn target_lookup_js(params: &Value) -> Result<String, String> {
        if let Some(sel_str) = opt_str(params, "selector").filter(|s| !s.trim().is_empty()) {
            let lit = js_literal(&json!(sel_str));
            return Ok(format!(
                "const __el = document.querySelector({lit}); if (!__el) return JSON.stringify({{ err: 'No element matches selector ' + {lit} }});"
            ));
        }
        if let Some(ref_num) = params.get("ref").and_then(Value::as_u64) {
            if ref_num == 0 {
                return Err("Parameter 'ref' must be >= 1".to_string());
            }
            return Ok(format!(
                "const __el = globalThis.__hadronElements?.[{idx}]; if (!__el || !__el.isConnected) return JSON.stringify({{ err: 'Nothing is at ref {ref_num} now. Call read again.' }});",
                idx = ref_num - 1
            ));
        }
        Err("Provide either 'ref' or 'selector'".to_string())
    }

    fn dispatch_action(engine: &SharedEngine, req: &HeadlessRequest) -> Result<Value, String> {
        let params = &req.params;
        let page_id_opt = opt_str(params, "page_id");

        match req.action.as_str() {
            "ping" => {
                let guard = engine.lock().unwrap_or_else(|e| e.into_inner());
                Ok(json!({
                    "ready": true,
                    "engine": "webkit-headless",
                    "version": env!("CARGO_PKG_VERSION"),
                    "pages": guard.pages.len(),
                    "active_page": guard.active_page,
                }))
            }
            "open" => {
                let url = validate_headless_url(req_str(params, "url")?)?;
                let width_opt = params.get("width").and_then(Value::as_u64).map(|n| n as u32);
                let height_opt = params.get("height").and_then(Value::as_u64).map(|n| n as u32);
                let timeout_ms = params
                    .get("timeout_ms")
                    .and_then(Value::as_u64)
                    .unwrap_or(20_000)
                    .clamp(1_000, 60_000);
                let (pid, rec) = ensure_page(engine, page_id_opt, width_opt, height_opt)?;
                let url_clone = url.clone();
                let wv_ptr = rec.webview_ptr;
                run_on_main(move || unsafe {
                    let wk = wv_ptr as *mut Object;
                    let ns_url_str = nsstring(&url_clone);
                    let ns_url: *mut Object = msg_send![class!(NSURL), URLWithString: ns_url_str];
                    let _: () = msg_send![ns_url_str, release];
                    if ns_url.is_null() {
                        return Err("Failed to parse URL in NSURL".to_string());
                    }
                    let req_obj: *mut Object =
                        msg_send![class!(NSURLRequest), requestWithURL: ns_url];
                    let _: *mut Object = msg_send![wk, loadRequest: req_obj];
                    Ok(())
                })??;
                wait_until_loaded(wv_ptr, Duration::from_millis(timeout_ms))?;
                read_snapshot(&pid, &rec, 40_000)
            }
            "read" => {
                let (pid, rec) = resolve_page_ptr(engine, page_id_opt)?;
                let max_chars = params
                    .get("max_chars")
                    .and_then(Value::as_u64)
                    .unwrap_or(40_000);
                read_snapshot(&pid, &rec, max_chars)
            }
            "click" => {
                let (pid, rec) = resolve_page_ptr(engine, page_id_opt)?;
                let lookup = target_lookup_js(params)?;
                let body = format!(
                    r#"
{lookup}
__el.scrollIntoView({{ block: 'center', inline: 'center' }});
if (typeof __el.focus === 'function') __el.focus({{ preventScroll: true }});
const box = __el.getBoundingClientRect();
const cx = Math.round(box.left + box.width / 2);
const cy = Math.round(box.top + box.height / 2);
for (const kind of ['pointerdown', 'mousedown']) {{
  __el.dispatchEvent(new MouseEvent(kind, {{ bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 0, buttons: 1 }}));
}}
for (const kind of ['pointerup', 'mouseup', 'click']) {{
  __el.dispatchEvent(new MouseEvent(kind, {{ bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 0, buttons: 0 }}));
}}
return JSON.stringify({{ ok: true }});
"#
                );
                let out = eval_js_json(
                    rec.webview_ptr,
                    Some(HEADLESS_WORLD),
                    body,
                    Duration::from_secs(10),
                )?;
                if let Some(err) = out.get("err").and_then(Value::as_str) {
                    return Err(err.to_string());
                }
                wait_until_loaded(rec.webview_ptr, Duration::from_secs(10))?;
                read_snapshot(&pid, &rec, 40_000)
            }
            "type" => {
                let (pid, rec) = resolve_page_ptr(engine, page_id_opt)?;
                let lookup = target_lookup_js(params)?;
                let text = params
                    .get("text")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "Missing string parameter 'text'".to_string())?;
                if text.len() > MAX_TEXT_INPUT {
                    return Err(format!("Text must be at most {MAX_TEXT_INPUT} bytes"));
                }
                let clear = params.get("clear").and_then(Value::as_bool).unwrap_or(true);
                let submit = params.get("submit").and_then(Value::as_bool).unwrap_or(false);
                let text_lit = js_literal(&json!(text));
                let body = format!(
                    r#"
{lookup}
const secretFn = {SECRET_FIELD_JS};
if (secretFn(__el)) return JSON.stringify({{ err: 'Refusing to fill password, payment card, or one-time-code fields.' }});
const tag = __el.tagName.toLowerCase();
const isContentEditable = __el.isContentEditable || __el.getAttribute?.('contenteditable') === 'true' || __el.getAttribute?.('contenteditable') === '';
const typable = tag === 'input' || tag === 'textarea' || tag === 'select' || isContentEditable;
if (!typable) return JSON.stringify({{ err: 'Target element is not an editable input, textarea, select, or contenteditable.' }});
__el.scrollIntoView({{ block: 'center', inline: 'center' }});
if (typeof __el.focus === 'function') __el.focus({{ preventScroll: true }});
const textVal = {text_lit};
if (isContentEditable) {{
  __el.innerText = {clear} ? textVal : (__el.innerText || '') + textVal;
  __el.dispatchEvent(new Event('input', {{ bubbles: true, cancelable: true }}));
  __el.dispatchEvent(new Event('change', {{ bubbles: true }}));
}} else if (tag === 'select') {{
  __el.value = textVal;
  __el.dispatchEvent(new Event('input', {{ bubbles: true }}));
  __el.dispatchEvent(new Event('change', {{ bubbles: true }}));
}} else {{
  const nextVal = {clear} ? textVal : String(__el.value ?? '') + textVal;
  const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) setter.call(__el, nextVal);
  else __el.value = nextVal;
  __el.dispatchEvent(new Event('input', {{ bubbles: true, cancelable: true }}));
  __el.dispatchEvent(new Event('change', {{ bubbles: true }}));
}}
if ({submit}) {{
  __el.dispatchEvent(new KeyboardEvent('keydown', {{ key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }}));
  __el.dispatchEvent(new KeyboardEvent('keypress', {{ key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }}));
  __el.dispatchEvent(new KeyboardEvent('keyup', {{ key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }}));
  if (__el.form) {{
    if (typeof __el.form.requestSubmit === 'function') __el.form.requestSubmit();
    else if (typeof __el.form.submit === 'function') __el.form.submit();
  }}
}}
return JSON.stringify({{ ok: true }});
"#
                );
                let out = eval_js_json(
                    rec.webview_ptr,
                    Some(HEADLESS_WORLD),
                    body,
                    Duration::from_secs(10),
                )?;
                if let Some(err) = out.get("err").and_then(Value::as_str) {
                    return Err(err.to_string());
                }
                wait_until_loaded(rec.webview_ptr, Duration::from_secs(10))?;
                read_snapshot(&pid, &rec, 40_000)
            }
            "key" => {
                let (pid, rec) = resolve_page_ptr(engine, page_id_opt)?;
                let key = req_str(params, "key")?;
                if !is_allowed_key(key) {
                    return Err(format!("Unsupported key '{key}'. Use one of: {}", ALLOWED_KEYS.join(", ")));
                }
                let mapped = match key {
                    "Up" => "ArrowUp",
                    "Down" => "ArrowDown",
                    "Left" => "ArrowLeft",
                    "Right" => "ArrowRight",
                    "Space" => " ",
                    other => other,
                };
                let key_lit = js_literal(&json!(mapped));
                let body = format!(
                    r#"
const k = {key_lit};
const target = document.activeElement || document.body;
const init = {{ key: k, code: k === ' ' ? 'Space' : k, bubbles: true, cancelable: true }};
const kd = target.dispatchEvent(new KeyboardEvent('keydown', init));
target.dispatchEvent(new KeyboardEvent('keypress', init));
target.dispatchEvent(new KeyboardEvent('keyup', init));
if (kd && k === 'Enter') {{
  if (target.form && typeof target.form.requestSubmit === 'function') target.form.requestSubmit();
  else if (typeof target.click === 'function' && (target.tagName === 'A' || target.tagName === 'BUTTON')) target.click();
}}
if (k === 'Tab') {{
  const focusable = [...document.querySelectorAll('a[href],button,input,select,textarea,[tabindex]:not([tabindex="-1"])')].filter(el => !el.disabled && el.offsetParent !== null);
  const idx = focusable.indexOf(target);
  const next = focusable[(idx + 1) % Math.max(1, focusable.length)];
  if (next) next.focus();
}}
return JSON.stringify({{ ok: true }});
"#
                );
                let _ = eval_js_json(
                    rec.webview_ptr,
                    Some(HEADLESS_WORLD),
                    body,
                    Duration::from_secs(10),
                )?;
                wait_until_loaded(rec.webview_ptr, Duration::from_secs(10))?;
                read_snapshot(&pid, &rec, 40_000)
            }
            "scroll" => {
                let (pid, rec) = resolve_page_ptr(engine, page_id_opt)?;
                let body = if let Some(sel_str) = opt_str(params, "selector").filter(|s| !s.trim().is_empty()) {
                    let lit = js_literal(&json!(sel_str));
                    format!(
                        "const el = document.querySelector({lit}); if (!el) return JSON.stringify({{ err: 'No element matches selector ' + {lit} }}); el.scrollIntoView({{ block: 'center', inline: 'center' }}); return JSON.stringify({{ ok: true }});"
                    )
                } else {
                    let amount = params
                        .get("amount")
                        .and_then(Value::as_i64)
                        .unwrap_or(600)
                        .clamp(-5_000, 5_000);
                    format!("window.scrollBy(0, {amount}); return JSON.stringify({{ ok: true }});")
                };
                let out = eval_js_json(
                    rec.webview_ptr,
                    Some(HEADLESS_WORLD),
                    body,
                    Duration::from_secs(10),
                )?;
                if let Some(err) = out.get("err").and_then(Value::as_str) {
                    return Err(err.to_string());
                }
                std::thread::sleep(Duration::from_millis(200));
                read_snapshot(&pid, &rec, 40_000)
            }
            "back" | "forward" | "reload" => {
                let (pid, rec) = resolve_page_ptr(engine, page_id_opt)?;
                let timeout_ms = params
                    .get("timeout_ms")
                    .and_then(Value::as_u64)
                    .unwrap_or(15_000)
                    .clamp(1_000, 60_000);
                let wv_ptr = rec.webview_ptr;
                let act = req.action.clone();
                run_on_main(move || unsafe {
                    let wk = wv_ptr as *mut Object;
                    match act.as_str() {
                        "back" => {
                            let _: *mut Object = msg_send![wk, goBack];
                        }
                        "forward" => {
                            let _: *mut Object = msg_send![wk, goForward];
                        }
                        _ => {
                            let _: *mut Object = msg_send![wk, reload];
                        }
                    }
                })?;
                wait_until_loaded(wv_ptr, Duration::from_millis(timeout_ms))?;
                read_snapshot(&pid, &rec, 40_000)
            }
            "wait" => {
                let (pid, rec) = resolve_page_ptr(engine, page_id_opt)?;
                let sel_opt = opt_str(params, "selector").filter(|s| !s.trim().is_empty());
                let text_opt = opt_str(params, "text").filter(|s| !s.trim().is_empty());
                let url_opt = opt_str(params, "url").filter(|s| !s.trim().is_empty());
                if sel_opt.is_none() && text_opt.is_none() && url_opt.is_none() {
                    return Err("wait requires at least one of 'selector', 'text', or 'url'".to_string());
                }
                let timeout_ms = params
                    .get("timeout_ms")
                    .and_then(Value::as_u64)
                    .unwrap_or(10_000)
                    .clamp(200, 30_000);
                let sel_lit = js_literal(&json!(sel_opt));
                let text_lit = js_literal(&json!(text_opt));
                let url_lit = js_literal(&json!(url_opt));
                let check_js = format!(
                    r#"
const sel = {sel_lit}, txt = {text_lit}, urlPart = {url_lit};
let ok = true;
if (sel) {{
  const el = document.querySelector(sel);
  if (!el) ok = false;
}}
if (ok && txt) {{
  const body = String(document.body?.innerText ?? '');
  if (!body.includes(txt)) ok = false;
}}
if (ok && urlPart) {{
  if (!location.href.includes(urlPart)) ok = false;
}}
return JSON.stringify({{ matched: ok }});
"#
                );
                let started = Instant::now();
                let deadline = Duration::from_millis(timeout_ms);
                loop {
                    let res = eval_js_json(
                        rec.webview_ptr,
                        Some(HEADLESS_WORLD),
                        check_js.clone(),
                        Duration::from_secs(5),
                    )?;
                    if res.get("matched").and_then(Value::as_bool) == Some(true) {
                        let page = read_snapshot(&pid, &rec, 40_000)?;
                        return Ok(json!({
                            "matched": true,
                            "elapsed_ms": started.elapsed().as_millis() as u64,
                            "page": page
                        }));
                    }
                    if started.elapsed() >= deadline {
                        return Err(format!("Timed out waiting after {timeout_ms}ms"));
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
            "eval" => {
                let (pid, rec) = resolve_page_ptr(engine, page_id_opt)?;
                let script = req_str(params, "script")?;
                if script.len() > 32_768 {
                    return Err("script must be at most 32768 characters".to_string());
                }
                let script_lit = js_literal(&json!(script));
                let body = format!(
                    r#"
const __raw = {script_lit};
try {{
  let __fn;
  try {{
    __fn = new Function('return (async () => (' + __raw + '))()');
  }} catch (_) {{
    __fn = new Function('return (async () => {{ ' + __raw + ' }})()');
  }}
  const __val = await __fn();
  const __encoded = __val === undefined ? null : __val;
  const __json = JSON.stringify({{ ok: true, value: __encoded }});
  if (__json.length > 32768) {{
    return JSON.stringify({{ ok: true, truncated: true, value: String(__json.slice(0, 32000)) }});
  }}
  return __json;
}} catch (err) {{
  return JSON.stringify({{ ok: false, err: String(err?.stack || err?.message || err) }});
}}
"#
                );
                let out = eval_js_json(rec.webview_ptr, None, body, Duration::from_secs(15))?;
                if out.get("ok").and_then(Value::as_bool) != Some(true) {
                    return Err(out
                        .get("err")
                        .and_then(Value::as_str)
                        .unwrap_or("Evaluation failed")
                        .to_string());
                }
                Ok(json!({
                    "page_id": pid,
                    "value": out.get("value").cloned().unwrap_or(Value::Null),
                    "truncated": out.get("truncated").and_then(Value::as_bool).unwrap_or(false)
                }))
            }
            "console" => {
                let (pid, rec) = resolve_page_ptr(engine, page_id_opt)?;
                let clear = params.get("clear").and_then(Value::as_bool).unwrap_or(false);
                let body = format!(
                    r#"
const sym = Symbol.for('__hadronHeadlessTelemetry');
const store = window[sym];
const entries = store?.console ? [...store.console] : [];
if ({clear} && store?.console) store.console.length = 0;
return JSON.stringify({{ page_id: {pid_lit}, entries }});
"#,
                    pid_lit = js_literal(&json!(pid))
                );
                eval_js_json(rec.webview_ptr, None, body, Duration::from_secs(5))
            }
            "network" => {
                let (pid, rec) = resolve_page_ptr(engine, page_id_opt)?;
                let clear = params.get("clear").and_then(Value::as_bool).unwrap_or(false);
                let body = format!(
                    r#"
const sym = Symbol.for('__hadronHeadlessTelemetry');
const store = window[sym];
const entries = store?.network ? [...store.network] : [];
if ({clear} && store?.network) store.network.length = 0;
return JSON.stringify({{ page_id: {pid_lit}, entries }});
"#,
                    pid_lit = js_literal(&json!(pid))
                );
                eval_js_json(rec.webview_ptr, None, body, Duration::from_secs(5))
            }
            "viewport" => {
                let (pid, mut rec) = resolve_page_ptr(engine, page_id_opt)?;
                let w = params
                    .get("width")
                    .and_then(Value::as_u64)
                    .ok_or_else(|| "Missing numeric parameter 'width'".to_string())?
                    as u32;
                let h = params
                    .get("height")
                    .and_then(Value::as_u64)
                    .ok_or_else(|| "Missing numeric parameter 'height'".to_string())?
                    as u32;
                let (w, h) = clamp_viewport(w, h);
                let window_ptr = engine.lock().unwrap_or_else(|e| e.into_inner()).window_ptr;
                set_page_viewport_native(window_ptr, rec.webview_ptr, w, h)?;
                rec.width = w;
                rec.height = h;
                engine
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .pages
                    .insert(pid.clone(), rec);
                std::thread::sleep(Duration::from_millis(120));
                Ok(json!({ "page_id": pid, "width": w, "height": h }))
            }
            "screenshot" => {
                let (pid, rec) = resolve_page_ptr(engine, page_id_opt)?;
                let fmt = opt_str(params, "format").unwrap_or("jpeg").to_ascii_lowercase();
                let is_png = fmt == "png";
                let snap_w = rec.width.min(1280) as f64;
                let wv_ptr = rec.webview_ptr;
                let (tx, rx) = mpsc::channel::<Result<Vec<u8>, String>>();
                dispatch_to_main(move || unsafe {
                    let wk = wv_ptr as *mut Object;
                    if wk.is_null() {
                        let _ = tx.send(Err("Invalid WKWebView reference".to_string()));
                        return;
                    }
                    let cfg: *mut Object = msg_send![class!(WKSnapshotConfiguration), new];
                    let num: *mut Object = msg_send![class!(NSNumber), numberWithDouble: snap_w];
                    let _: () = msg_send![cfg, setSnapshotWidth: num];
                    let tx = Mutex::new(Some(tx));
                    let block = ConcreteBlock::new(move |image: *mut Object, err: *mut Object| {
                        let res = if !err.is_null() || image.is_null() {
                            let msg = if !err.is_null() {
                                let d: *mut Object = msg_send![err, localizedDescription];
                                obj_to_string(d)
                            } else {
                                "WebKit returned empty snapshot".to_string()
                            };
                            Err(format!("Screenshot failed: {msg}"))
                        } else {
                            let tiff: *mut Object = msg_send![image, TIFFRepresentation];
                            if tiff.is_null() {
                                Err("Failed to capture TIFFRepresentation".to_string())
                            } else {
                                let rep: *mut Object =
                                    msg_send![class!(NSBitmapImageRep), imageRepWithData: tiff];
                                if rep.is_null() {
                                    Err("Failed to create NSBitmapImageRep".to_string())
                                } else {
                                    // NSBitmapImageFileType: JPEG = 3, PNG = 4
                                    let file_type: usize = if is_png { 4 } else { 3 };
                                    let props: *mut Object = if is_png {
                                        msg_send![class!(NSDictionary), dictionary]
                                    } else {
                                        let key = nsstring("NSImageCompressionFactor");
                                        let q: *mut Object =
                                            msg_send![class!(NSNumber), numberWithDouble: 0.78f64];
                                        let dict: *mut Object = msg_send![
                                            class!(NSDictionary),
                                            dictionaryWithObject: q
                                            forKey: key
                                        ];
                                        let _: () = msg_send![key, release];
                                        dict
                                    };
                                    let data: *mut Object = msg_send![
                                        rep,
                                        representationUsingType: file_type
                                        properties: props
                                    ];
                                    if data.is_null() {
                                        Err("Failed to encode image bytes".to_string())
                                    } else {
                                        let len: usize = msg_send![data, length];
                                        let ptr: *const u8 = msg_send![data, bytes];
                                        if ptr.is_null() || len == 0 {
                                            Err("Encoded screenshot was empty".to_string())
                                        } else {
                                            Ok(std::slice::from_raw_parts(ptr, len).to_vec())
                                        }
                                    }
                                }
                            }
                        };
                        if let Some(sender) = tx.lock().ok().and_then(|mut s| s.take()) {
                            let _ = sender.send(res);
                        }
                    });
                    let block = block.copy();
                    let _: () = msg_send![
                        wk,
                        takeSnapshotWithConfiguration: cfg
                        completionHandler: &*block
                    ];
                    let _: () = msg_send![cfg, release];
                });

                let bytes = rx
                    .recv_timeout(Duration::from_secs(15))
                    .map_err(|_| "Timed out waiting for WebKit screenshot".to_string())??;
                let mime = if is_png { "image/png" } else { "image/jpeg" };
                let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
                let data_url = format!("data:{mime};base64,{b64}");
                let snap = read_snapshot(&pid, &rec, 2_000).unwrap_or_else(|_| json!({}));
                Ok(json!({
                    "page_id": pid,
                    "url": snap.get("url").cloned().unwrap_or(Value::String(String::new())),
                    "title": snap.get("title").cloned().unwrap_or(Value::String(String::new())),
                    "width": rec.width,
                    "height": rec.height,
                    "format": if is_png { "png" } else { "jpeg" },
                    "data_url": data_url
                }))
            }
            "pages" => {
                let entries: Vec<(String, PageRecord, bool)> = {
                    let guard = engine.lock().unwrap_or_else(|e| e.into_inner());
                    guard
                        .pages
                        .iter()
                        .map(|(id, rec)| {
                            (
                                id.clone(),
                                rec.clone(),
                                guard.active_page.as_deref() == Some(id.as_str()),
                            )
                        })
                        .collect()
                };
                let mut list = Vec::with_capacity(entries.len());
                for (id, rec, active) in entries {
                    let meta = read_snapshot(&id, &rec, 1_000).unwrap_or_else(|_| json!({}));
                    list.push(json!({
                        "page_id": id,
                        "url": meta.get("url").cloned().unwrap_or(Value::String(String::new())),
                        "title": meta.get("title").cloned().unwrap_or(Value::String(String::new())),
                        "width": rec.width,
                        "height": rec.height,
                        "active": active,
                    }));
                }
                Ok(json!({ "pages": list }))
            }
            "close" => {
                let closed = {
                    let mut guard = engine.lock().unwrap_or_else(|e| e.into_inner());
                    let id = match page_id_opt {
                        Some(s) if !s.trim().is_empty() => s.trim().to_string(),
                        _ => guard
                            .active_page
                            .clone()
                            .ok_or_else(|| "No headless page is open".to_string())?,
                    };
                    let rec = guard
                        .pages
                        .remove(&id)
                        .ok_or_else(|| format!("Unknown headless page_id '{id}'"))?;
                    if guard.active_page.as_deref() == Some(id.as_str()) {
                        guard.active_page = guard.pages.keys().next().cloned();
                    }
                    (id, rec)
                };
                let wv_ptr = closed.1.webview_ptr;
                let _ = run_on_main(move || unsafe {
                    let wk = wv_ptr as *mut Object;
                    if !wk.is_null() {
                        let _: () = msg_send![wk, stopLoading];
                        let _: () = msg_send![wk, removeFromSuperview];
                        let _: () = msg_send![wk, release];
                    }
                });
                Ok(json!({ "closed": closed.0 }))
            }
            "shutdown" => {
                request_shutdown(engine);
                Ok(json!({ "shutdown": true }))
            }
            other => Err(format!("Unknown headless action '{other}'")),
        }
    }

    fn request_shutdown(engine: &SharedEngine) {
        let mut guard = engine.lock().unwrap_or_else(|e| e.into_inner());
        guard.shutdown.store(true, Ordering::SeqCst);
        let ptrs: Vec<usize> = guard.pages.drain().map(|(_, r)| r.webview_ptr).collect();
        guard.active_page = None;
        drop(guard);

        dispatch_to_main(move || unsafe {
            for wv_ptr in ptrs {
                let wk = wv_ptr as *mut Object;
                if !wk.is_null() {
                    let _: () = msg_send![wk, stopLoading];
                    let _: () = msg_send![wk, removeFromSuperview];
                    let _: () = msg_send![wk, release];
                }
            }
            let app: *mut Object = msg_send![class!(NSApplication), sharedApplication];
            if !app.is_null() {
                let _: () = msg_send![app, stop: std::ptr::null::<Object>()];
                let pt = Point { x: 0.0, y: 0.0 };
                let dummy: *mut Object = msg_send![
                    class!(NSEvent),
                    otherEventWithType: 15usize
                    location: pt
                    modifierFlags: 0usize
                    timestamp: 0.0f64
                    windowNumber: 0isize
                    context: std::ptr::null::<Object>()
                    subtype: 0i16
                    data1: 0isize
                    data2: 0isize
                ];
                if !dummy.is_null() {
                    let _: () = msg_send![app, postEvent: dummy atStart: YES];
                }
            }
        });
    }

    fn process_line(engine: &SharedEngine, line: &str) -> (HeadlessResponse, bool) {
        match serde_json::from_str::<HeadlessRequest>(line) {
            Ok(req) => {
                let is_shutdown = req.action == "shutdown";
                match dispatch_action(engine, &req) {
                    Ok(result) => (
                        HeadlessResponse {
                            id: req.id,
                            ok: true,
                            result: Some(result),
                            error: None,
                        },
                        is_shutdown,
                    ),
                    Err(msg) => (
                        HeadlessResponse {
                            id: req.id,
                            ok: false,
                            result: None,
                            error: Some(msg),
                        },
                        false,
                    ),
                }
            }
            Err(e) => (
                HeadlessResponse {
                    id: Value::Null,
                    ok: false,
                    result: None,
                    error: Some(format!("Invalid JSON request: {e}")),
                },
                false,
            ),
        }
    }

    fn write_response(out: &mut impl Write, resp: &HeadlessResponse) -> io::Result<()> {
        serde_json::to_writer(&mut *out, resp)
            .map_err(|e| io::Error::new(io::ErrorKind::Other, e))?;
        out.write_all(b"\n")?;
        out.flush()
    }

    fn serve_stdio(engine: SharedEngine) {
        let stdin = io::stdin();
        let stdout = io::stdout();
        let mut out = BufWriter::new(stdout.lock());
        for line in stdin.lock().lines() {
            let Ok(line) = line else { break };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let (resp, should_stop) = process_line(&engine, trimmed);
            if write_response(&mut out, &resp).is_err() || should_stop {
                break;
            }
        }
        request_shutdown(&engine);
    }

    fn handle_unix_client(engine: SharedEngine, stream: UnixStream) {
        let Ok(reader_stream) = stream.try_clone() else {
            return;
        };
        let mut writer = BufWriter::new(stream);
        let reader = BufReader::new(reader_stream);
        for line in reader.lines() {
            let Ok(line) = line else { break };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let (resp, should_stop) = process_line(&engine, trimmed);
            if write_response(&mut writer, &resp).is_err() || should_stop {
                break;
            }
        }
    }

    fn serve_socket(engine: SharedEngine, path: PathBuf) {
        let _ = std::fs::remove_file(&path);
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let Ok(listener) = UnixListener::bind(&path) else {
            request_shutdown(&engine);
            return;
        };
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
        let _ = listener.set_nonblocking(true);

        while !engine.lock().unwrap_or_else(|e| e.into_inner()).shutdown.load(Ordering::SeqCst) {
            match listener.accept() {
                Ok((stream, _)) => {
                    let _ = stream.set_nonblocking(false);
                    let eng = Arc::clone(&engine);
                    std::thread::spawn(move || handle_unix_client(eng, stream));
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(25));
                }
                Err(_) => break,
            }
        }
        let _ = std::fs::remove_file(&path);
    }

    pub fn run_headless(cfg: HeadlessConfig) -> i32 {
        unsafe {
            let pool: *mut Object = msg_send![class!(NSAutoreleasePool), new];
            let app: *mut Object = msg_send![class!(NSApplication), sharedApplication];
            // NSApplicationActivationPolicyProhibited (2): no Dock icon, no menu bar, zero focus steal.
            let _: BOOL = msg_send![app, setActivationPolicy: 2isize];

            let win_rect = Rect {
                origin: Point {
                    x: -16000.0,
                    y: -16000.0,
                },
                size: Size {
                    width: cfg.width as f64,
                    height: cfg.height as f64,
                },
            };
            let win_alloc: *mut Object = msg_send![class!(NSWindow), alloc];
            // styleMask = 0 (borderless), backing = 2 (NSBackingStoreBuffered), defer = NO.
            let win: *mut Object = msg_send![
                win_alloc,
                initWithContentRect: win_rect
                styleMask: 0usize
                backing: 2usize
                defer: NO
            ];
            if win.is_null() {
                if !pool.is_null() {
                    let _: () = msg_send![pool, drain];
                }
                return 1;
            }
            let _: () = msg_send![win, setAlphaValue: 0.001f64];
            let _: () = msg_send![win, setIgnoresMouseEvents: YES];
            let _: () = msg_send![win, setReleasedWhenClosed: NO];
            let _: () = msg_send![win, orderBack: std::ptr::null::<Object>()];

            let engine = Arc::new(Mutex::new(EngineState {
                window_ptr: win as usize,
                default_width: cfg.width,
                default_height: cfg.height,
                pages: HashMap::new(),
                active_page: None,
                seq: 0,
                shutdown: AtomicBool::new(false),
            }));

            let worker_engine = Arc::clone(&engine);
            let sock = cfg.socket.clone();
            std::thread::spawn(move || {
                if let Some(path) = sock {
                    serve_socket(worker_engine, path);
                } else {
                    serve_stdio(worker_engine);
                }
            });

            let _: () = msg_send![app, run];
            let _: () = msg_send![win, close];
            if !pool.is_null() {
                let _: () = msg_send![pool, drain];
            }
            0
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_only_http_and_https_urls() {
        assert_eq!(
            validate_headless_url("  http://localhost:3000/app  ").unwrap(),
            "http://localhost:3000/app"
        );
        assert_eq!(
            validate_headless_url("https://example.com").unwrap(),
            "https://example.com"
        );
        assert!(validate_headless_url("").is_err());
        assert!(validate_headless_url("file:///etc/passwd").is_err());
        assert!(validate_headless_url("javascript:alert(1)").is_err());
        assert!(validate_headless_url("tauri://localhost").is_err());
        assert!(validate_headless_url("https://example.com/\n").is_err());
    }

    #[test]
    fn clamps_viewport_dimensions() {
        assert_eq!(clamp_viewport(100, 100), (MIN_WIDTH, MIN_HEIGHT));
        assert_eq!(clamp_viewport(9999, 9999), (MAX_WIDTH, MAX_HEIGHT));
        assert_eq!(clamp_viewport(1440, 900), (1440, 900));
    }

    #[test]
    fn parses_cli_flags_and_defaults() {
        let def = parse_headless_args(Vec::<String>::new().into_iter()).unwrap();
        assert_eq!(def, HeadlessConfig::default());

        let custom = parse_headless_args(
            ["--socket", "/tmp/h.sock", "--width", "390", "--height", "844"]
                .into_iter()
                .map(String::from),
        )
        .unwrap();
        assert_eq!(custom.socket, Some(PathBuf::from("/tmp/h.sock")));
        assert_eq!(custom.width, 390);
        assert_eq!(custom.height, 844);

        assert!(parse_headless_args(["--width", "abc"].into_iter().map(String::from)).is_err());
        assert!(parse_headless_args(["--bogus"].into_iter().map(String::from)).is_err());
    }

    #[test]
    fn checks_allowed_keys_and_request_deserialization() {
        assert!(is_allowed_key("Enter"));
        assert!(is_allowed_key("Escape"));
        assert!(!is_allowed_key("F12"));

        let req: HeadlessRequest = serde_json::from_str(
            r#"{"id":7,"action":"open","params":{"url":"http://127.0.0.1:8080"}}"#,
        )
        .unwrap();
        assert_eq!(req.id, json!(7));
        assert_eq!(req.action, "open");
        assert_eq!(req.params["url"], "http://127.0.0.1:8080");
    }
}

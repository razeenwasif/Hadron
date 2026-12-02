//! Site permissions (BACKLOG #38, extending #58).
//!
//! A per-site, per-kind permission store for camera / microphone / geolocation /
//! notifications (+ clipboard, others), plus the legacy global "block all"
//! switch from #58. A remembered **Allow**/**Deny** short-circuits the engine on
//! WebView2 via `PermissionRequested`. The **Ask** (default) case shows a
//! Flux-styled prompt: the event is deferred (`GetDeferral`), a
//! `flux://permission-ask` event carries `{id, host, kind}` to the shell, and
//! the chrome's permission bar answers via `permission_answer`, which completes
//! the deferral on the main thread (COM objects stay on the UI thread — the
//! pending registry is a main-thread `thread_local`). The frontend manager
//! (`flux://permissions`) lists every remembered decision.
//!
//! Decisions persist to `permissions.json`. The policy resolution is a pure
//! function ([`PermState::effective`]) so it's unit-tested independent of the
//! Windows COM wiring (which can only run on Windows).

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};

use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use tauri::webview::Webview;
use tauri::{AppHandle, State};

/// The permission kinds Flux surfaces. Anything else from the engine maps to
/// [`PermKind::Other`].
#[derive(Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Debug, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum PermKind {
    Camera,
    Microphone,
    Geolocation,
    Notifications,
    ClipboardRead,
    LocalNetwork,
    Other,
}

/// What the user decided for a (site, kind). `Ask` = no remembered decision, so
/// the engine's own prompt is shown.
#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Debug, Default, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum PermDecision {
    #[default]
    Ask,
    Allow,
    Deny,
}

/// The resolved action for a live request.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Effective {
    Allow,
    Deny,
    /// Leave it to the engine's native prompt.
    Prompt,
}

/// One remembered decision, for the manager UI + persistence.
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq, specta::Type)]
pub struct SitePerm {
    pub host: String,
    pub kind: PermKind,
    pub decision: PermDecision,
}

/// A live Ask, sent to the shell as the `flux://permission-ask` payload. The
/// shell answers with `permission_answer(id, …)`.
#[derive(Clone, Serialize, Debug, specta::Type)]
pub struct PermAsk {
    pub id: u64,
    pub host: String,
    pub kind: PermKind,
}

pub struct PermState {
    /// Legacy global hardening (#58): when on, every request is denied.
    block: AtomicBool,
    decisions: RwLock<HashMap<(String, PermKind), PermDecision>>,
    path: Option<PathBuf>,
}

impl Default for PermState {
    fn default() -> Self {
        Self::new()
    }
}

impl PermState {
    pub fn new() -> Self {
        Self {
            block: AtomicBool::new(false),
            decisions: RwLock::new(HashMap::new()),
            path: None,
        }
    }

    /// Load remembered decisions from disk (missing/corrupt → empty).
    pub fn restore(path: PathBuf) -> Self {
        let decisions = std::fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str::<Vec<SitePerm>>(&s).ok())
            .map(|v| {
                v.into_iter()
                    .map(|p| ((p.host, p.kind), p.decision))
                    .collect()
            })
            .unwrap_or_default();
        // The global block used to reset to off on every launch: failing open.
        let block = std::fs::read_to_string(block_path(&path)).is_ok_and(|s| s.trim() == "1");
        Self {
            block: AtomicBool::new(block),
            decisions: RwLock::new(decisions),
            path: Some(path),
        }
    }

    pub fn blocking(&self) -> bool {
        self.block.load(Ordering::Relaxed)
    }

    fn set_block(&self, on: bool) {
        self.block.store(on, Ordering::Relaxed);
        if let Some(path) = &self.path {
            crate::persist::queue_text(
                &block_path(path),
                if on { "1" } else { "0" },
                crate::persist::Durability::Barrier,
            );
        }
    }

    /// The remembered decision for a (host, kind), or `Ask`.
    pub fn decision_for(&self, host: &str, kind: PermKind) -> PermDecision {
        self.decisions
            .read()
            .get(&(host.to_string(), kind))
            .copied()
            .unwrap_or_default()
    }

    /// Resolve what to actually do with a request. Global block wins; otherwise
    /// the remembered decision; otherwise prompt. Pure — unit-tested.
    pub fn effective(&self, host: &str, kind: PermKind) -> Effective {
        if self.blocking() {
            return Effective::Deny;
        }
        match self.decision_for(host, kind) {
            PermDecision::Allow => Effective::Allow,
            PermDecision::Deny => Effective::Deny,
            PermDecision::Ask => Effective::Prompt,
        }
    }

    /// Remember a decision (or forget it when set back to `Ask`), then persist.
    pub fn set(&self, host: String, kind: PermKind, decision: PermDecision) {
        {
            let mut d = self.decisions.write();
            if decision == PermDecision::Ask {
                d.remove(&(host, kind));
            } else {
                d.insert((host, kind), decision);
            }
        }
        self.persist();
    }

    /// Forget every decision for a host.
    pub fn clear_host(&self, host: &str) {
        self.decisions.write().retain(|(h, _), _| h != host);
        self.persist();
    }

    pub fn clear_all(&self) {
        self.decisions.write().clear();
        self.persist();
    }

    /// All remembered decisions, host-then-kind sorted (stable UI order).
    pub fn list(&self) -> Vec<SitePerm> {
        let mut v: Vec<SitePerm> = self
            .decisions
            .read()
            .iter()
            .map(|((host, kind), decision)| SitePerm {
                host: host.clone(),
                kind: *kind,
                decision: *decision,
            })
            .collect();
        v.sort_by(|a, b| {
            a.host
                .cmp(&b.host)
                .then_with(|| format!("{:?}", a.kind).cmp(&format!("{:?}", b.kind)))
        });
        v
    }

    fn persist(&self) {
        let Some(path) = &self.path else { return };
        crate::persist::queue_json_pretty(path, &self.list(), crate::persist::Durability::Barrier);
    }
}

/// Asks sent to the shell and not yet answered. A page setup opened (boot.rs)
/// can ask before the shell is listening, and an event nobody hears is gone:
/// the request then sat deferred with no bar to answer it. The shell takes the
/// page over once it listens, and [`replay_asks`] sends these again then.
static UNANSWERED: std::sync::Mutex<Vec<PermAsk>> = std::sync::Mutex::new(Vec::new());

fn unanswered() -> std::sync::MutexGuard<'static, Vec<PermAsk>> {
    UNANSWERED.lock().unwrap_or_else(|e| e.into_inner())
}

// Only WebView2 defers a request to Flux's own bar; elsewhere nothing asks.
#[cfg_attr(not(windows), allow(dead_code))]
fn asked(ask: &PermAsk) {
    unanswered().push(ask.clone());
}

#[cfg_attr(not(windows), allow(dead_code))]
fn answered(id: u64) {
    unanswered().retain(|a| a.id != id);
}

/// Send every unanswered Ask to the shell again. The bar's queue ignores an id
/// it already holds, so one the shell did hear isn't shown twice.
pub(crate) fn replay_asks(app: &AppHandle) {
    use tauri::Emitter;
    let asks = unanswered().clone();
    for ask in asks {
        let _ = app.emit("flux://permission-ask", ask);
    }
}

/// The global block's file, next to the decisions file.
fn block_path(decisions: &std::path::Path) -> PathBuf {
    decisions.with_file_name("permissions-block.txt")
}

/// Install the PermissionRequested handler on a freshly-created tab webview.
pub fn install(app: &AppHandle, webview: &Webview) {
    #[cfg(windows)]
    win::install(app.clone(), webview);
    #[cfg(target_os = "macos")]
    mac::install(app, webview);
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = (app, webview);
    }
}

/// macOS camera and microphone (audit S12). Wry's UI delegate answers every
/// `requestMediaCapturePermissionForOrigin` with Grant, so once macOS had let
/// Flux use the camera, any page, frame or peek got it with no prompt and a
/// remembered Block did nothing. This replaces that one method, once, on
/// wry's delegate class: the global block and remembered decisions apply;
/// otherwise WebKit's own prompt asks (the Windows path shows Flux's bar);
/// a Tor tab is always refused.
#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use objc::declare::ClassDecl;
    use objc::runtime::{self, Class, Imp, Object, Sel, NO, YES};
    use objc::{class, msg_send, sel, sel_impl, Encode, Encoding};
    use std::cell::RefCell;
    use std::ffi::{c_void, CStr, CString};
    use std::sync::atomic::AtomicBool;
    use std::sync::OnceLock;
    use tauri::Manager;

    extern "C" {
        fn _Block_copy(aBlock: *const c_void) -> *mut c_void;
        fn _Block_release(aBlock: *const c_void);
    }

    static APP: OnceLock<AppHandle> = OnceLock::new();
    static HOOKED: AtomicBool = AtomicBool::new(false);
    static POPUP_DELEGATE_CLS: OnceLock<usize> = OnceLock::new();

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Point {
        x: f64,
        y: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Size {
        width: f64,
        height: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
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

    struct PopupEntry {
        window: usize,
        webview: usize,
        delegate: usize,
        parent_window: usize,
    }

    thread_local! {
        static POPUPS: RefCell<Vec<PopupEntry>> = const { RefCell::new(Vec::new()) };
    }

    type MediaFn =
        extern "C" fn(&Object, Sel, *mut Object, *mut Object, *mut Object, isize, *mut Object);
    type OpenPanelFn =
        extern "C" fn(&Object, Sel, *mut Object, *mut Object, *mut Object, *mut Object);
    type CreateWebViewFn =
        extern "C" fn(&Object, Sel, *mut Object, *mut Object, *mut Object, *mut Object) -> *mut Object;

    // WKPermissionDecision
    const PROMPT: isize = 0;
    const GRANT: isize = 1;
    const DENY: isize = 2;

    pub fn install(app: &AppHandle, webview: &Webview) {
        let _ = APP.set(app.clone());
        let _ = webview.with_webview(|p| unsafe { hook(p.inner() as *mut Object) });
    }

    unsafe fn hook(wk: *mut Object) {
        if wk.is_null() {
            return;
        }
        let delegate: *mut Object = msg_send![wk, UIDelegate];
        if delegate.is_null() {
            return;
        }
        if !HOOKED.load(Ordering::Relaxed) {
            let cls = runtime::object_getClass(delegate) as *mut Class;
            let name = CStr::from_ptr(runtime::class_getName(cls)).to_string_lossy();
            if !name.contains("UIDelegate") {
                tracing::warn!(target: "flux::permissions", %name, "camera/mic left to the engine: unexpected UI delegate");
                return;
            }
            let sel = sel!(webView:requestMediaCapturePermissionForOrigin:initiatedByFrame:type:decisionHandler:);
            let imp = std::mem::transmute::<MediaFn, Imp>(media);
            let m = runtime::class_getInstanceMethod(cls, sel) as *mut runtime::Method;
            if m.is_null() {
                runtime::class_addMethod(cls, sel, imp, c"v@:@@@q@?".as_ptr());
            } else {
                runtime::method_setImplementation(m, imp);
            }

            let panel_sel =
                sel!(webView:runOpenPanelWithParameters:initiatedByFrame:completionHandler:);
            let panel_imp = std::mem::transmute::<OpenPanelFn, Imp>(run_open_panel);
            let pm = runtime::class_getInstanceMethod(cls, panel_sel) as *mut runtime::Method;
            if pm.is_null() {
                runtime::class_addMethod(cls, panel_sel, panel_imp, c"v@:@@@@?".as_ptr());
            } else {
                runtime::method_setImplementation(pm, panel_imp);
            }

            let popup_sel =
                sel!(webView:createWebViewWithConfiguration:forNavigationAction:windowFeatures:);
            let popup_imp = std::mem::transmute::<CreateWebViewFn, Imp>(create_popup_webview);
            let cm = runtime::class_getInstanceMethod(cls, popup_sel) as *mut runtime::Method;
            if cm.is_null() {
                runtime::class_addMethod(cls, popup_sel, popup_imp, c"@@:@@@@".as_ptr());
            } else {
                runtime::method_setImplementation(cm, popup_imp);
            }

            HOOKED.store(true, Ordering::Relaxed);
            tracing::info!(
                target: "flux::permissions",
                "camera, microphone, async file open panel, and OAuth popups follow Flux's UIDelegate"
            );
        }
        // WebKit notes which optional methods a delegate has when it is set.
        let _: () = msg_send![wk, setUIDelegate: delegate];
    }

    /// Replace wry's blocking `NSOpenPanel::runModal()` with an async sheet /
    /// modeless panel (`beginSheetModalForWindow:completionHandler:`) so the
    /// WebKit main runloop and responder chain deliver chosen URLs cleanly.
    extern "C" fn run_open_panel(
        _this: &Object,
        _cmd: Sel,
        webview: *mut Object,
        params: *mut Object,
        _frame: *mut Object,
        handler: *mut Object,
    ) {
        unsafe {
            if handler.is_null() {
                return;
            }
            let copied_handler = _Block_copy(handler as *const c_void);
            if copied_handler.is_null() {
                let complete = &*(handler as *const block::Block<(*mut Object,), ()>);
                complete.call((std::ptr::null_mut(),));
                return;
            }

            let panel: *mut Object = msg_send![class!(NSOpenPanel), openPanel];
            if panel.is_null() {
                let complete = &*(copied_handler as *const block::Block<(*mut Object,), ()>);
                complete.call((std::ptr::null_mut(),));
                _Block_release(copied_handler);
                return;
            }

            let _: () = msg_send![panel, setCanChooseFiles: YES];
            let _: () = msg_send![panel, setResolvesAliases: YES];
            if !params.is_null() {
                let allow_multi: runtime::BOOL = msg_send![params, allowsMultipleSelection];
                let allow_dirs: runtime::BOOL = msg_send![params, allowsDirectories];
                let _: () = msg_send![panel, setAllowsMultipleSelection: allow_multi];
                let _: () = msg_send![panel, setCanChooseDirectories: allow_dirs];
            }

            let retained_panel: *mut Object = msg_send![panel, retain];
            let panel_ptr = retained_panel as usize;
            let handler_ptr = copied_handler as usize;

            let completion = block::ConcreteBlock::new(move |response: isize| {
                let p = panel_ptr as *mut Object;
                let h = handler_ptr as *const c_void;
                let complete = &*(h as *const block::Block<(*mut Object,), ()>);
                if response == 1 {
                    let urls: *mut Object = msg_send![p, URLs];
                    let count: usize = if urls.is_null() {
                        0
                    } else {
                        msg_send![urls, count]
                    };
                    tracing::info!(target: "flux::permissions", count, "file upload panel completed");
                    complete.call((urls,));
                } else {
                    tracing::debug!(target: "flux::permissions", "file upload panel cancelled");
                    complete.call((std::ptr::null_mut(),));
                }
                let _: () = msg_send![p, release];
                _Block_release(h);
            })
            .copy();

            let win: *mut Object = if webview.is_null() {
                std::ptr::null_mut()
            } else {
                msg_send![webview, window]
            };
            let completion_ptr: &block::Block<(isize,), ()> = &completion;
            if !win.is_null() {
                let _: () = msg_send![
                    panel,
                    beginSheetModalForWindow: win
                    completionHandler: completion_ptr
                ];
            } else {
                let _: () = msg_send![panel, beginWithCompletionHandler: completion_ptr];
            }
        }
    }

    /// A Tor tab: its WebRTC is switched off in the engine (tor::disable_webrtc).
    unsafe fn is_tor(wk: *mut Object) -> bool {
        let config: *mut Object = msg_send![wk, configuration];
        if config.is_null() {
            return false;
        }
        let prefs: *mut Object = msg_send![config, preferences];
        if prefs.is_null() {
            return false;
        }
        let can: runtime::BOOL = msg_send![prefs, respondsToSelector: sel!(_peerConnectionEnabled)];
        if can == NO {
            return false;
        }
        let on: runtime::BOOL = msg_send![prefs, _peerConnectionEnabled];
        on == NO
    }

    unsafe fn ns_string(s: *mut Object) -> String {
        if s.is_null() {
            return String::new();
        }
        let p: *const std::os::raw::c_char = msg_send![s, UTF8String];
        if p.is_null() {
            String::new()
        } else {
            CStr::from_ptr(p).to_string_lossy().into_owned()
        }
    }

    extern "C" fn media(
        _this: &Object,
        _cmd: Sel,
        webview: *mut Object,
        origin: *mut Object,
        _frame: *mut Object,
        capture: isize,
        handler: *mut Object,
    ) {
        unsafe {
            if handler.is_null() {
                return;
            }
            let decide = &*(handler as *const block::Block<(isize,), ()>);
            if !webview.is_null() && is_tor(webview) {
                decide.call((DENY,));
                return;
            }
            let host = if origin.is_null() {
                String::new()
            } else {
                ns_string(msg_send![origin, host]).to_ascii_lowercase()
            };
            let Some(state) = APP.get().and_then(|a| a.try_state::<PermState>()) else {
                decide.call((PROMPT,));
                return;
            };
            // WKMediaCaptureType: camera, microphone, both.
            let kinds: &[PermKind] = match capture {
                0 => &[PermKind::Camera],
                1 => &[PermKind::Microphone],
                _ => &[PermKind::Camera, PermKind::Microphone],
            };
            let decisions: Vec<Effective> =
                kinds.iter().map(|k| state.effective(&host, *k)).collect();
            let answer = decision(&decisions);
            decide.call((answer,));
        }
    }

    /// Any Deny refuses; all Allow grants; otherwise WebKit asks.
    pub(super) fn decision(each: &[Effective]) -> isize {
        if each.contains(&Effective::Deny) {
            DENY
        } else if !each.is_empty() && each.iter().all(|e| *e == Effective::Allow) {
            GRANT
        } else {
            PROMPT
        }
    }

    unsafe fn popup_delegate_class() -> *const Class {
        let ptr = *POPUP_DELEGATE_CLS.get_or_init(|| {
            if let Some(mut decl) = ClassDecl::new("FluxPopupDelegate", class!(NSObject)) {
                decl.add_method(
                    sel!(webViewDidClose:),
                    popup_webview_did_close as extern "C" fn(&Object, Sel, *mut Object),
                );
                decl.add_method(
                    sel!(windowWillClose:),
                    popup_window_will_close as extern "C" fn(&Object, Sel, *mut Object),
                );
                decl.add_method(
                    sel!(webView:createWebViewWithConfiguration:forNavigationAction:windowFeatures:),
                    create_popup_webview as CreateWebViewFn,
                );
                decl.register() as *const Class as usize
            } else {
                class!(FluxPopupDelegate) as *const Class as usize
            }
        });
        ptr as *const Class
    }

    extern "C" fn popup_webview_did_close(_this: &Object, _cmd: Sel, wv: *mut Object) {
        if wv.is_null() {
            return;
        }
        let target_win = POPUPS.with(|p| {
            p.borrow()
                .iter()
                .find(|e| e.webview == wv as usize)
                .map(|e| e.window)
        });
        if let Some(win_ptr) = target_win {
            unsafe {
                let win = win_ptr as *mut Object;
                if !win.is_null() {
                    let _: () = msg_send![win, close];
                }
            }
        }
    }

    extern "C" fn popup_window_will_close(_this: &Object, _cmd: Sel, note: *mut Object) {
        if note.is_null() {
            return;
        }
        unsafe {
            let win: *mut Object = msg_send![note, object];
            if win.is_null() {
                return;
            }
            let entry = POPUPS.with(|p| {
                let mut list = p.borrow_mut();
                list.iter()
                    .position(|e| e.window == win as usize)
                    .map(|idx| list.remove(idx))
            });
            if let Some(e) = entry {
                let pwv = e.webview as *mut Object;
                let pwin = e.window as *mut Object;
                let pdel = e.delegate as *mut Object;
                let parent = e.parent_window as *mut Object;
                if !pwv.is_null() {
                    let _: () = msg_send![pwv, setUIDelegate: std::ptr::null_mut::<Object>()];
                    let _: () = msg_send![pwv, removeFromSuperview];
                    let _: () = msg_send![pwv, release];
                }
                if !pwin.is_null() {
                    let _: () = msg_send![pwin, setDelegate: std::ptr::null_mut::<Object>()];
                    let _: () = msg_send![pwin, release];
                }
                if !pdel.is_null() {
                    let _: () = msg_send![pdel, release];
                }
                if !parent.is_null() {
                    let _: () = msg_send![parent, makeKeyAndOrderFront: std::ptr::null_mut::<Object>()];
                }
            }
        }
    }

    extern "C" fn create_popup_webview(
        _this: &Object,
        _cmd: Sel,
        parent_wv: *mut Object,
        configuration: *mut Object,
        action: *mut Object,
        window_features: *mut Object,
    ) -> *mut Object {
        unsafe {
            if parent_wv.is_null() || configuration.is_null() {
                return std::ptr::null_mut();
            }

            let mut url_str = String::new();
            if !action.is_null() {
                let req: *mut Object = msg_send![action, request];
                if !req.is_null() {
                    let ns_url: *mut Object = msg_send![req, URL];
                    if !ns_url.is_null() {
                        let abs: *mut Object = msg_send![ns_url, absoluteString];
                        url_str = ns_string(abs);
                    }
                }
            }
            let lower = url_str.to_ascii_lowercase();
            if lower.starts_with("flux://")
                || lower.starts_with("tauri://")
                || lower.starts_with("http://tauri.localhost")
                || lower.starts_with("https://tauri.localhost")
            {
                return std::ptr::null_mut();
            }

            let (fw, fh, fx, fy): (Option<f64>, Option<f64>, Option<f64>, Option<f64>) =
                if window_features.is_null() {
                    (None, None, None, None)
                } else {
                    let w_obj: *mut Object = msg_send![window_features, width];
                    let h_obj: *mut Object = msg_send![window_features, height];
                    let x_obj: *mut Object = msg_send![window_features, x];
                    let y_obj: *mut Object = msg_send![window_features, y];
                    (
                        if w_obj.is_null() { None } else { Some(msg_send![w_obj, doubleValue]) },
                        if h_obj.is_null() { None } else { Some(msg_send![h_obj, doubleValue]) },
                        if x_obj.is_null() { None } else { Some(msg_send![x_obj, doubleValue]) },
                        if y_obj.is_null() { None } else { Some(msg_send![y_obj, doubleValue]) },
                    )
                };

            let width = fw.unwrap_or(520.0_f64).clamp(360.0, 1200.0);
            let height = fh.unwrap_or(680.0_f64).clamp(420.0, 920.0);
            let parent_win: *mut Object = msg_send![parent_wv, window];
            let (origin_x, origin_y) = if !parent_win.is_null() {
                let pframe: Rect = msg_send![parent_win, frame];
                let screen: *mut Object = msg_send![parent_win, screen];
                let sframe: Rect = if !screen.is_null() {
                    msg_send![screen, frame]
                } else {
                    Rect {
                        origin: Point { x: 0.0, y: 0.0 },
                        size: Size { width: 1440.0, height: 900.0 },
                    }
                };
                let x = fx.unwrap_or_else(|| pframe.origin.x + (pframe.size.width - width) * 0.5);
                let y = fy
                    .map(|top| sframe.origin.y + sframe.size.height - top - height)
                    .unwrap_or_else(|| pframe.origin.y + (pframe.size.height - height) * 0.5);
                (x, y)
            } else {
                (fx.unwrap_or(200.0), fy.unwrap_or(160.0))
            };

            let content_rect = Rect {
                origin: Point { x: origin_x, y: origin_y },
                size: Size { width, height },
            };

            let ns_win_alloc: *mut Object = msg_send![class!(NSWindow), alloc];
            // NSWindowStyleMask: Titled (1) | Closable (2) | Miniaturizable (4) | Resizable (8) = 15.
            let style_mask: usize = 15;
            let ns_win: *mut Object = msg_send![
                ns_win_alloc,
                initWithContentRect: content_rect
                styleMask: style_mask
                backing: 2usize
                defer: NO
            ];
            if ns_win.is_null() {
                return std::ptr::null_mut();
            }
            let _: () = msg_send![ns_win, setReleasedWhenClosed: NO];

            let title = tauri::Url::parse(&url_str)
                .ok()
                .and_then(|u| u.host_str().map(str::to_string))
                .filter(|h| !h.is_empty())
                .unwrap_or_else(|| "Sign in".to_string());
            if let Ok(c_title) = CString::new(title) {
                let ns_title: *mut Object = msg_send![class!(NSString), stringWithUTF8String: c_title.as_ptr()];
                if !ns_title.is_null() {
                    let _: () = msg_send![ns_win, setTitle: ns_title];
                }
            }

            if !parent_win.is_null() {
                let appearance: *mut Object = msg_send![parent_win, appearance];
                if !appearance.is_null() {
                    let _: () = msg_send![ns_win, setAppearance: appearance];
                }
            }

            let content_bounds = Rect {
                origin: Point { x: 0.0, y: 0.0 },
                size: Size { width, height },
            };
            let wk_alloc: *mut Object = msg_send![class!(WKWebView), alloc];
            let popup_wv: *mut Object = msg_send![wk_alloc, initWithFrame: content_bounds configuration: configuration];
            if popup_wv.is_null() {
                let _: () = msg_send![ns_win, release];
                return std::ptr::null_mut();
            }

            let ua: *mut Object = msg_send![parent_wv, customUserAgent];
            if !ua.is_null() {
                let _: () = msg_send![popup_wv, setCustomUserAgent: ua];
            }
            // NSViewWidthSizable (2) | NSViewHeightSizable (16) = 18.
            let _: () = msg_send![popup_wv, setAutoresizingMask: 18usize];

            let del_cls = popup_delegate_class();
            let popup_del: *mut Object = msg_send![del_cls, new];
            let _: () = msg_send![popup_wv, setUIDelegate: popup_del];
            let _: () = msg_send![ns_win, setDelegate: popup_del];
            let _: () = msg_send![ns_win, setContentView: popup_wv];
            let _: () = msg_send![ns_win, makeKeyAndOrderFront: std::ptr::null_mut::<Object>()];

            POPUPS.with(|p| {
                p.borrow_mut().push(PopupEntry {
                    window: ns_win as usize,
                    webview: popup_wv as usize,
                    delegate: popup_del as usize,
                    parent_window: parent_win as usize,
                });
            });

            let _: *mut Object = msg_send![popup_wv, retain];
            msg_send![popup_wv, autorelease]
        }
    }
}

// ─── Commands ────────────────────────────────────────────────────────────────

#[tauri::command]
pub fn permissions_status(state: State<'_, PermState>) -> bool {
    state.blocking()
}

#[tauri::command]
pub fn permissions_set_block(state: State<'_, PermState>, on: bool) {
    state.set_block(on);
}

/// Every remembered per-site decision (for the manager UI).
#[tauri::command]
pub fn permissions_list(state: State<'_, PermState>) -> Vec<SitePerm> {
    state.list()
}

#[tauri::command]
pub fn permissions_set(
    state: State<'_, PermState>,
    host: String,
    kind: PermKind,
    decision: PermDecision,
) {
    state.set(host, kind, decision);
}

#[tauri::command]
pub fn permissions_clear_host(state: State<'_, PermState>, host: String) {
    state.clear_host(&host);
}

#[tauri::command]
pub fn permissions_clear_all(state: State<'_, PermState>) {
    state.clear_all();
}

/// Answer a deferred Ask from the chrome's permission bar. `remember` writes
/// the decision to the store, so the engine short-circuits next time; without
/// it the answer applies to this one request. Completing the deferral must
/// happen on the UI thread that owns the COM objects.
#[tauri::command]
pub fn permission_answer(
    app: AppHandle,
    state: State<'_, PermState>,
    id: u64,
    host: String,
    kind: PermKind,
    allow: bool,
    remember: bool,
) {
    if remember && !host.is_empty() {
        state.set(
            host,
            kind,
            if allow {
                PermDecision::Allow
            } else {
                PermDecision::Deny
            },
        );
    }
    #[cfg(windows)]
    {
        let _ = app.run_on_main_thread(move || win::resolve_ask(id, allow));
    }
    #[cfg(not(windows))]
    {
        let _ = (app, id, allow);
    }
}

/// Host of a URL (`https://a.b/c` → `a.b`), dependency-free.
pub fn host_of(url: &str) -> Option<&str> {
    let after = url.split("://").nth(1).unwrap_or(url);
    let host = after.split(['/', '?', '#']).next()?;
    let host = host.rsplit('@').next()?.split(':').next().unwrap_or("");
    (!host.is_empty()).then_some(host)
}

#[cfg(windows)]
mod win {
    use std::cell::RefCell;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicU64, Ordering};

    use tauri::webview::Webview;
    use tauri::{AppHandle, Emitter, Manager};
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Deferral, ICoreWebView2PermissionRequestedEventArgs,
        ICoreWebView2PermissionRequestedEventArgs3, COREWEBVIEW2_PERMISSION_KIND,
        COREWEBVIEW2_PERMISSION_KIND_CAMERA, COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ,
        COREWEBVIEW2_PERMISSION_KIND_GEOLOCATION, COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
        COREWEBVIEW2_PERMISSION_KIND_NOTIFICATIONS, COREWEBVIEW2_PERMISSION_STATE_ALLOW,
        COREWEBVIEW2_PERMISSION_STATE_DENY,
    };
    use webview2_com::PermissionRequestedEventHandler;
    use windows::core::{Interface, PWSTR};

    use super::{Effective, PermAsk, PermKind, PermState};

    /// Monotonic ids for deferred Asks (shared across webviews).
    static NEXT_ASK: AtomicU64 = AtomicU64::new(1);

    thread_local! {
        /// Deferred Asks awaiting the user's answer. COM objects are not `Send`
        /// — every touch (the event handler, and `resolve_ask` via
        /// `run_on_main_thread`) happens on the UI thread, so a plain
        /// `thread_local` map is sound and lock-free.
        static PENDING: RefCell<HashMap<u64, (ICoreWebView2PermissionRequestedEventArgs, ICoreWebView2Deferral)>> =
            RefCell::new(HashMap::new());
    }

    fn map_kind(k: i32) -> PermKind {
        match k {
            x if x == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE.0 => PermKind::Microphone,
            x if x == COREWEBVIEW2_PERMISSION_KIND_CAMERA.0 => PermKind::Camera,
            x if x == COREWEBVIEW2_PERMISSION_KIND_GEOLOCATION.0 => PermKind::Geolocation,
            x if x == COREWEBVIEW2_PERMISSION_KIND_NOTIFICATIONS.0 => PermKind::Notifications,
            x if x == COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ.0 => PermKind::ClipboardRead,
            _ => PermKind::Other,
        }
    }

    pub fn install(app: AppHandle, webview: &Webview) {
        let _ = webview.with_webview(move |platform| unsafe {
            let core = match platform.controller().CoreWebView2() {
                Ok(c) => c,
                Err(_) => return,
            };
            let handler =
                PermissionRequestedEventHandler::create(Box::new(move |_sender, args| {
                    let Some(args) = args else { return Ok(()) };
                    // PermState is the one store of decisions. WebView2 defaults
                    // SavesInProfile to TRUE, saving every SetState (a one-off
                    // answer too) in the profile, where it can stop future
                    // PermissionRequested events and so outlive a revocation or
                    // the global block here. Deferred Asks share these args.
                    if let Ok(a3) = args.cast::<ICoreWebView2PermissionRequestedEventArgs3>() {
                        let _ = a3.SetSavesInProfile(false);
                    }
                    let Some(state) = app.try_state::<PermState>() else {
                        return Ok(());
                    };

                    let mut uri = PWSTR::null();
                    let host = if args.Uri(&mut uri).is_ok() {
                        let u = webview2_com::take_pwstr(uri);
                        super::host_of(&u).map(str::to_string).unwrap_or_default()
                    } else {
                        String::new()
                    };
                    // `PermissionKind` is an out-param getter (like `Uri`) in
                    // webview2-com 0.38 — write into a local, then map.
                    let mut kind_raw = COREWEBVIEW2_PERMISSION_KIND(0);
                    let kind = if args.PermissionKind(&mut kind_raw).is_ok() {
                        map_kind(kind_raw.0)
                    } else {
                        PermKind::Other
                    };

                    match state.effective(&host, kind) {
                        Effective::Allow => {
                            let _ = args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW);
                        }
                        Effective::Deny => {
                            let _ = args.SetState(COREWEBVIEW2_PERMISSION_STATE_DENY);
                        }
                        // Ask: defer the engine and show Flux's own prompt — the
                        // chrome's permission bar answers via `permission_answer`.
                        // If the deferral can't be taken, fall through to the
                        // engine's native prompt (old behavior).
                        Effective::Prompt => {
                            if let Ok(deferral) = args.GetDeferral() {
                                let id = NEXT_ASK.fetch_add(1, Ordering::Relaxed);
                                PENDING
                                    .with(|p| p.borrow_mut().insert(id, (args.clone(), deferral)));
                                let ask = PermAsk { id, host, kind };
                                super::asked(&ask);
                                let _ = app.emit("flux://permission-ask", ask);
                            }
                        }
                    }
                    Ok(())
                }));
            let mut token: i64 = 0;
            let _ = core.add_PermissionRequested(&handler, &mut token);
        });
    }

    /// Complete a deferred Ask with the user's answer. UI thread only
    /// (`permission_answer` routes here via `run_on_main_thread`). Unknown ids
    /// (already answered / stale after a reload) are ignored.
    pub fn resolve_ask(id: u64, allow: bool) {
        super::answered(id);
        PENDING.with(|p| {
            let Some((args, deferral)) = p.borrow_mut().remove(&id) else {
                return;
            };
            unsafe {
                let state = if allow {
                    COREWEBVIEW2_PERMISSION_STATE_ALLOW
                } else {
                    COREWEBVIEW2_PERMISSION_STATE_DENY
                };
                let _ = args.SetState(state);
                let _ = deferral.Complete();
            }
        });
    }
}

#[cfg(test)]
mod tests {

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_media_answers_follow_the_decisions() {
        use Effective::*;
        assert_eq!(super::mac::decision(&[Allow]), 1);
        assert_eq!(super::mac::decision(&[Prompt]), 0);
        // Camera and microphone together: one refusal refuses both, and
        // both must be allowed to skip the prompt.
        assert_eq!(super::mac::decision(&[Allow, Deny]), 2);
        assert_eq!(super::mac::decision(&[Allow, Prompt]), 0);
        assert_eq!(super::mac::decision(&[]), 0);
    }

    use super::*;

    #[test]
    fn an_unanswered_ask_is_kept_until_answered() {
        // Ids from far above what the Windows counter reaches in a test run.
        let ask = |id| PermAsk {
            id,
            host: "a.com".into(),
            kind: PermKind::Camera,
        };
        asked(&ask(9_000_001));
        asked(&ask(9_000_002));
        let held = |id| unanswered().iter().any(|a| a.id == id);
        assert!(held(9_000_001) && held(9_000_002));
        answered(9_000_001);
        assert!(!held(9_000_001), "an answered Ask is not replayed");
        assert!(held(9_000_002));
        answered(9_000_002);
    }

    #[test]
    fn default_is_prompt() {
        let s = PermState::new();
        assert_eq!(s.decision_for("a.com", PermKind::Camera), PermDecision::Ask);
        assert_eq!(s.effective("a.com", PermKind::Camera), Effective::Prompt);
    }

    #[test]
    fn remembered_allow_and_deny() {
        let s = PermState::new();
        s.set("a.com".into(), PermKind::Camera, PermDecision::Allow);
        s.set("a.com".into(), PermKind::Microphone, PermDecision::Deny);
        assert_eq!(s.effective("a.com", PermKind::Camera), Effective::Allow);
        assert_eq!(s.effective("a.com", PermKind::Microphone), Effective::Deny);
        // A different host is unaffected.
        assert_eq!(s.effective("b.com", PermKind::Camera), Effective::Prompt);
    }

    #[test]
    fn global_block_overrides_allow() {
        let s = PermState::new();
        s.set("a.com".into(), PermKind::Camera, PermDecision::Allow);
        s.block.store(true, Ordering::Relaxed);
        assert_eq!(s.effective("a.com", PermKind::Camera), Effective::Deny);
    }

    #[test]
    fn setting_ask_forgets_the_decision() {
        let s = PermState::new();
        s.set("a.com".into(), PermKind::Geolocation, PermDecision::Deny);
        assert_eq!(s.list().len(), 1);
        s.set("a.com".into(), PermKind::Geolocation, PermDecision::Ask);
        assert!(s.list().is_empty());
    }

    #[test]
    fn clear_host_and_all() {
        let s = PermState::new();
        s.set("a.com".into(), PermKind::Camera, PermDecision::Allow);
        s.set("a.com".into(), PermKind::Microphone, PermDecision::Deny);
        s.set("b.com".into(), PermKind::Notifications, PermDecision::Allow);
        s.clear_host("a.com");
        assert_eq!(s.list().len(), 1);
        assert_eq!(s.list()[0].host, "b.com");
        s.clear_all();
        assert!(s.list().is_empty());
    }

    #[test]
    fn list_is_sorted() {
        let s = PermState::new();
        s.set("z.com".into(), PermKind::Camera, PermDecision::Allow);
        s.set("a.com".into(), PermKind::Microphone, PermDecision::Deny);
        let l = s.list();
        assert_eq!(l[0].host, "a.com");
        assert_eq!(l[1].host, "z.com");
    }

    #[test]
    fn global_block_survives_a_restart() {
        let dir = std::env::temp_dir().join(format!("flux-perms-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("permissions.json");
        let s = PermState::restore(path.clone());
        assert!(!s.blocking(), "off until turned on");
        s.set_block(true);
        assert!(PermState::restore(path.clone()).blocking());
        s.set_block(false);
        assert!(!PermState::restore(path).blocking());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn host_parsing() {
        assert_eq!(host_of("https://a.b.com/x?y"), Some("a.b.com"));
        assert_eq!(host_of("http://u@h.com:8443/p"), Some("h.com"));
        assert_eq!(host_of(""), None);
    }
}

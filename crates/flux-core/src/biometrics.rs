//! Native biometric authentication (macOS Touch ID / password fallback via
//! `LocalAuthentication.framework`). Non-macOS targets safely report unavailable.

use serde::Serialize;

#[derive(Serialize, Clone, Debug)]
pub struct BiometricStatus {
    pub available: bool,
    pub kind: &'static str, // "touch_id" | "none"
}

#[cfg(target_os = "macos")]
mod platform {
    use std::ffi::CStr;
    use std::ptr;
    use std::sync::mpsc;
    use std::time::Duration;

    use block::ConcreteBlock;
    use objc::rc::autoreleasepool;
    use objc::runtime::{Object, BOOL, YES};
    use objc::{class, msg_send, sel, sel_impl};
    use parking_lot::Mutex;

    use super::BiometricStatus;

    #[link(name = "LocalAuthentication", kind = "framework")]
    extern "C" {}

    const LA_POLICY_BIOMETRICS: isize = 1;
    const LA_POLICY_DEVICE_OWNER_AUTH: isize = 2;

    fn nsstring(s: &str) -> *mut Object {
        unsafe {
            let alloc: *mut Object = msg_send![class!(NSString), alloc];
            msg_send![alloc, initWithBytes: s.as_ptr() length: s.len() encoding: 4usize]
        }
    }

    unsafe fn obj_description(obj: *mut Object) -> String {
        if obj.is_null() {
            return String::new();
        }
        let desc: *mut Object = msg_send![obj, localizedDescription];
        if desc.is_null() {
            return String::new();
        }
        let utf8: *const std::os::raw::c_char = msg_send![desc, UTF8String];
        if utf8.is_null() {
            return String::new();
        }
        CStr::from_ptr(utf8).to_string_lossy().into_owned()
    }

    pub fn status() -> BiometricStatus {
        autoreleasepool(|| unsafe {
            let ctx: *mut Object = msg_send![class!(LAContext), new];
            if ctx.is_null() {
                return BiometricStatus {
                    available: false,
                    kind: "none",
                };
            }
            let can_bio: BOOL =
                msg_send![ctx, canEvaluatePolicy: LA_POLICY_BIOMETRICS error: ptr::null_mut::<*mut Object>()];
            if can_bio == YES {
                let _: () = msg_send![ctx, release];
                return BiometricStatus {
                    available: true,
                    kind: "touch_id",
                };
            }
            let can_owner: BOOL =
                msg_send![ctx, canEvaluatePolicy: LA_POLICY_DEVICE_OWNER_AUTH error: ptr::null_mut::<*mut Object>()];
            let _: () = msg_send![ctx, release];
            if can_owner == YES {
                BiometricStatus {
                    available: true,
                    kind: "touch_id",
                }
            } else {
                BiometricStatus {
                    available: false,
                    kind: "none",
                }
            }
        })
    }

    pub fn authenticate(reason: &str) -> Result<(), String> {
        let st = status();
        if !st.available {
            return Err("Touch ID / macOS authentication is not available".into());
        }
        let reason_str = if reason.trim().is_empty() {
            "Unlock Hadron Vault"
        } else {
            reason.trim()
        };
        let (tx, rx) = mpsc::channel::<Result<(), String>>();
        let tx = Mutex::new(Some(tx));

        autoreleasepool(|| unsafe {
            let ctx: *mut Object = msg_send![class!(LAContext), new];
            if ctx.is_null() {
                if let Some(s) = tx.lock().take() {
                    let _ = s.send(Err("could not initialize LAContext".into()));
                }
                return;
            }
            let ns_reason = nsstring(reason_str);
            let block = ConcreteBlock::new(move |ok: BOOL, err: *mut Object| {
                let res = if ok == YES {
                    Ok(())
                } else {
                    let msg = obj_description(err);
                    if msg.is_empty() {
                        Err("Touch ID authentication cancelled".to_string())
                    } else {
                        Err(msg)
                    }
                };
                if let Some(s) = tx.lock().take() {
                    let _ = s.send(res);
                }
            })
            .copy();

            let _: () = msg_send![
                ctx,
                evaluatePolicy: LA_POLICY_DEVICE_OWNER_AUTH
                localizedReason: ns_reason
                reply: &*block
            ];
            let _: () = msg_send![ns_reason, release];
            let _: () = msg_send![ctx, release];
        });

        match rx.recv_timeout(Duration::from_secs(60)) {
            Ok(res) => res,
            Err(_) => Err("Touch ID authentication timed out".into()),
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    use super::BiometricStatus;

    pub fn status() -> BiometricStatus {
        BiometricStatus {
            available: false,
            kind: "none",
        }
    }

    pub fn authenticate(_reason: &str) -> Result<(), String> {
        Err("biometric authentication is not available on this platform".into())
    }
}

pub fn status() -> BiometricStatus {
    platform::status()
}

pub fn authenticate(reason: &str) -> Result<(), String> {
    platform::authenticate(reason)
}

//! Keep Chromium's Google lookups separate from the local list provider.
//! In Chromium 160 SafeBrowsingServiceImpl::RefreshState and
//! DownloadProtectionDelegateDesktop use the profile's safebrowsing.enabled
//! preference. A request handler for a web page cannot filter these services.
use cef::*;
use std::cell::{Cell, RefCell};
use std::sync::atomic::{AtomicBool, Ordering};

const GOOGLE_PREFS: &[&str] = &[
    "safebrowsing.enabled",
    "safebrowsing.enhanced",
    "safebrowsing.scout_reporting_enabled",
];

// CEF registrations live on the UI thread. Resource callbacks also need to
// see a conflicting policy or extension without calling CEF from the IO thread.
static READY: AtomicBool = AtomicBool::new(false);
thread_local! {
    static WATCHES: RefCell<Vec<Registration>> = const { RefCell::new(Vec::new()) };
    static QUEUED: Cell<bool> = const { Cell::new(false) };
}

pub fn ready() -> bool {
    READY.load(Ordering::Acquire)
}

fn disabled(context: &RequestContext, key: &CefString) -> bool {
    context
        .preference(Some(key))
        .is_some_and(|v| v.get_type() == ValueType::BOOL && v.bool() == 0)
}

fn enforce(context: &RequestContext) -> bool {
    let Some(mut off) = value_create() else {
        return false;
    };
    if off.set_bool(0) == 0 {
        return false;
    }
    let keys: Vec<_> = GOOGLE_PREFS
        .iter()
        .map(|&name| CefString::from(name))
        .filter(|key| context.has_preference(Some(key)) != 0)
        .collect();
    for key in &keys {
        if !disabled(context, key) && context.can_set_preference(Some(key)) != 0 {
            let mut error = CefString::from("");
            context.set_preference(Some(key), Some(&mut off), Some(&mut error));
        }
    }
    // Verify the effective values, including higher-priority managed settings.
    // Engines built without these preferences have no such service to stop.
    keys.iter().all(|key| disabled(context, key))
}

/// Call on the UI thread before opening the initial window.
pub fn install() -> bool {
    let Some(context) = request_context_get_global_context() else {
        return false;
    };
    let ok = enforce(&context);
    let mut observer = GooglePrefsChanged::new();
    let mut watches = Vec::new();
    for &name in GOOGLE_PREFS {
        let key = CefString::from(name);
        if context.has_preference(Some(&key)) != 0 {
            let Some(watch) = context.add_preference_observer(Some(&key), Some(&mut observer))
            else {
                return false;
            };
            watches.push(watch);
        }
    }
    WATCHES.replace(watches);
    READY.store(ok, Ordering::Release);
    ok
}

wrap_preference_observer! {
    struct GooglePrefsChanged;
    impl PreferenceObserver {
        fn on_preference_changed(&self, _name: Option<&CefString>) {
            // Chrome's settings and the extensions API can change these later.
            // CefPreferenceObserver does not support reentrant notifications.
            READY.store(false, Ordering::Release);
            if !QUEUED.replace(true) {
                let mut task = RestoreLocalMode::new();
                if post_task(ThreadId::UI, Some(&mut task)) == 0 {
                    QUEUED.set(false);
                }
            }
        }
    }
}

wrap_task! {
    struct RestoreLocalMode;
    impl Task {
        fn execute(&self) {
            if WATCHES.with_borrow(|list| !list.is_empty()) {
                let ok = request_context_get_global_context()
                    .as_ref()
                    .is_some_and(enforce);
                READY.store(ok, Ordering::Release);
                crate::smoke_event(if ok {
                    "local_protection_prefs_restored"
                } else {
                    "local_protection_prefs_conflict"
                });
            }
            QUEUED.set(false);
        }
    }
}

pub fn shutdown() {
    READY.store(false, Ordering::Release);
    WATCHES.with_borrow_mut(Vec::clear);
}

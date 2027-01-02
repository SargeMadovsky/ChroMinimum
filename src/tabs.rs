//! Tabs of a browser window (D051): several Chrome tabs in one `Browser`,
//! shown by its single `CefBrowserView` (patch 0018 of the CEF 158 series).
//! Chrome hides the inactive tabs itself (WebContents hidden, timers
//! throttled). The strip is our own Views row above the toolbar; in the
//! frameless window it is the title bar with the caption buttons (D055).
//!
//! Every tab shares the window's client and `Navigation`; `Navigation::browser`
//! is the active tab and the toolbar follows only it. No timers, no polling.
use crate::toolbar_style::{self, Icon};
use crate::{Nav, smoke_event, theme};
use cef::*;

/// View id of the strip inside the window.
pub const TAB_STRIP_ID: i32 = 2002;
/// Private command of patch 0018: open about:blank as a tab of this window.
const NEW_BLANK_TAB: i32 = 0x434d5304;

fn blank_title() -> &'static str {
    crate::i18n::t("Новая вкладка", "New tab")
}

fn is_blank_title(title: &str) -> bool {
    title.is_empty() || title.eq_ignore_ascii_case("about:blank")
}

static NEXT_DEFERRED_ID: std::sync::atomic::AtomicI32 = std::sync::atomic::AtomicI32::new(-1);

fn next_deferred_id() -> i32 {
    NEXT_DEFERRED_ID.fetch_sub(1, std::sync::atomic::Ordering::Relaxed)
}

#[derive(Clone)]
pub enum TabKind {
    Live(Browser),
    Deferred { url: String },
}

pub struct Tab {
    pub id: i32,
    pub kind: TabKind,
    pub title: String,
    pub favicon_url: Option<String>,
    pub favicon: Option<Image>,
    pub pinned: bool,
    pub draft_address: Option<String>,
    pub search_override_id: Option<String>,
}

impl Tab {
    pub fn browser(&self) -> Option<&Browser> {
        match &self.kind {
            TabKind::Live(browser) => Some(browser),
            TabKind::Deferred { .. } => None,
        }
    }

    pub fn matches_browser(&self, other: &Browser) -> bool {
        self.browser().is_some_and(|b| same(b, other))
    }

    pub fn url(&self) -> String {
        match &self.kind {
            TabKind::Live(browser) => browser
                .main_frame()
                .map(|f| CefString::from(&f.url()).to_string())
                .unwrap_or_default(),
            TabKind::Deferred { url } => url.clone(),
        }
    }
}

/// Request for the next tab this window creates.
pub struct Pending {
    pub url: String,
    pub background: bool,
    /// Replaces a lazy deferred tab in-place once created.
    pub replace_id: Option<i32>,
    /// Inserts the new tab immediately after this tab id (clamped outside pinned).
    pub insert_after_id: Option<i32>,
    /// Close these tabs only once a deferred survivor has its own WebContents.
    pub close_after_restore: Vec<i32>,
}

/// Screen hit-test metadata for one rendered tab slot in the strip.
pub struct TabSlot {
    pub id: i32,
    pub pinned: bool,
    pub tab_view: View,
    pub close_view: Option<View>,
    model_index: usize,
    parts: Option<TabParts>,
}

fn lone_regular(slots: &[TabSlot], id: i32) -> Option<&TabSlot> {
    let (last, rest) = slots.split_last()?;
    (last.id == id && !last.pinned && rest.last().is_none_or(|s| s.pinned)).then_some(last)
}

#[derive(Clone)]
struct TabParts {
    title: LabelButton,
    row: Option<View>,
    center: View,
    top: View,
    top_height: crate::UiRef<std::cell::Cell<i32>>,
    bottom: View,
    left_cap: LabelButton,
    right_cap: LabelButton,
    label_width: i32,
}

/// Result of hit-testing a cursor point against rendered tab slots.
pub struct TabHit {
    pub id: i32,
    pub on_close: bool,
    pub bounds: Rect,
}

thread_local! {
    /// Open tabbed windows in creation order so external links reuse the newest one.
    static TABBED_WINDOWS: std::cell::RefCell<Vec<Nav>> = const { std::cell::RefCell::new(Vec::new()) };
}

pub fn register_window(nav: &Nav) {
    TABBED_WINDOWS.with_borrow_mut(|windows| {
        if !windows.iter().any(|w| crate::UiRef::ptr_eq(w, nav)) {
            windows.push(nav.clone());
        }
    });
}

pub fn window_closing(nav: &Nav) {
    TABBED_WINDOWS.with_borrow_mut(|windows| windows.retain(|w| !crate::UiRef::ptr_eq(w, nav)));
}

#[derive(Clone)]
pub enum SearchChange {
    Updated,
    Removed(String),
    Reset,
}

impl SearchChange {
    fn clear_override(&self, id: &mut Option<String>) {
        if matches!(self, Self::Reset)
            || matches!(self, Self::Removed(removed) if id.as_ref() == Some(removed))
        {
            *id = None;
        }
    }
}

pub fn refresh_all_search_switchers(change: &SearchChange) {
    let windows: Vec<Nav> = TABBED_WINDOWS.with_borrow(|windows| windows.clone());
    let search = crate::startup::load_settings().search;
    for nav in windows {
        // Custom IDs can be reused. Drop the old selection even on background
        // tabs before it can refer to a different provider.
        if !matches!(change, SearchChange::Updated) {
            let mut state = nav.borrow_mut();
            change.clear_override(&mut state.search_override_id);
            for tab in &mut state.tabs {
                change.clear_override(&mut tab.search_override_id);
            }
        }
        crate::refresh_search_switcher_with(&nav, &search);
    }
}

// Extension-created windows also register a strip, but belong to the
// extension's workflow. A shell relaunch should use a regular window.
fn is_regular_tab_window(state: &crate::Navigation) -> bool {
    state.tabs_enabled && !state.extension_window && !state.settings
}

pub fn open_in_existing_window(url: &str) -> bool {
    let candidate = TABBED_WINDOWS.with_borrow(|windows| {
        windows.iter().rev().find_map(|nav| {
            let state = nav.borrow();
            if !is_regular_tab_window(&state) || state.tabs.is_empty() {
                return None;
            }
            let window = state
                .tab_strip
                .as_ref()
                .and_then(|p| View::from(p).window())?;
            Some((nav.clone(), window))
        })
    });
    let Some((nav, window)) = candidate else {
        return false;
    };
    if !open(&nav, url, false) {
        return false;
    }
    if window.is_minimized() != 0 {
        window.restore();
    }
    window.activate();
    true
}

fn same(a: &Browser, b: &Browser) -> bool {
    a.identifier() == b.identifier()
}

/// True when `browser` is the active tab (or the window has none yet).
pub fn is_active(nav: &Nav, browser: Option<&Browser>) -> bool {
    let state = nav.borrow();
    match (state.browser.as_ref(), browser) {
        (Some(active), Some(browser)) => same(active, browser),
        _ => true,
    }
}

/// Called first in OnAfterCreated. Returns true for a further tab of a
/// window that already has one; the caller then skips per-window setup.
pub fn created(nav: &Nav, browser: &Browser) -> bool {
    let (first, pending, seeded) = {
        let mut state = nav.borrow_mut();
        let first = state.browser.is_none();
        if first {
            let before = std::mem::take(&mut state.pending_session_before);
            let after = std::mem::take(&mut state.pending_session_after);
            let active_pinned = std::mem::take(&mut state.pending_session_active_pinned);
            let has_deferred = !before.is_empty() || !after.is_empty();
            for saved in before {
                let title = if saved.title.is_empty() {
                    crate::startup::fallback_title(&saved.url)
                } else {
                    saved.title
                };
                state.tabs.push(Tab {
                    id: next_deferred_id(),
                    kind: TabKind::Deferred { url: saved.url },
                    title,
                    favicon_url: None,
                    favicon: None,
                    pinned: saved.pinned,
                    draft_address: None,
                    search_override_id: None,
                });
            }
            state.tabs.push(Tab {
                id: browser.identifier(),
                kind: TabKind::Live(browser.clone()),
                title: String::new(),
                favicon_url: None,
                favicon: None,
                pinned: active_pinned,
                draft_address: None,
                search_override_id: None,
            });
            for saved in after {
                let title = if saved.title.is_empty() {
                    crate::startup::fallback_title(&saved.url)
                } else {
                    saved.title
                };
                state.tabs.push(Tab {
                    id: next_deferred_id(),
                    kind: TabKind::Deferred { url: saved.url },
                    title,
                    favicon_url: None,
                    favicon: None,
                    pinned: saved.pinned,
                    draft_address: None,
                    search_override_id: None,
                });
            }
            // Keep pinned tabs stably grouped before unpinned tabs.
            state.tabs.sort_by_key(|t| !t.pinned);
            if has_deferred {
                state.tab_reveal = true;
            }
            (true, None, has_deferred)
        } else {
            state.closing_session = None;
            let pending = state.pending_tabs.pop_front();
            let replaced = pending
                .as_ref()
                .and_then(|p| p.replace_id)
                .and_then(|deferred_id| state.tabs.iter_mut().find(|t| t.id == deferred_id));
            if let Some(slot) = replaced {
                slot.id = browser.identifier();
                slot.kind = TabKind::Live(browser.clone());
                slot.favicon_url = None;
                slot.favicon = None;
                slot.draft_address = None;
                slot.search_override_id = None;
            } else {
                let new_tab = Tab {
                    id: browser.identifier(),
                    kind: TabKind::Live(browser.clone()),
                    title: String::new(),
                    favicon_url: None,
                    favicon: None,
                    pinned: false,
                    draft_address: None,
                    search_override_id: None,
                };
                let pinned_flags: Vec<bool> = state.tabs.iter().map(|t| t.pinned).collect();
                let after_pos = pending
                    .as_ref()
                    .and_then(|p| p.insert_after_id)
                    .and_then(|after_id| state.tabs.iter().position(|t| t.id == after_id));
                let insert_at = compute_insert_index(&pinned_flags, after_pos);
                if insert_at < state.tabs.len() {
                    state.tabs.insert(insert_at, new_tab);
                } else {
                    state.tabs.push(new_tab);
                }
            }
            (false, pending, false)
        }
    };
    if first {
        if nav.borrow().tabs_enabled {
            register_window(nav);
        }
        if seeded {
            let mut task = TabAction::new(nav.clone(), 9, 0);
            post_task(ThreadId::UI, Some(&mut task));
        }
        return false;
    }
    if pending.is_none() {
        // Chromium, e.g. extensions.tabs.create, owns this navigation. The
        // active WebContents is final only once insertion has unwound.
        let mut task = SyncInsertedTab::new(nav.clone(), browser.identifier());
        post_task(ThreadId::UI, Some(&mut task));
    }
    let background = pending.as_ref().is_none_or(|p| p.background);
    // Appending beyond an already scrollable right edge changes no visible slot.
    let offscreen = background
        && pending
            .as_ref()
            .is_some_and(|p| p.replace_id.is_none() && p.insert_after_id.is_none())
        && {
            let state = nav.borrow();
            let n = state.tabs.len();
            n > 2
                && state.tabs[n - 1].id == browser.identifier()
                && state.tab_strip_arrows.1.is_some()
                && state.dragging_tab_id.is_none()
                && state
                    .tab_slots
                    .last()
                    .is_some_and(|last| last.id != state.tabs[n - 2].id)
                && !state.tabs.iter().any(|t| t.pinned)
        };
    let (url, close_after_restore) = pending
        .map(|p| (p.url, p.close_after_restore))
        .unwrap_or_default();
    if !url.is_empty()
        && url != "about:blank"
        && let Some(frame) = browser.main_frame()
    {
        frame.load_url(Some(&CefString::from(url.as_str())));
    }
    smoke_event(&format!(
        "tab_created; background={background}; count={}",
        nav.borrow().tabs.len()
    ));
    if !offscreen {
        rebuild(nav);
    }
    if !background {
        // OnAfterCreated runs inside Chrome's tab insertion: focusing the
        // tab now would re-enter the TabStripModel. Activate afterwards.
        if close_after_restore.is_empty() {
            let mut task = TabAction::new(nav.clone(), 7, browser.identifier());
            post_task(ThreadId::UI, Some(&mut task));
        } else {
            let mut task =
                CloseAfterRestore::new(nav.clone(), browser.identifier(), close_after_restore);
            post_task(ThreadId::UI, Some(&mut task));
        }
    }
    true
}

/// Called in OnBeforeClose. Returns true while other tabs remain.
pub fn closed(nav: &Nav, browser: &Browser) -> bool {
    let next = {
        let mut state = nav.borrow_mut();
        let target = browser.identifier();
        let Some(index) = state
            .tabs
            .iter()
            .position(|t| t.id == target && t.browser().is_some())
        else {
            return !state.tabs.is_empty();
        };
        state.tabs.remove(index);
        state.muted.retain(|id| *id != target);
        if state.tabs.is_empty() {
            return false;
        }
        let was_active = state.browser.as_ref().is_some_and(|b| same(b, browser));
        // Chrome's neighbour: the tab that took this place, else the last.
        was_active.then(|| state.tabs[index.min(state.tabs.len() - 1)].id)
    };
    smoke_event(&format!("tab_closed; count={}", nav.borrow().tabs.len()));
    match next {
        Some(next_id) => activate_id(nav, next_id),
        None => rebuild(nav),
    }
    true
}

/// Patch 0047 checks the active WebContents of this views-hosted window.
pub fn is_active_in_cef(tab: &Browser) -> bool {
    const IS_ACTIVE_TAB: i32 = 0x434d5503;
    tab.host()
        .is_some_and(|host| host.can_execute_chrome_command(IS_ACTIVE_TAB) != 0)
}

wrap_task! {
    struct SyncInsertedTab { nav: Nav, id: i32 }
    impl Task {
        fn execute(&self) {
            // Ignore a tab that closed or lost selection before this task ran.
            let tab = self.nav.borrow().tabs.iter().find(|t| t.id == self.id)
                .and_then(|t| t.browser().cloned());
            if let Some(tab) = tab.filter(is_active_in_cef) {
                select_tab(&self.nav, &tab, false);
            }
        }
    }
}

/// Makes `browser` the visible tab and points the toolbar at it.
pub fn activate(nav: &Nav, browser: &Browser) {
    select_tab(nav, browser, true);
}

fn select_tab(nav: &Nav, browser: &Browser, focus_browser: bool) {
    let old = nav.borrow().browser.as_ref().map(|b| b.identifier());
    let target = browser.identifier();
    // Even a click on the current tab can follow edits to a restored draft.
    crate::save_active_tab_draft(nav);
    {
        let mut state = nav.borrow_mut();
        state.browser = Some(browser.clone());
        state.tab_reveal = true;
    }
    // OnSetFocus selects the host's tab in Chrome's TabStripModel.
    if focus_browser && let Some(host) = browser.host() {
        host.set_focus(1);
    }
    // Reselecting the same tab should reveal and focus it without resetting
    // the address field or the current navigation's pending state.
    if old != Some(target) {
        crate::show_active_tab(nav);
    }
    if !old.is_some_and(|id| switch_visible(nav, id, target).is_some()) {
        rebuild(nav);
    }
    let has_draft = nav
        .borrow()
        .tabs
        .iter()
        .find(|t| t.id == target && t.browser().is_some())
        .is_some_and(|t| t.draft_address.is_some());
    let blank = browser
        .main_frame()
        .map(|f| CefString::from(&f.url()).to_string())
        .is_none_or(|u| u.is_empty() || u == "about:blank");
    // An extension-created tab may still have an empty URL here. Leave
    // focus with Chromium until the navigation commits.
    if focus_browser && (blank || has_draft) {
        let field = nav.borrow().address.clone();
        if let Some(field) = field {
            field.request_focus();
            if has_draft {
                crate::caret_to_end(&field);
            }
        }
    }
    smoke_event(&format!("tab_activated; id={}", browser.identifier()));
}

fn materialize_deferred(nav: &Nav, id: i32, url: String, close_after_restore: Vec<i32>) {
    if nav
        .borrow()
        .pending_tabs
        .iter()
        .any(|p| p.replace_id == Some(id))
    {
        return;
    }
    let _ = request(
        nav,
        Pending {
            url,
            background: false,
            replace_id: Some(id),
            insert_after_id: None,
            close_after_restore,
        },
    );
}

pub fn activate_id(nav: &Nav, id: i32) {
    let kind = {
        let state = nav.borrow();
        state
            .tabs
            .iter()
            .find(|t| t.id == id)
            .map(|t| t.kind.clone())
    };
    match kind {
        Some(TabKind::Live(browser)) => activate(nav, &browser),
        Some(TabKind::Deferred { url }) => materialize_deferred(nav, id, url, Vec::new()),
        None => {}
    }
}

pub fn set_title(nav: &Nav, browser: &Browser, title: &str) {
    let target = browser.identifier();
    let changed = {
        let mut state = nav.borrow_mut();
        match state
            .tabs
            .iter_mut()
            .find(|t| t.id == target && t.browser().is_some())
        {
            Some(tab) if tab.title != title => {
                tab.title = title.to_owned();
                true
            }
            _ => false,
        }
    };
    if changed {
        let title_slot = {
            let state = nav.borrow();
            let Some(slot) = state.tab_slots.iter().find(|s| s.id == target) else {
                return;
            };
            // Keep the gap or counter intact. end_drag rebuilds from the updated model.
            if state.dragging_tab_id == Some(target) && state.drag_overlay.is_some() {
                return;
            }
            let has_favicon = state
                .tabs
                .iter()
                .find(|t| t.id == target)
                .is_some_and(|t| t.favicon.is_some());
            slot.parts
                .as_ref()
                .filter(|_| !slot.pinned)
                .map(|r| (r.title.clone(), r.label_width, has_favicon))
        };
        if let Some((button, label_w, has_favicon)) = title_slot {
            let full = CefString::from(if is_blank_title(title) {
                blank_title()
            } else {
                title
            });
            button.set_text(Some(&CefString::from(
                label_for_width(title, label_w, has_favicon).as_str(),
            )));
            button.set_tooltip_text(Some(&full));
            button.set_accessible_name(Some(&full));
        } else {
            rebuild(nav);
        }
    }
}

pub(crate) fn scale_rgba_bilinear(
    src: &[u8],
    sw: usize,
    sh: usize,
    dw: usize,
    dh: usize,
) -> Vec<u8> {
    if sw == 0 || sh == 0 || dw == 0 || dh == 0 || src.len() < sw * sh * 4 {
        return Vec::new();
    }
    if sw == dw && sh == dh {
        return src[..sw * sh * 4].to_vec();
    }
    let mut dst = vec![0u8; dw * dh * 4];
    let scale_x = sw as f32 / dw as f32;
    let scale_y = sh as f32 / dh as f32;
    for dy in 0..dh {
        let gy = ((dy as f32 + 0.5) * scale_y - 0.5).clamp(0.0, (sh - 1) as f32);
        let y0 = gy.floor() as usize;
        let y1 = (y0 + 1).min(sh - 1);
        let fy = gy - y0 as f32;
        for dx in 0..dw {
            let gx = ((dx as f32 + 0.5) * scale_x - 0.5).clamp(0.0, (sw - 1) as f32);
            let x0 = gx.floor() as usize;
            let x1 = (x0 + 1).min(sw - 1);
            let fx = gx - x0 as f32;
            let i00 = (y0 * sw + x0) * 4;
            let i10 = (y0 * sw + x1) * 4;
            let i01 = (y1 * sw + x0) * 4;
            let i11 = (y1 * sw + x1) * 4;
            let out = (dy * dw + dx) * 4;
            for c in 0..4 {
                let top = src[i00 + c] as f32 * (1.0 - fx) + src[i10 + c] as f32 * fx;
                let bot = src[i01 + c] as f32 * (1.0 - fx) + src[i11 + c] as f32 * fx;
                dst[out + c] = (top * (1.0 - fy) + bot * fy).round().clamp(0.0, 255.0) as u8;
            }
        }
    }
    dst
}

fn normalize_favicon(raw: &Image) -> Option<Image> {
    let out = image_create()?;
    let mut added = false;
    for (scale, target) in [(1.0f32, 16usize), (2.0f32, 32usize)] {
        let mut pw = 0;
        let mut ph = 0;
        let bin = raw
            .as_bitmap(
                scale,
                ColorType::RGBA_8888,
                AlphaType::POSTMULTIPLIED,
                Some(&mut pw),
                Some(&mut ph),
            )
            .or_else(|| {
                raw.as_bitmap(
                    1.0,
                    ColorType::RGBA_8888,
                    AlphaType::POSTMULTIPLIED,
                    Some(&mut pw),
                    Some(&mut ph),
                )
            });
        let Some(bin) = bin else { continue };
        if pw <= 0 || ph <= 0 {
            continue;
        }
        let mut buf = vec![0u8; bin.size()];
        let read = bin.data(Some(&mut buf), 0);
        buf.truncate(read);
        let scaled = scale_rgba_bilinear(&buf, pw as usize, ph as usize, target, target);
        if scaled.len() == target * target * 4
            && out.add_bitmap(
                scale,
                target as i32,
                target as i32,
                ColorType::RGBA_8888,
                AlphaType::POSTMULTIPLIED,
                Some(&scaled),
            ) != 0
        {
            added = true;
        }
    }
    added.then_some(out)
}

wrap_download_image_callback! {
    struct FaviconDownload { nav: Nav, tab_id: i32, url: String }
    impl DownloadImageCallback {
        fn on_download_image_finished(
            &self,
            _image_url: Option<&CefString>,
            _http_status_code: ::std::os::raw::c_int,
            image: Option<&mut Image>,
        ) {
            let Some(raw) = image else { return };
            let Some(icon) = normalize_favicon(raw) else { return };
            let updated = {
                let mut state = self.nav.borrow_mut();
                match state
                    .tabs
                    .iter_mut()
                    .find(|t| t.id == self.tab_id)
                {
                    Some(tab) if tab.favicon_url.as_deref() == Some(self.url.as_str()) => {
                        tab.favicon = Some(icon);
                        true
                    }
                    _ => false,
                }
            };
            if updated {
                rebuild(&self.nav);
            }
        }
    }
}

pub fn set_favicon_url(nav: &Nav, browser: &Browser, url: Option<&str>) {
    let tab_id = browser.identifier();
    let (cleared, fetch_url) = {
        let mut state = nav.borrow_mut();
        let Some(tab) = state
            .tabs
            .iter_mut()
            .find(|t| t.id == tab_id && t.browser().is_some())
        else {
            return;
        };
        match url {
            None => {
                let had = tab.favicon_url.is_some() || tab.favicon.is_some();
                tab.favicon_url = None;
                tab.favicon = None;
                (had, None)
            }
            Some(url) if tab.favicon_url.as_deref() == Some(url) => (false, None),
            Some(url) => {
                let had = tab.favicon.take().is_some();
                tab.favicon_url = Some(url.to_owned());
                (had, Some(url.to_owned()))
            }
        }
    };
    if cleared {
        rebuild(nav);
    }
    if let (Some(url), Some(host)) = (fetch_url, browser.host()) {
        let mut callback = FaviconDownload::new(nav.clone(), tab_id, url.clone());
        host.download_image(
            Some(&CefString::from(url.as_str())),
            1,
            32,
            0,
            Some(&mut callback),
        );
    }
}

pub(crate) fn compute_insert_index(
    pinned_flags: &[bool],
    insert_after_pos: Option<usize>,
) -> usize {
    let pinned_count = pinned_flags.iter().filter(|&&p| p).count();
    match insert_after_pos {
        Some(idx) => (idx + 1).max(pinned_count).min(pinned_flags.len()),
        None => pinned_flags.len(),
    }
}

fn default_insert_after_id(nav: &Nav) -> Option<i32> {
    if crate::startup::new_tab_position() == crate::startup::NewTabPosition::AfterActive {
        nav.borrow().browser.as_ref().map(|b| b.identifier())
    } else {
        None
    }
}

/// Opens `url` in a new tab of this window. False when the window has no
/// tabs (settings, popups); the caller then keeps its previous behaviour.
pub fn open(nav: &Nav, url: &str, background: bool) -> bool {
    let insert_after_id = default_insert_after_id(nav);
    request(
        nav,
        Pending {
            url: url.to_owned(),
            background,
            replace_id: None,
            insert_after_id,
            close_after_restore: Vec::new(),
        },
    )
}

/// Opens `url` in a new tab immediately after `after_id` (always in the unpinned group).
pub fn open_after(nav: &Nav, after_id: i32, url: &str, background: bool) -> bool {
    request(
        nav,
        Pending {
            url: url.to_owned(),
            background,
            replace_id: None,
            insert_after_id: Some(after_id),
            close_after_restore: Vec::new(),
        },
    )
}

/// Shows an engine page (downloads) as a tab: this window's existing one,
/// else a new foreground tab. False when the window has no tabs.
pub fn show_page(nav: &Nav, url: &str) -> bool {
    show_matching_page(nav, url, |current| current.starts_with(url))
}

/// A detail page or a filtered list must not stand in for the requested page.
pub fn show_exact_page(nav: &Nav, url: &str) -> bool {
    show_matching_page(nav, url, |current| current == url)
}

fn show_matching_page(nav: &Nav, url: &str, matches: impl Fn(&str) -> bool) -> bool {
    if !nav.borrow().tabs_enabled {
        return false;
    }
    let tabs: Vec<Browser> = nav
        .borrow()
        .tabs
        .iter()
        .filter_map(|t| t.browser().cloned())
        .collect();
    let existing = tabs.into_iter().find(|b| {
        b.main_frame()
            .is_some_and(|f| matches(&CefString::from(&f.url()).to_string()))
    });
    match existing {
        Some(tab) => {
            activate(nav, &tab);
            true
        }
        None => open(nav, url, false),
    }
}

// Patch 0029 is optional. Use the regular command on other CEF builds,
// for non-web addresses and for foreground or restored tabs.
#[cfg(target_os = "windows")]
fn background_target(pending: &Pending) -> Option<std::ffi::CString> {
    if !pending.background
        || pending.replace_id.is_some()
        || !(pending.url.starts_with("http://") || pending.url.starts_with("https://"))
    {
        return None;
    }
    std::ffi::CString::new(pending.url.as_str()).ok()
}

#[cfg(target_os = "windows")]
fn open_background_web(id: i32, url: &std::ffi::CStr) -> bool {
    use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
    type Open = unsafe extern "C" fn(i32, *const std::ffi::c_char) -> i32;
    static OPEN: std::sync::OnceLock<Option<Open>> = std::sync::OnceLock::new();
    // Resolve only in the already verified libcef, kept loaded until shutdown.
    let open = OPEN.get_or_init(|| unsafe {
        let module = GetModuleHandleW(windows_sys::core::w!("libcef.dll"));
        if module.is_null() {
            return None;
        }
        let address = GetProcAddress(module, c"cm_open_background_web_tab".as_ptr().cast())?;
        Some(std::mem::transmute::<
            unsafe extern "system" fn() -> isize,
            Open,
        >(address))
    });
    // Synchronous UI call. The address is borrowed only for this call.
    open.is_some_and(|call| unsafe { call(id, url.as_ptr()) != 0 })
}

fn request(nav: &Nav, pending: Pending) -> bool {
    let host = {
        let state = nav.borrow();
        if !state.tabs_enabled {
            return false;
        }
        state.browser.as_ref().and_then(|b| b.host())
    };
    let Some(host) = host else { return false };
    if host.can_execute_chrome_command(NEW_BLANK_TAB) == 0 {
        smoke_event("tab_open_unavailable");
        return false;
    }
    let background = pending.background;
    // A new tab's first load is not the downloads button's empty-history load.
    nav.borrow_mut().downloads_as_tab = false;
    #[cfg(target_os = "windows")]
    let target = background_target(&pending)
        .and_then(|url| nav.borrow().browser.as_ref().map(|b| (b.identifier(), url)));
    nav.borrow_mut().pending_tabs.push_back(pending);
    #[cfg(target_os = "windows")]
    if let Some((id, url)) = target
        && open_background_web(id, &url)
    {
        smoke_event("tab_background_web");
        smoke_event("tab_open_requested; background=true");
        return true;
    }
    let disposition = if background {
        WindowOpenDisposition::NEW_BACKGROUND_TAB
    } else {
        WindowOpenDisposition::NEW_FOREGROUND_TAB
    };
    host.execute_chrome_command(NEW_BLANK_TAB, disposition);
    smoke_event(&format!("tab_open_requested; background={background}"));
    true
}

pub fn close(browser: &Browser) {
    // Runs beforeunload; the tab goes in OnBeforeClose.
    if let Some(host) = browser.host() {
        host.close_browser(0);
    }
}

pub fn close_id(nav: &Nav, id: i32) {
    let neighbor = {
        let state = nav.borrow();
        let Some(index) = state.tabs.iter().position(|t| t.id == id) else {
            return;
        };
        // Prefer the next tab, then the previous one at the right edge.
        state
            .tabs
            .get(index + 1)
            .or_else(|| index.checked_sub(1).and_then(|i| state.tabs.get(i)))
            .map(|tab| tab.id)
    };
    if let Some(keep_id) = neighbor {
        close_many(nav, keep_id, &[id]);
    } else {
        let browser = nav.borrow().tabs.first().and_then(|t| t.browser().cloned());
        if let Some(browser) = browser {
            close(&browser);
        }
    }
}

pub enum Select {
    Next,
    Previous,
    Index(usize),
    Last,
}

pub fn select(nav: &Nav, which: Select) {
    let target = {
        let mut state = nav.borrow_mut();
        state.closing_session = None;
        let count = state.tabs.len();
        if count < 2 {
            return;
        }
        let current = state
            .browser
            .as_ref()
            .and_then(|b| state.tabs.iter().position(|t| t.matches_browser(b)))
            .unwrap_or(0);
        let index = match which {
            Select::Next => (current + 1) % count,
            Select::Previous => (current + count - 1) % count,
            Select::Index(i) if i < count => i,
            Select::Index(_) => return,
            Select::Last => count - 1,
        };
        state.tabs[index].id
    };
    activate_id(nav, target);
}

fn command(name: &std::ffi::CStr) -> i32 {
    // Static NUL-terminated names; CEF resolves version-specific IDs.
    unsafe { sys::cef_id_for_command_id_name(name.as_ptr()) }
}

// Chromium can see just one native tab per BrowserView and disable its own
// selection commands. Register these on the window that owns the actual strip.
const NEXT_TAB: i32 = 1020;
const PREVIOUS_TAB: i32 = 1021;
const FIRST_NUMBERED_TAB: i32 = 1022;
const LAST_TAB: i32 = FIRST_NUMBERED_TAB + 8;

pub fn set_selection_accelerators(window: &Window) {
    window.set_accelerator(NEXT_TAB, 9, 0, 1, 0, 1);
    window.set_accelerator(PREVIOUS_TAB, 9, 1, 1, 0, 1);
    for id in FIRST_NUMBERED_TAB..=LAST_TAB {
        window.set_accelerator(id, i32::from(b'1') + id - FIRST_NUMBERED_TAB, 0, 1, 0, 1);
    }
}

fn selection_action(id: i32) -> Option<(i32, i32)> {
    match id {
        NEXT_TAB => Some((3, 0)),
        PREVIOUS_TAB => Some((4, 0)),
        LAST_TAB => Some((5, 0)),
        FIRST_NUMBERED_TAB..LAST_TAB => Some((6, id - FIRST_NUMBERED_TAB)),
        _ => None,
    }
}

pub fn selection_accelerator(nav: &Nav, id: i32) -> bool {
    let Some((action, index)) = selection_action(id) else {
        return false;
    };
    if !nav.borrow().tabs_enabled {
        return false;
    }
    let mut task = TabAction::new(nav.clone(), action, index);
    post_task(ThreadId::UI, Some(&mut task)) != 0
}

/// Chrome's tab commands (Ctrl+T, Ctrl+W, Ctrl+Tab, Ctrl+1…9) act on our
/// tabs. Returns true when handled.
pub fn chrome_command(nav: &Nav, id: i32) -> bool {
    if !nav.borrow().tabs_enabled || id < 0 {
        return false;
    }
    let action = if id == command(c"IDC_NEW_TAB") {
        TabAction::new(nav.clone(), 1, 0)
    } else if id == command(c"IDC_CLOSE_TAB") {
        TabAction::new(nav.clone(), 2, 0)
    } else if id == command(c"IDC_SELECT_NEXT_TAB") {
        TabAction::new(nav.clone(), 3, 0)
    } else if id == command(c"IDC_SELECT_PREVIOUS_TAB") {
        TabAction::new(nav.clone(), 4, 0)
    } else if id == command(c"IDC_SELECT_LAST_TAB") {
        TabAction::new(nav.clone(), 5, 0)
    } else if let Some(n) = (0..8).find(|n| {
        let name = std::ffi::CString::new(format!("IDC_SELECT_TAB_{n}")).unwrap_or_default();
        id == command(&name)
    }) {
        TabAction::new(nav.clone(), 6, n)
    } else {
        return false;
    };
    // Act after Chrome's command dispatch has unwound.
    let mut task = action;
    post_task(ThreadId::UI, Some(&mut task));
    true
}

wrap_task! {
    struct TabAction { nav: Nav, action: i32, index: i32 }
    impl Task {
        fn execute(&self) {
            match self.action {
                1 => { open(&self.nav, "about:blank", false); }
                2 => {
                    let active = self.nav.borrow().browser.as_ref().map(|b| b.identifier());
                    if let Some(id) = active {
                        close_id(&self.nav, id);
                    }
                }
                3 => select(&self.nav, Select::Next),
                4 => select(&self.nav, Select::Previous),
                5 => select(&self.nav, Select::Last),
                9 => {
                    rebuild(&self.nav);
                    crate::sync_active_blank_canvas(&self.nav);
                }
                10 => scroll_step(&self.nav, self.index),
                11 => {
                    let strip = self.nav.borrow().tab_strip.clone();
                    if let Some(window) = strip.and_then(|p| View::from(&p).window()) {
                        window.close();
                    }
                }
                7 => {
                    self.nav.borrow_mut().closing_session = None;
                    activate_id(&self.nav, self.index);
                }
                8 => close_id(&self.nav, self.index),
                _ => select(&self.nav, Select::Index(self.index as usize)),
            }
        }
    }
}

/// Tab context menu command ids.
pub const CTX_NEW_TAB_RIGHT: i32 = 1;
pub const CTX_RELOAD: i32 = 2;
pub const CTX_DUPLICATE: i32 = 3;
pub const CTX_PIN_TOGGLE: i32 = 4;
pub const CTX_MUTE_TOGGLE: i32 = 5;
pub const CTX_CLOSE: i32 = 6;
pub const CTX_CLOSE_OTHERS: i32 = 7;
pub const CTX_CLOSE_RIGHT: i32 = 8;

/// First visible non-whitespace character of the tab title (falling back to URL/blank), uppercased.
pub(crate) fn pinned_monogram(title: &str, url: Option<&str>) -> String {
    let fallback = url.map(crate::startup::fallback_title).unwrap_or_default();
    let source = if !title.trim().is_empty() {
        title.trim()
    } else if !fallback.trim().is_empty() {
        fallback.trim()
    } else {
        blank_title()
    };
    let ch = source
        .chars()
        .find(|c| c.is_alphanumeric())
        .or_else(|| {
            source
                .chars()
                .find(|c| !c.is_whitespace() && !c.is_control())
        })
        .unwrap_or_else(|| if crate::i18n::is_en() { 'N' } else { 'Н' });
    ch.to_uppercase().collect()
}

/// Computes destination index when pinning (`pin=true`) or unpinning (`pin=false`) `from`.
pub(crate) fn compute_pin_destination(pinned_flags: &[bool], from: usize, pin: bool) -> usize {
    if from >= pinned_flags.len() {
        return from;
    }
    let pinned_count = pinned_flags.iter().filter(|&&p| p).count();
    if pin {
        if pinned_flags[from] {
            from
        } else {
            pinned_count
        }
    } else if pinned_flags[from] {
        pinned_count.saturating_sub(1)
    } else {
        from
    }
}

/// Clamps `target` so a tab stays within its pinned or unpinned group.
pub(crate) fn clamp_group_target(pinned_flags: &[bool], from: usize, target: usize) -> usize {
    if pinned_flags.is_empty() || from >= pinned_flags.len() {
        return 0;
    }
    let pinned_count = pinned_flags.iter().filter(|&&p| p).count();
    if pinned_flags[from] {
        target.min(pinned_count.saturating_sub(1))
    } else {
        target.clamp(pinned_count, pinned_flags.len() - 1)
    }
}

/// Picks destination slot index inside `slot_ranges` (each `(x, width)`) using
/// the dragged tab's current center `dragged_center_x` and edge hysteresis so
/// swaps happen around half a tab width from any grab point without oscillation.
pub(crate) fn compute_drop_slot(
    slot_ranges: &[(i32, i32)],
    current_slot: usize,
    dragged_center_x: i32,
) -> usize {
    if slot_ranges.is_empty() {
        return 0;
    }
    let cur = current_slot.min(slot_ranges.len() - 1);
    let mut best = cur;
    for (i, &(x, w)) in slot_ranges.iter().enumerate() {
        let hyst = (w / 10).clamp(2, 6);
        if i < cur && dragged_center_x <= x + w - hyst {
            best = i;
            break;
        }
        if i > cur && dragged_center_x >= x + hyst {
            best = i;
        }
    }
    best
}

fn next_scroll(offset: usize, delta: i32, hidden_pins: usize, total: usize) -> usize {
    // During a regular drag, skip the pinned part of the combined offset
    // so the first step to the right already reveals a regular neighbour.
    let start = if delta > 0 {
        offset.max(hidden_pins)
    } else {
        offset
    };
    start
        .saturating_add_signed(delta as isize)
        .min(total.saturating_sub(1))
}

pub fn scroll_step(nav: &Nav, delta: i32) {
    {
        let mut state = nav.borrow_mut();
        let hidden_pins = if let Some(id) = state.dragging_tab_id
            && lone_regular(&state.tab_slots, id).is_some()
        {
            let pins = state.tabs.partition_point(|t| t.pinned);
            pins.saturating_sub(state.tab_slots.len() - 1)
        } else {
            0
        };
        state.tab_scroll = next_scroll(state.tab_scroll, delta, hidden_pins, state.tabs.len());
    }
    rebuild(nav);
}

pub fn index_of(nav: &Nav, id: i32) -> Option<usize> {
    nav.borrow().tabs.iter().position(|t| t.id == id)
}

pub fn can_drag_tab(nav: &Nav, id: i32) -> bool {
    let state = nav.borrow();
    let Some(tab) = state.tabs.iter().find(|t| t.id == id) else {
        return false;
    };
    state.tabs.iter().filter(|t| t.pinned == tab.pinned).count() >= 2
}

pub fn set_pinned(nav: &Nav, id: i32, pinned: bool) {
    let dest = {
        let mut state = nav.borrow_mut();
        let Some(from) = state.tabs.iter().position(|t| t.id == id) else {
            return;
        };
        if state.tabs[from].pinned == pinned {
            return;
        }
        let flags: Vec<bool> = state.tabs.iter().map(|t| t.pinned).collect();
        let dest = compute_pin_destination(&flags, from, pinned);
        let mut tab = state.tabs.remove(from);
        tab.pinned = pinned;
        state.tabs.insert(dest, tab);
        state.closing_session = None;
        state.tab_reveal = true;
        dest
    };
    smoke_event(&format!(
        "tab_pinned; id={id}; pinned={pinned}; index={dest}"
    ));
    rebuild(nav);
}

pub fn toggle_pinned(nav: &Nav, id: i32) {
    let currently_pinned = nav
        .borrow()
        .tabs
        .iter()
        .find(|t| t.id == id)
        .map(|t| t.pinned);
    if let Some(pinned) = currently_pinned {
        set_pinned(nav, id, !pinned);
    }
}

pub fn move_tab(nav: &Nav, id: i32, target_index: usize) -> bool {
    let moved = {
        let mut state = nav.borrow_mut();
        let Some(from) = state.tabs.iter().position(|t| t.id == id) else {
            return false;
        };
        let flags: Vec<bool> = state.tabs.iter().map(|t| t.pinned).collect();
        let to = clamp_group_target(&flags, from, target_index);
        if from == to {
            return false;
        }
        let tab = state.tabs.remove(from);
        state.tabs.insert(to, tab);
        state.closing_session = None;
        Some((from, to))
    };
    let Some((from, to)) = moved else {
        return false;
    };
    smoke_event(&format!("tab_moved; id={id}; from={from}; to={to}"));
    rebuild(nav);
    true
}

// The scroll timer can hide the source before the next mouse move, especially
// when only one unpinned tab fits. Anchor it to the closest visible slot of
// its own group, then apply the same midpoint rules as a normal drag.
fn drag_target(
    first: usize,
    ranges: &[(i32, i32)],
    source: usize,
    cursor_x: i32,
    grab_offset: i32,
) -> Option<usize> {
    let slot = source
        .saturating_sub(first)
        .min(ranges.len().checked_sub(1)?);
    let center = cursor_x - grab_offset + ranges[slot].1 / 2;
    let target = first + compute_drop_slot(ranges, slot, center);
    (target != source).then_some(target)
}

pub fn move_tab_by_cursor(nav: &Nav, id: i32, cursor_x_dip: i32, grab_offset_x: i32) -> bool {
    let target_index = {
        let state = nav.borrow();
        let Some(source) = state.tabs.iter().position(|t| t.id == id) else {
            return false;
        };
        let group = state
            .tab_slots
            .iter()
            .filter(|s| s.pinned == state.tabs[source].pinned);
        let Some(first) = group.clone().next() else {
            return false;
        };
        let ranges: Vec<_> = group
            .map(|s| {
                let b = s.tab_view.bounds_in_screen();
                (b.x, b.width)
            })
            .collect();
        drag_target(
            first.model_index,
            &ranges,
            source,
            cursor_x_dip,
            grab_offset_x,
        )
    };
    let Some(target_index) = target_index else {
        return false;
    };
    move_tab(nav, id, target_index)
}

fn destroy_drag_overlay(nav: &Nav) {
    let overlay = {
        let mut state = nav.borrow_mut();
        state.drag_overlay_size = (0, 0);
        state.drag_overlay.take()
    };
    if let Some(overlay) = overlay
        && overlay.is_valid() != 0
    {
        overlay.destroy();
    }
}

fn attach_drag_ghost(
    nav: &Nav,
    window: &Window,
    id: i32,
    width: i32,
    height: i32,
    pal: &theme::Palette,
) -> Option<OverlayController> {
    let (pinned, title, favicon, url, is_active) = {
        let state = nav.borrow();
        let tab = state.tabs.iter().find(|t| t.id == id)?;
        let url = if tab.pinned && tab.favicon.is_none() {
            tab.url()
        } else {
            String::new()
        };
        let is_active = state.browser.as_ref().map(|b| b.identifier()) == Some(id);
        (
            tab.pinned,
            tab.title.clone(),
            tab.favicon.clone(),
            url,
            is_active,
        )
    };
    let look = TabAppearance::floating(is_active, pal);
    let cap_w = theme::TAB_CAP_WIDTH as i32;
    let center_w = (width - 2 * cap_w).max(1);
    let bg = look.background;
    let tab_panel = panel_create(None)?;
    tab_panel.set_to_box_layout(Some(&BoxLayoutSettings {
        horizontal: 1,
        between_child_spacing: 0,
        cross_axis_alignment: AxisAlignment::START,
        ..Default::default()
    }));
    let mut left_delegate = TabButton::new(nav.clone(), id, false);
    let left_cap = label_button_create(Some(&mut left_delegate), Some(&CefString::from("")))?;
    let mut left_cap_view = View::from(&left_cap);
    tab_panel.add_child_view(Some(&mut left_cap_view));
    let center_panel = panel_create(None)?;
    center_panel.set_to_box_layout(Some(&BoxLayoutSettings {
        horizontal: 0,
        between_child_spacing: 0,
        cross_axis_alignment: AxisAlignment::STRETCH,
        ..Default::default()
    }));
    let top_h = look.top_height;
    let bottom_h = i32::from(look.bottom_border.is_some());
    let row_h = look.row_height;
    let top_color = look.top_color;
    let (top, _) = tab_edge(&center_panel, center_w, top_h, top_color)?;
    let (label, row, close) = if pinned {
        let text = if favicon.is_some() {
            String::new()
        } else {
            pinned_monogram(&title, Some(url.as_str()))
        };
        let mut delegate = TabButton::new(nav.clone(), id, false);
        let button =
            label_button_create(Some(&mut delegate), Some(&CefString::from(text.as_str())))?;
        button.set_font_list(Some(&CefString::from(theme::FONT_CAPTION)));
        button.set_horizontal_alignment(HorizontalAlignment::CENTER);
        button.set_insets(Some(&Insets::default()));
        button.set_focusable(0);
        button.set_ink_drop_enabled(0);
        let size = Size {
            width: center_w,
            height: row_h,
        };
        button.set_minimum_size(Some(&size));
        button.set_maximum_size(Some(&size));
        let mut view = View::from(&button);
        center_panel.add_child_view(Some(&mut view));
        (button, None, None)
    } else {
        let row = panel_create(None)?;
        row.set_to_box_layout(Some(&BoxLayoutSettings {
            horizontal: 1,
            between_child_spacing: 0,
            cross_axis_alignment: AxisAlignment::CENTER,
            ..Default::default()
        }));
        let label_w = (width - CLOSE_W).max(MIN_LABEL);
        let label_w_inner = (label_w - 2 * cap_w).max(1);
        let has_favicon = favicon.is_some();
        let mut delegate = TabButton::new(nav.clone(), id, false);
        let button = label_button_create(
            Some(&mut delegate),
            Some(&CefString::from(
                label_for_width(&title, label_w, has_favicon).as_str(),
            )),
        )?;
        button.set_font_list(Some(&CefString::from(theme::FONT_CAPTION)));
        button.set_horizontal_alignment(HorizontalAlignment::LEFT);
        button.set_insets(Some(&Insets {
            top: 0,
            left: theme::SPACE_02,
            bottom: 0,
            right: theme::SPACE_02,
        }));
        button.set_focusable(0);
        button.set_ink_drop_enabled(0);
        let size = Size {
            width: label_w_inner,
            height: row_h,
        };
        button.set_minimum_size(Some(&size));
        button.set_maximum_size(Some(&size));
        let mut view = View::from(&button);
        row.add_child_view(Some(&mut view));
        let mut close_delegate = TabButton::new(nav.clone(), id, true);
        let close = label_button_create(Some(&mut close_delegate), Some(&CefString::from("")));
        if let Some(close) = &close {
            let size = Size {
                width: CLOSE_W,
                height: row_h,
            };
            close.set_minimum_size(Some(&size));
            close.set_maximum_size(Some(&size));
            close.set_focusable(0);
            close.set_ink_drop_enabled(0);
            let mut view = View::from(close);
            row.add_child_view(Some(&mut view));
        }
        let mut row_view = View::from(&row);
        center_panel.add_child_view(Some(&mut row_view));
        (button, Some(row_view), close)
    };
    let bottom = look
        .bottom_border
        .and_then(|color| tab_edge(&center_panel, center_w, bottom_h, color));
    let mut center_view = View::from(&center_panel);
    tab_panel.add_child_view(Some(&mut center_view));
    center_view.set_background_color(bg);
    let mut right_delegate = TabButton::new(nav.clone(), id, false);
    let right_cap = label_button_create(Some(&mut right_delegate), Some(&CefString::from("")))?;
    let mut right_cap_view = View::from(&right_cap);
    tab_panel.add_child_view(Some(&mut right_cap_view));
    let mut tab_view = View::from(&tab_panel);
    tab_view.set_size(Some(&Size { width, height }));
    let overlay = window.add_overlay_view(Some(&mut tab_view), DockingMode::CUSTOM, 0)?;
    // CEF applies the window theme on attachment. Paint the entire surface
    // afterwards, including the transparent parts of the title and close icon.
    tab_view.set_background_color(look.bottom_border.unwrap_or(bg));
    center_view.set_background_color(bg);
    top.set_background_color(top_color);
    if let Some((bottom, _)) = bottom {
        bottom.set_background_color(pal.border_subtle);
    }
    if let Some(row) = row {
        row.set_background_color(bg);
    }
    View::from(&label).set_background_color(bg);
    let mut favicon = favicon;
    for state in [
        ButtonState::NORMAL,
        ButtonState::HOVERED,
        ButtonState::PRESSED,
    ] {
        label.set_text_color(state, pal.fg_primary);
        if let Some(icon) = &mut favicon {
            label.set_image(state, Some(icon));
        }
    }
    if let Some(close) = close {
        toolbar_style::apply_with_palette(&close, Icon::CloseTab, false, pal);
        View::from(&close).set_background_color(bg);
    }
    apply_tab_cap(&left_cap, pal, &look, height, false);
    apply_tab_cap(&right_cap, pal, &look, height, true);
    Some(overlay)
}

pub fn begin_drag(nav: &Nav, id: i32, grab_offset_x: i32, cursor_x_dip: i32) {
    destroy_drag_overlay(nav);
    nav.borrow_mut().dragging_tab_id = Some(id);
    let (window, slot_size) = {
        let state = nav.borrow();
        let window = state
            .tab_strip
            .as_ref()
            .and_then(|p| View::from(p).window());
        let size = state.tab_slots.iter().find(|s| s.id == id).map(|s| {
            let b = s.tab_view.bounds();
            (b.width.max(PINNED_W), b.height.max(INACTIVE_HEIGHT))
        });
        (window, size)
    };
    if let (Some(window), Some((w, h))) = (window, slot_size) {
        let pal = theme::palette_for_window(Some(&window));
        if let Some(overlay) = attach_drag_ghost(nav, &window, id, w, h, &pal) {
            {
                let mut state = nav.borrow_mut();
                state.drag_overlay = Some(overlay.clone());
                state.drag_overlay_size = (w, h);
            }
            rebuild(nav);
            update_drag_overlay(nav, id, grab_offset_x, cursor_x_dip);
            overlay.set_visible(1);
        }
    }
}

pub fn update_drag_overlay(nav: &Nav, id: i32, grab_offset_x: i32, cursor_x_dip: i32) {
    let (overlay, (ghost_w, ghost_h), window, strip_bounds) = {
        let state = nav.borrow();
        let Some(overlay) = state.drag_overlay.clone() else {
            return;
        };
        if state.dragging_tab_id != Some(id) {
            return;
        }
        // Only the floating copy crosses the separator. With one visible
        // regular slot, clamping it to the group would freeze it in place.
        let Some(tab) = state.tabs.iter().find(|t| t.id == id) else {
            return;
        };
        let free = lone_regular(&state.tab_slots, id).is_some();
        let mut slots = state
            .tab_slots
            .iter()
            .filter(|s| free || s.pinned == tab.pinned);
        let Some(first) = slots.next() else {
            return;
        };
        let last = slots.next_back().unwrap_or(first);
        let left = first.tab_view.bounds_in_screen();
        let right = last.tab_view.bounds_in_screen();
        let window = state
            .tab_strip
            .as_ref()
            .and_then(|p| View::from(p).window());
        (
            overlay,
            state.drag_overlay_size,
            window,
            // Leave the position counter visible at the right arrow.
            (
                left.x,
                right.x + right.width + if free { right.width } else { 0 },
            ),
        )
    };
    if overlay.is_valid() == 0 || ghost_w <= 0 || ghost_h <= 0 {
        return;
    }
    let Some(window) = window else { return };
    let (min_x, max_right) = strip_bounds;
    if min_x > max_right {
        return;
    }
    let client = window.client_area_bounds_in_screen();
    let desired_screen_x =
        (cursor_x_dip - grab_offset_x).clamp(min_x, (max_right - ghost_w).max(min_x));
    let local_x = desired_screen_x - client.x;
    let local_y = DRAG_GAP + (TAB_HEIGHT - ghost_h).max(0);
    overlay.set_bounds(Some(&Rect {
        x: local_x,
        y: local_y,
        width: ghost_w,
        height: ghost_h,
    }));
}

pub fn end_drag(nav: &Nav) {
    destroy_drag_overlay(nav);
    let was_dragging = {
        let mut state = nav.borrow_mut();
        state.dragging_tab_id.take().is_some()
    };
    if was_dragging {
        rebuild(nav);
    }
}

fn contains(rect: &Rect, p: &Point) -> bool {
    rect.width > 0
        && rect.height > 0
        && p.x >= rect.x
        && p.x < rect.x + rect.width
        && p.y >= rect.y
        && p.y < rect.y + rect.height
}

pub fn hit_test_tab(nav: &Nav, dip: &Point) -> Option<TabHit> {
    let state = nav.borrow();
    for slot in &state.tab_slots {
        if slot.tab_view.is_visible() == 0 || slot.tab_view.is_drawn() == 0 {
            continue;
        }
        let bounds = slot.tab_view.bounds_in_screen();
        if contains(&bounds, dip) {
            let on_close = slot
                .close_view
                .as_ref()
                .is_some_and(|v| v.is_visible() != 0 && contains(&v.bounds_in_screen(), dip));
            return Some(TabHit {
                id: slot.id,
                on_close,
                bounds,
            });
        }
    }
    None
}

pub fn drag_scroll_direction(nav: &Nav, dip: &Point) -> i32 {
    {
        let state = nav.borrow();
        if let Some(id) = state.dragging_tab_id
            && let Some(slot) = lone_regular(&state.tab_slots, id)
        {
            let b = slot.tab_view.bounds_in_screen();
            let pins = state.tabs.partition_point(|t| t.pinned);
            return single_slot_scroll(
                slot.model_index.saturating_sub(pins),
                state.tabs.len() - pins,
                dip.x - b.x,
                b.width,
            );
        }
    }
    let (left, right) = nav.borrow().tab_strip_arrows.clone();
    if let Some(view) = left
        && view.is_visible() != 0
        && view.is_enabled() != 0
    {
        let b = view.bounds_in_screen();
        if dip.x <= b.x + b.width + 12 {
            return -1;
        }
    }
    if let Some(view) = right
        && view.is_visible() != 0
        && view.is_enabled() != 0
    {
        let b = view.bounds_in_screen();
        if dip.x >= b.x - 12 {
            return 1;
        }
    }
    0
}

fn single_slot_scroll(index: usize, count: usize, x: i32, width: i32) -> i32 {
    if x <= 0 && index > 0 {
        -1
    } else if x >= width && index + 1 < count {
        1
    } else {
        0
    }
}

wrap_task! {
    struct CloseAfterRestore { nav: Nav, survivor: i32, targets: Vec<i32> }
    impl Task {
        fn execute(&self) {
            // OnAfterCreated runs inside Chrome's tab insertion. Let it unwind
            // before changing focus or dispatching any beforeunload handlers.
            let browser = self.nav.borrow().tabs.iter()
                .find(|t| t.id == self.survivor).and_then(|t| t.browser().cloned());
            if let Some(browser) = browser {
                activate(&self.nav, &browser);
                close_many(&self.nav, self.survivor, &self.targets);
            }
        }
    }
}

fn close_many(nav: &Nav, keep_id: i32, target_ids: &[i32]) {
    if target_ids.is_empty() {
        return;
    }
    let (live, removed, count) = {
        let mut state = nav.borrow_mut();
        if !state
            .tabs
            .iter()
            .any(|t| t.browser().is_some() && !target_ids.contains(&t.id))
        {
            // Navigating the last live tab in place would leak its history,
            // sessionStorage and mute state into a different restored tab.
            // Leave all originals intact if the new tab cannot be created.
            let Some(TabKind::Deferred { url }) = state
                .tabs
                .iter()
                .find(|t| t.id == keep_id && !target_ids.contains(&t.id))
                .map(|t| t.kind.clone())
            else {
                return;
            };
            drop(state);
            materialize_deferred(nav, keep_id, url, target_ids.to_vec());
            return;
        }
        let mut live = Vec::new();
        let before = state.tabs.len();
        state.tabs.retain(|t| {
            if !target_ids.contains(&t.id) {
                return true;
            }
            if let Some(browser) = t.browser() {
                live.push(browser.clone());
                return true; // Only OnBeforeClose removes live tabs.
            }
            false
        });
        state.closing_session = None;
        (live, state.tabs.len() != before, state.tabs.len())
    };
    if removed {
        smoke_event(&format!("tab_closed; count={count}"));
        rebuild(nav);
    }
    for browser in live {
        close(&browser);
    }
}

wrap_menu_model_delegate! {
    struct TabContextMenuModel { nav: Nav, tab_id: i32 }
    impl MenuModelDelegate {
        fn execute_command(
            &self,
            _menu_model: Option<&mut MenuModel>,
            command_id: i32,
            _event_flags: EventFlags,
        ) {
            execute_context_command(&self.nav, self.tab_id, command_id);
        }
    }
}

fn build_context_menu(nav: &Nav, tab_id: i32) -> Option<MenuModel> {
    let (pinned, is_live, is_muted, can_reload, can_duplicate, has_others, has_right) = {
        let state = nav.borrow();
        let idx = state.tabs.iter().position(|t| t.id == tab_id)?;
        let tab = &state.tabs[idx];
        let url = tab.url();
        let is_live = tab.browser().is_some();
        let is_muted = tab
            .browser()
            .and_then(|b| b.host())
            .is_some_and(|h| h.is_audio_muted() != 0);
        let is_blank = url.is_empty() || url == "about:blank";
        let can_reload = !is_live || !is_blank;
        let can_duplicate = !is_blank;
        let has_others = state.tabs.iter().any(|t| t.id != tab_id && !t.pinned);
        let has_right = state.tabs.iter().skip(idx + 1).any(|t| !t.pinned);
        (
            tab.pinned,
            is_live,
            is_muted,
            can_reload,
            can_duplicate,
            has_others,
            has_right,
        )
    };
    let mut delegate = TabContextMenuModel::new(nav.clone(), tab_id);
    let model = menu_model_create(Some(&mut delegate))?;
    model.add_item(
        CTX_NEW_TAB_RIGHT,
        Some(&CefString::from(crate::i18n::t(
            "Новая вкладка справа",
            "New tab to the right",
        ))),
    );
    model.add_separator();
    model.add_item(
        CTX_RELOAD,
        Some(&CefString::from(crate::i18n::t("Обновить", "Reload"))),
    );
    model.set_enabled(CTX_RELOAD, can_reload.into());
    model.add_item(
        CTX_DUPLICATE,
        Some(&CefString::from(crate::i18n::t("Дублировать", "Duplicate"))),
    );
    model.set_enabled(CTX_DUPLICATE, can_duplicate.into());
    model.add_item(
        CTX_PIN_TOGGLE,
        Some(&CefString::from(if pinned {
            crate::i18n::t("Открепить вкладку", "Unpin tab")
        } else {
            crate::i18n::t("Закрепить вкладку", "Pin tab")
        })),
    );
    model.add_item(
        CTX_MUTE_TOGGLE,
        Some(&CefString::from(if is_muted {
            crate::i18n::t("Включить звук вкладки", "Unmute tab")
        } else {
            crate::i18n::t("Выключить звук вкладки", "Mute tab")
        })),
    );
    model.set_enabled(CTX_MUTE_TOGGLE, is_live.into());
    model.add_separator();
    model.add_item(
        CTX_CLOSE,
        Some(&CefString::from(crate::i18n::t(
            "Закрыть вкладку",
            "Close tab",
        ))),
    );
    model.add_item(
        CTX_CLOSE_OTHERS,
        Some(&CefString::from(crate::i18n::t(
            "Закрыть другие вкладки",
            "Close other tabs",
        ))),
    );
    model.set_enabled(CTX_CLOSE_OTHERS, has_others.into());
    model.add_item(
        CTX_CLOSE_RIGHT,
        Some(&CefString::from(crate::i18n::t(
            "Закрыть вкладки справа",
            "Close tabs to the right",
        ))),
    );
    model.set_enabled(CTX_CLOSE_RIGHT, has_right.into());
    Some(model)
}

pub fn execute_context_command(nav: &Nav, tab_id: i32, command_id: i32) {
    smoke_event(&format!(
        "tab_context_command; id={tab_id}; cmd={command_id}"
    ));
    match command_id {
        CTX_NEW_TAB_RIGHT => {
            open_after(nav, tab_id, "about:blank", false);
        }
        CTX_RELOAD => {
            enum ReloadKind {
                Live(Browser),
                Deferred(String),
            }
            let target = {
                let state = nav.borrow();
                state
                    .tabs
                    .iter()
                    .find(|t| t.id == tab_id)
                    .map(|t| match &t.kind {
                        TabKind::Live(b) => ReloadKind::Live(b.clone()),
                        TabKind::Deferred { url } => ReloadKind::Deferred(url.clone()),
                    })
            };
            match target {
                Some(ReloadKind::Live(b)) => b.reload(),
                Some(ReloadKind::Deferred(url)) => {
                    materialize_deferred(nav, tab_id, url, Vec::new())
                }
                None => {}
            }
        }
        CTX_DUPLICATE => {
            let url = {
                let state = nav.borrow();
                state
                    .tabs
                    .iter()
                    .find(|t| t.id == tab_id)
                    .map(Tab::url)
                    .unwrap_or_default()
            };
            if !url.is_empty() && url != "about:blank" {
                open_after(nav, tab_id, &url, false);
            }
        }
        CTX_PIN_TOGGLE => toggle_pinned(nav, tab_id),
        CTX_MUTE_TOGGLE => {
            let (host, is_active_tab) = {
                let state = nav.borrow();
                let tab = state.tabs.iter().find(|t| t.id == tab_id);
                let host = tab.and_then(|t| t.browser()).and_then(|b| b.host());
                let active = tab
                    .and_then(|t| t.browser())
                    .is_some_and(|b| state.browser.as_ref().is_some_and(|a| same(a, b)));
                (host, active)
            };
            if let Some(host) = host {
                let next_muted = host.is_audio_muted() == 0;
                host.set_audio_muted(next_muted.into());
                let muted = host.is_audio_muted() != 0;
                crate::page_indicators::remember_mute(nav, tab_id, muted);
                if is_active_tab {
                    crate::page_indicators::sync_mute(nav);
                }
                smoke_event(&format!("tab_muted; id={tab_id}; muted={muted}"));
            }
        }
        CTX_CLOSE => close_id(nav, tab_id),
        CTX_CLOSE_OTHERS => {
            let targets: Vec<i32> = {
                let state = nav.borrow();
                state
                    .tabs
                    .iter()
                    .filter(|t| t.id != tab_id && !t.pinned)
                    .map(|t| t.id)
                    .collect()
            };
            close_many(nav, tab_id, &targets);
        }
        CTX_CLOSE_RIGHT => {
            let targets: Vec<i32> = {
                let state = nav.borrow();
                let Some(idx) = state.tabs.iter().position(|t| t.id == tab_id) else {
                    return;
                };
                state
                    .tabs
                    .iter()
                    .skip(idx + 1)
                    .filter(|t| !t.pinned)
                    .map(|t| t.id)
                    .collect()
            };
            close_many(nav, tab_id, &targets);
        }
        _ => {}
    }
}

pub fn show_context_menu(nav: &Nav, tab_id: i32, screen_point: Point) {
    let window = nav
        .borrow()
        .tab_strip
        .as_ref()
        .and_then(|p| View::from(p).window());
    let Some(window) = window else { return };
    let Some(mut model) = build_context_menu(nav, tab_id) else {
        return;
    };
    smoke_event(&format!("tab_context_menu_open; id={tab_id}"));
    window.show_menu(
        Some(&mut model),
        Some(&screen_point),
        MenuAnchorPosition::TOPLEFT,
    );
}

wrap_panel_delegate! {
    struct StripPanel { nav: Nav, root: bool }
    impl ViewDelegate {
        fn on_layout_changed(&self, view: Option<&mut View>, new_bounds: Option<&Rect>) {
            if !self.root { return; }
            // Minimized Windows frames can alternate between transient widths.
            // The first visible layout must refit even at the old width.
            if view.and_then(|v| v.window()).is_some_and(|w| w.is_minimized() != 0) {
                self.nav.borrow_mut().tab_strip_width = -1;
                return;
            }
            update_drag(&self.nav);
            // Tab widths follow the strip width: refit after a resize.
            let width = new_bounds.map_or(0, |b| b.width);
            let changed = {
                let mut state = self.nav.borrow_mut();
                std::mem::replace(&mut state.tab_strip_width, width) != width
            };
            if changed {
                let mut task = TabAction::new(self.nav.clone(), 9, 0);
                post_task(ThreadId::UI, Some(&mut task));
            }
        }
        // CEF restores theme backgrounds on a theme change (also on window
        // activation): repaint the strip once the change has unwound.
        fn on_theme_changed(&self, _view: Option<&mut View>) {
            if self.root {
                let mut task = TabAction::new(self.nav.clone(), 9, 0);
                post_task(ThreadId::UI, Some(&mut task));
            }
        }
    }
    impl PanelDelegate {}
}

wrap_button_delegate! {
    struct TabButton { nav: Nav, id: i32, close: bool }
    impl ViewDelegate {}
    impl ButtonDelegate {
        fn on_button_pressed(&self, _button: Option<&mut Button>) {
            // The strip is rebuilt on activation and closing, which destroys
            // this button: act after its click handler has returned.
            let mut task = TabAction::new(self.nav.clone(), if self.close { 8 } else { 7 }, self.id);
            post_task(ThreadId::UI, Some(&mut task));
        }
    }
}

wrap_button_delegate! {
    struct ScrollButton { nav: Nav, delta: i32 }
    impl ViewDelegate {}
    impl ButtonDelegate {
        fn on_button_pressed(&self, _button: Option<&mut Button>) {
            let mut task = TabAction::new(self.nav.clone(), 10, self.delta);
            post_task(ThreadId::UI, Some(&mut task));
        }
    }
}

wrap_button_delegate! {
    struct NewTabButton { nav: Nav }
    impl ViewDelegate {}
    impl ButtonDelegate {
        fn on_button_pressed(&self, _button: Option<&mut Button>) {
            let mut task = TabAction::new(self.nav.clone(), 1, 0);
            post_task(ThreadId::UI, Some(&mut task));
        }
    }
}

/// Tab geometry (DIP): title, close button, gap; scroll arrows and new-tab button.
const CLOSE_W: i32 = 24;
const GAP_W: i32 = 4;
const PINNED_W: i32 = 36;
const PINNED_SEP_W: i32 = 8;
const MIN_LABEL: i32 = 56;
const MAX_LABEL: i32 = 220;
const ARROW_W: i32 = 24;
const NEW_TAB_W: i32 = 36;
const DRAG_FREE: i32 = 64;

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct StripFit {
    pub pinned_first: usize,
    pub pinned_shown: usize,
    pub normal_first: usize,
    pub normal_shown: usize,
    pub label_width: i32,
    pub arrows: bool,
}

impl StripFit {
    // Model indices remain valid for hit testing even when both groups overflow.
    fn visible_indices(&self, pinned_count: usize) -> impl Iterator<Item = usize> {
        let normal_start = pinned_count + self.normal_first;
        (self.pinned_first..self.pinned_first + self.pinned_shown)
            .chain(normal_start..normal_start + self.normal_shown)
    }
}

/// Which tabs fit in `available` DIP and how wide their titles are.
/// Returns (first shown, how many, title width, arrows needed). Tabs shrink
/// down to MIN_LABEL; beyond that a window of tabs scrolls, kept around the
/// active one when `reveal` is set.
pub(crate) fn fit(
    count: usize,
    available: i32,
    scroll: usize,
    active: Option<usize>,
    reveal: bool,
) -> (usize, usize, i32, bool) {
    if count == 0 {
        return (0, 0, MAX_LABEL, false);
    }
    let unit = MIN_LABEL + CLOSE_W + GAP_W;
    let per =
        |space: i32, n: usize| (space / n as i32 - CLOSE_W - GAP_W).clamp(MIN_LABEL, MAX_LABEL);
    if count <= (available.max(0) / unit) as usize {
        return (0, count, per(available, count), false);
    }
    let space = available - 2 * ARROW_W;
    let shown = ((space / unit).max(1) as usize).min(count);
    let mut first = scroll.min(count - shown);
    if reveal && let Some(a) = active {
        if a < first {
            first = a;
        } else if a >= first + shown {
            first = a + 1 - shown;
        }
    }
    (first, shown, per(space, shown), true)
}

fn clamp_scroll_window(
    count: usize,
    shown: usize,
    scroll: usize,
    active: Option<usize>,
    reveal: bool,
) -> usize {
    if shown >= count {
        return 0;
    }
    let mut first = scroll.min(count - shown);
    if reveal && let Some(a) = active {
        if a < first {
            first = a;
        } else if a >= first + shown {
            first = a + 1 - shown;
        }
    }
    first
}

/// Fits both pinned tabs (fixed `PINNED_W`) and unpinned tabs into `available` DIP.
pub(crate) fn fit_strip(
    pinned_count: usize,
    normal_count: usize,
    available: i32,
    scroll: usize,
    active: Option<usize>,
    reveal: bool,
) -> StripFit {
    if pinned_count == 0 {
        let (normal_first, normal_shown, label_width, arrows) =
            fit(normal_count, available, scroll, active, reveal);
        return StripFit {
            pinned_first: 0,
            pinned_shown: 0,
            normal_first,
            normal_shown,
            label_width,
            arrows,
        };
    }
    let pinned_unit = PINNED_W + GAP_W;
    if normal_count == 0 {
        if pinned_count <= (available.max(0) / pinned_unit) as usize {
            return StripFit {
                pinned_first: 0,
                pinned_shown: pinned_count,
                normal_first: 0,
                normal_shown: 0,
                label_width: MAX_LABEL,
                arrows: false,
            };
        }
        let space = (available - 2 * ARROW_W).max(pinned_unit);
        let pinned_shown = ((space / pinned_unit).max(1) as usize).min(pinned_count);
        let pinned_first = clamp_scroll_window(pinned_count, pinned_shown, scroll, active, reveal);
        return StripFit {
            pinned_first,
            pinned_shown,
            normal_first: 0,
            normal_shown: 0,
            label_width: MAX_LABEL,
            arrows: true,
        };
    }

    let normal_unit = MIN_LABEL + CLOSE_W + GAP_W;
    // Only widths on screen are bounded by i32. A session's total width need
    // not fit in a CEF coordinate, even when each group fits in a usize.
    let rem = (available.max(0) as usize)
        .saturating_sub(PINNED_SEP_W as usize)
        .saturating_sub(pinned_count.saturating_mul(pinned_unit as usize));
    if normal_count <= rem / normal_unit as usize {
        let label_width =
            ((rem / normal_count) as i32 - CLOSE_W - GAP_W).clamp(MIN_LABEL, MAX_LABEL);
        return StripFit {
            pinned_first: 0,
            pinned_shown: pinned_count,
            normal_first: 0,
            normal_shown: normal_count,
            label_width,
            arrows: false,
        };
    }

    let usable = (available - 2 * ARROW_W - PINNED_SEP_W).max(normal_unit);
    let max_pinned = ((usable - normal_unit).max(0) / pinned_unit).max(1) as usize;
    let pinned_shown = pinned_count.min(max_pinned);
    let rem_for_normal = (usable - (pinned_shown as i32) * pinned_unit).max(normal_unit);
    let normal_shown = ((rem_for_normal / normal_unit).max(1) as usize).min(normal_count);
    let label_width =
        (rem_for_normal / normal_shown as i32 - CLOSE_W - GAP_W).clamp(MIN_LABEL, MAX_LABEL);

    let pinned_active = active.filter(|&a| a < pinned_count);
    let normal_active = active.and_then(|a| a.checked_sub(pinned_count));
    let pinned_overflow = pinned_count.saturating_sub(pinned_shown);
    let mut pinned_first = clamp_scroll_window(
        pinned_count,
        pinned_shown,
        scroll,
        pinned_active,
        reveal && pinned_active.is_some(),
    );
    let normal_scroll = if pinned_shown < pinned_count {
        scroll.saturating_sub(pinned_overflow)
    } else {
        scroll
    };
    let mut normal_first = clamp_scroll_window(
        normal_count,
        normal_shown,
        normal_scroll,
        normal_active,
        reveal && normal_active.is_some(),
    );
    // The strip stores one offset: all pinned steps precede the normal
    // steps. Revealing a tab can move one group across that boundary.
    // Keep both windows representable by their sum on the next rebuild.
    if pinned_first < pinned_overflow && normal_first > 0 {
        if pinned_active.is_some() {
            normal_first = 0;
        } else {
            pinned_first = pinned_overflow;
        }
    }
    StripFit {
        pinned_first,
        pinned_shown,
        normal_first,
        normal_shown,
        label_width,
        arrows: true,
    }
}

/// Private key code patch 0020 uses for a wheel over the tab strip.
pub const WHEEL_KEY_CODE: i32 = 0x434d;

/// Scroll the tab strip one tab per wheel event: wheel up or left shows
/// earlier tabs. Returns false when the strip does not scroll.
pub fn wheel(nav: &Nav, delta: i32) -> bool {
    if delta == 0 || nav.borrow().tab_strip.is_none() {
        return false;
    }
    let step = if delta > 0 { -1 } else { 1 };
    let mut task = TabAction::new(nav.clone(), 10, step);
    post_task(ThreadId::UI, Some(&mut task));
    true
}

/// View ids of the caption buttons (D055).
const MINIMIZE_ID: i32 = 2003;
const MAXIMIZE_ID: i32 = 2004;
const CLOSE_ID: i32 = 2005;
/// Strip height above the tabs left free for dragging the window.
const DRAG_GAP: i32 = theme::STRIP_DRAG_GAP;
const TAB_HEIGHT: i32 = theme::TAB_HEIGHT;
const INACTIVE_HEIGHT: i32 = theme::INACTIVE_TAB_HEIGHT;
const CAPTION_SIZE: Size = Size {
    width: theme::CAPTION_WIDTH,
    height: theme::STRIP_HEIGHT,
};

struct TabAppearance {
    background: u32,
    top_height: i32,
    top_color: u32,
    row_height: i32,
    bottom_border: Option<u32>,
}

impl TabAppearance {
    fn floating(active: bool, pal: &theme::Palette) -> Self {
        let mut look = Self::for_tab(active, false, pal);
        if !active {
            look.background = pal.bg_hover;
        }
        look
    }

    fn for_tab(is_active: bool, is_dragging: bool, pal: &theme::Palette) -> Self {
        if is_dragging {
            return Self {
                background: pal.bg_strip,
                top_height: if is_active { 2 } else { 1 },
                top_color: if is_active {
                    pal.accent
                } else {
                    pal.border_subtle
                },
                row_height: if is_active {
                    TAB_HEIGHT - 2
                } else {
                    INACTIVE_HEIGHT - 2
                },
                bottom_border: (!is_active).then_some(pal.border_subtle),
            };
        }
        Self {
            background: if is_active {
                pal.bg_toolbar
            } else {
                pal.bg_tab_inactive
            },
            top_height: if is_active { 2 } else { 1 },
            top_color: if is_active {
                pal.accent
            } else {
                pal.bevel_highlight
            },
            row_height: if is_active {
                TAB_HEIGHT - 2
            } else {
                INACTIVE_HEIGHT - 2
            },
            bottom_border: (!is_active).then_some(pal.border_subtle),
        }
    }
}

wrap_panel_delegate! {
    struct FixedBox { width: i32, height: crate::UiRef<std::cell::Cell<i32>> }
    impl ViewDelegate {
        fn preferred_size(&self, _view: Option<&mut View>) -> Size {
            Size { width: self.width, height: self.height.get() }
        }
        fn minimum_size(&self, _view: Option<&mut View>) -> Size {
            Size { width: self.width, height: self.height.get() }
        }
    }
    impl PanelDelegate {}
}

type TabCapKey = (usize, bool, u32, u32, u32, usize);
thread_local! {
    static TAB_CAP_IMAGES: std::cell::RefCell<Vec<(TabCapKey, Image)>> = const { std::cell::RefCell::new(Vec::new()) };
}

pub fn clear_images() {
    TAB_CAP_IMAGES.with_borrow_mut(Vec::clear);
}

fn apply_tab_cap(
    button: &LabelButton,
    pal: &theme::Palette,
    look: &TabAppearance,
    height: i32,
    right_side: bool,
) {
    // Leave the last DIP to the panel background. A line inside the
    // bitmap bleeds into the fill when CEF resamples it at fractional DPI.
    let height = height - i32::from(look.bottom_border.is_some());
    let h_usize = height.max(1) as usize;
    let top_h = look.top_height.max(1) as usize;
    let key = (
        h_usize,
        right_side,
        pal.bg_strip,
        look.background,
        look.top_color,
        top_h,
    );
    let image = TAB_CAP_IMAGES.with_borrow(|cache| {
        cache
            .iter()
            .find(|(k, _)| k == &key)
            .map(|(_, img)| img.clone())
    });
    let mut image = match image {
        Some(img) => img,
        None => {
            let Some(img) = image_create() else {
                return;
            };
            for (scale_f, factor) in [(1.0f32, 1usize), (2.0, 2)] {
                let w = theme::TAB_CAP_WIDTH * factor;
                let h = h_usize * factor;
                let bitmap = theme::compose_tab_cap_bitmap(
                    w,
                    h,
                    theme::RADIUS_CONTROL * factor as f32,
                    right_side,
                    pal.bg_strip,
                    look.background,
                    look.top_color,
                    top_h,
                    factor,
                );
                img.add_bitmap(
                    scale_f,
                    w as i32,
                    h as i32,
                    ColorType::RGBA_8888,
                    AlphaType::POSTMULTIPLIED,
                    Some(&bitmap),
                );
            }
            TAB_CAP_IMAGES.with_borrow_mut(|cache| {
                if cache.len() >= 64 {
                    cache.clear();
                }
                cache.push((key, img.clone()));
            });
            img
        }
    };
    let size = Size {
        width: theme::TAB_CAP_WIDTH as i32,
        height,
    };
    button.set_minimum_size(Some(&size));
    button.set_maximum_size(Some(&size));
    button.set_insets(Some(&Insets::default()));
    button.set_focusable(0);
    button.set_ink_drop_enabled(0);
    for state in [
        ButtonState::NORMAL,
        ButtonState::HOVERED,
        ButtonState::PRESSED,
        ButtonState::DISABLED,
    ] {
        button.set_image(state, Some(&mut image));
    }
    View::from(button).set_background_color(pal.bg_strip);
}

fn tab_edge(
    parent: &Panel,
    width: i32,
    height: i32,
    color: u32,
) -> Option<(View, crate::UiRef<std::cell::Cell<i32>>)> {
    let h_cell = crate::UiRef::new(std::cell::Cell::new(height));
    let mut delegate = FixedBox::new(width, h_cell.clone());
    let edge = panel_create(Some(&mut delegate))?;
    let mut v = View::from(&edge);
    parent.add_child_view(Some(&mut v));
    v.set_background_color(color);
    Some((v, h_cell))
}

// Reserve the original hit-test geometry without drawing a second favicon,
// title or close button underneath the moving tab.
fn drag_gap(
    panel: &Panel,
    pal: &theme::Palette,
    id: i32,
    model_index: usize,
    pinned: bool,
    size: Size,
) -> Option<TabSlot> {
    let (tab_view, _) = tab_edge(panel, size.width, size.height, pal.bg_strip)?;
    Some(TabSlot {
        id,
        pinned,
        tab_view,
        close_view: None,
        model_index,
        parts: None,
    })
}

fn caption_icon(id: i32, window: Option<&Window>) -> Icon {
    match id {
        MINIMIZE_ID => Icon::Minimize,
        MAXIMIZE_ID if window.is_some_and(|w| w.is_maximized() != 0) => Icon::Restore,
        MAXIMIZE_ID => Icon::Maximize,
        _ => Icon::CloseWindow,
    }
}

fn restyle_caption(id: i32, view: Option<&mut View>, focused: bool) {
    let window = view.as_ref().and_then(|v| v.window());
    let icon = caption_icon(id, window.as_ref());
    toolbar_style::apply_view(view, icon, focused);
}

wrap_button_delegate! {
    struct CaptionButton { id: i32 }
    impl ViewDelegate {
        fn on_theme_changed(&self, view: Option<&mut View>) { restyle_caption(self.id, view, false); }
        fn on_focus(&self, view: Option<&mut View>) { restyle_caption(self.id, view, true); }
        fn on_blur(&self, view: Option<&mut View>) { restyle_caption(self.id, view, false); }
    }
    impl ButtonDelegate {
        fn on_button_pressed(&self, button: Option<&mut Button>) {
            let Some(window) = button.and_then(|b| View::from(&*b).window()) else { return };
            smoke_event(&format!("caption_pressed; id={}", self.id));
            match self.id {
                MINIMIZE_ID => window.minimize(),
                MAXIMIZE_ID if window.is_maximized() != 0 => window.restore(),
                MAXIMIZE_ID => window.maximize(),
                _ => window.close(),
            }
        }
    }
}

/// Maximize and restore swap the middle caption icon.
pub fn window_state_changed(window: &mut Window) {
    if let Some(mut view) = window.view_for_id(MAXIMIZE_ID) {
        let icon = caption_icon(MAXIMIZE_ID, Some(window));
        toolbar_style::apply_view(Some(&mut view), icon, false);
    }
}

/// Creates the strip: the window's title bar with the tabs and the caption
/// buttons (D055). The window adds it above the toolbar.
pub fn strip(nav: &Nav) -> Option<Panel> {
    let mut delegate = StripPanel::new(nav.clone(), true);
    let outer = panel_create(Some(&mut delegate))?;
    let outer_layout = outer.set_to_box_layout(Some(&BoxLayoutSettings {
        horizontal: 1,
        cross_axis_alignment: AxisAlignment::START,
        ..Default::default()
    }))?;
    let mut tabs_delegate = StripPanel::new(nav.clone(), false);
    let tabs = panel_create(Some(&mut tabs_delegate))?;
    tabs.set_to_box_layout(Some(&BoxLayoutSettings {
        horizontal: 1,
        between_child_spacing: 0,
        inside_border_insets: Insets {
            top: DRAG_GAP,
            left: theme::SPACE_03,
            bottom: 0,
            right: theme::SPACE_03,
        },
        cross_axis_alignment: AxisAlignment::END,
        ..Default::default()
    }))?;
    let mut tabs_view = View::from(&tabs);
    tabs_view.set_size(Some(&Size {
        width: 0,
        height: TAB_HEIGHT + DRAG_GAP,
    }));
    outer.add_child_view(Some(&mut tabs_view));
    outer_layout.set_flex_for_view(Some(&mut tabs_view), 1);
    for (id, name) in [
        (MINIMIZE_ID, crate::i18n::t("Свернуть", "Minimize")),
        (MAXIMIZE_ID, crate::i18n::t("Развернуть", "Maximize")),
        (CLOSE_ID, crate::i18n::t("Закрыть", "Close")),
    ] {
        let mut delegate = CaptionButton::new(id);
        let Some(button) = label_button_create(Some(&mut delegate), Some(&CefString::from("")))
        else {
            continue;
        };
        let name = CefString::from(name);
        button.set_tooltip_text(Some(&name));
        button.set_accessible_name(Some(&name));
        button.set_focusable(0);
        button.set_ink_drop_enabled(0);
        button.set_horizontal_alignment(HorizontalAlignment::CENTER);
        button.set_minimum_size(Some(&CAPTION_SIZE));
        button.set_maximum_size(Some(&CAPTION_SIZE));
        toolbar_style::apply(&button, caption_icon(id, None), false);
        let mut view = View::from(&button);
        view.set_id(id);
        outer.add_child_view(Some(&mut view));
    }
    View::from(&outer).set_id(TAB_STRIP_ID);
    nav.borrow_mut().tab_strip = Some(tabs);
    Some(outer)
}

/// The strip is draggable except over the tabs and the caption buttons.
fn update_drag(nav: &Nav) {
    let Some(tabs) = nav.borrow().tab_strip.clone() else {
        return;
    };
    let tabs = View::from(&tabs);
    let Some(window) = tabs.window() else { return };
    let Some(outer) = tabs.parent_view() else {
        return;
    };
    if outer.is_visible() == 0 {
        window.set_draggable_regions(Some(&[]));
        return;
    }
    // cef-rs convert_point_to_window clones Point and drops out-param writes,
    // so derive window client coordinates from screen bounds directly.
    let origin = window.client_area_bounds_in_screen();
    let rect = |v: &View, draggable| -> Option<DraggableRegion> {
        let b = v.bounds_in_screen();
        if b.width <= 0 || b.height <= 0 {
            return None;
        }
        Some(DraggableRegion {
            bounds: Rect {
                x: b.x - origin.x,
                y: b.y - origin.y,
                width: b.width,
                height: b.height,
            },
            draggable,
        })
    };
    let mut regions = Vec::new();
    if let Some(r) = rect(&outer, 1) {
        regions.push(r);
    }
    if let Some(panel) = tabs.as_panel() {
        for i in 0..panel.child_view_count() {
            if let Some(child) = panel.child_view_at(i as i32)
                && let Some(r) = rect(&child, 0)
            {
                regions.push(r);
            }
        }
    }
    for id in [MINIMIZE_ID, MAXIMIZE_ID, CLOSE_ID] {
        if let Some(button) = window.view_for_id(id)
            && let Some(r) = rect(&button, 0)
        {
            regions.push(r);
        }
    }
    window.set_draggable_regions(Some(&regions));
}

fn label_limited(title: &str, max_chars: usize) -> String {
    let title = if is_blank_title(title) {
        blank_title()
    } else {
        title
    };
    let mut chars = title.chars();
    let mut text: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        text.push('…');
    }
    text
}

fn label_for_width(title: &str, label_width: i32, has_favicon: bool) -> String {
    let avail_px = label_width - 16 - if has_favicon { 20 } else { 0 };
    let max_chars = (avail_px / 7).clamp(5, 34) as usize;
    label_limited(title, max_chars)
}

#[cfg(test)]
fn label(title: &str) -> String {
    label_limited(title, 24)
}

// Verify both slots before changing any views. Pinned and regular groups
// have independent visible ranges, so the combined scroll is not an index.
fn switch_visible(nav: &Nav, old: i32, new: i32) -> Option<()> {
    let (panel, items) = {
        let s = nav.borrow();
        if old == new
            || s.fullscreen
            || s.dragging_tab_id.is_some()
            || s.browser.as_ref()?.identifier() != new
        {
            return None;
        }
        let get = |id| {
            let slot = s.tab_slots.iter().find(|x| x.id == id)?;
            let model = s.tabs.get(slot.model_index)?;
            if model.id != id || model.pinned != slot.pinned || model.browser().is_none() {
                return None;
            }
            let parts = slot.parts.clone()?;
            let close = match (slot.pinned, &parts.row, &slot.close_view) {
                (true, None, None) => None,
                (false, Some(_), Some(v)) => Some(v.as_button()?.as_label_button()?),
                _ => return None,
            };
            Some((slot.tab_view.clone(), parts, close))
        };
        (s.tab_strip.clone()?, [get(old)?, get(new)?])
    };
    let window = View::from(&panel).window()?;
    let pal = theme::palette_for_window(Some(&window));
    let cap_w = theme::TAB_CAP_WIDTH as i32;
    for (index, (cell, tab, close)) in items.into_iter().enumerate() {
        let active = index == 1;
        let look = TabAppearance::for_tab(active, false, &pal);
        let cap_h = if active { TAB_HEIGHT } else { INACTIVE_HEIGHT };
        tab.top_height.set(look.top_height);
        tab.top.set_size(Some(&Size {
            width: tab.label_width - 2 * cap_w + if close.is_some() { CLOSE_W } else { 0 },
            height: look.top_height,
        }));
        tab.top.set_background_color(look.top_color);
        tab.bottom.set_background_color(pal.border_subtle);
        tab.bottom.set_visible(look.bottom_border.is_some().into());
        let paint = |v: &LabelButton, width| {
            let size = Size {
                width,
                height: look.row_height,
            };
            v.set_minimum_size(Some(&size));
            v.set_maximum_size(Some(&size));
            View::from(v).set_background_color(look.background);
        };
        paint(&tab.title, (tab.label_width - 2 * cap_w).max(1));
        if let Some(close) = &close {
            paint(close, CLOSE_W);
        }
        tab.title.set_text_color(
            ButtonState::NORMAL,
            if active {
                pal.fg_primary
            } else {
                pal.fg_secondary
            },
        );
        if let Some(row) = tab.row {
            row.set_background_color(look.background);
        }
        tab.center.set_background_color(look.background);
        cell.set_background_color(look.bottom_border.unwrap_or(pal.bg_strip));
        apply_tab_cap(&tab.left_cap, &pal, &look, cap_h, false);
        apply_tab_cap(&tab.right_cap, &pal, &look, cap_h, true);
    }
    nav.borrow_mut().tab_reveal = false;
    panel.layout();
    update_drag(nav);
    Some(())
}

/// Redraw the strip on structural or theme changes.
pub fn rebuild(nav: &Nav) {
    let (panel, fullscreen, scroll, reveal, dragging_tab_id) = {
        let mut state = nav.borrow_mut();
        let reveal = std::mem::take(&mut state.tab_reveal);
        (
            state.tab_strip.clone(),
            state.fullscreen,
            state.tab_scroll,
            reveal,
            state
                .dragging_tab_id
                .filter(|_| state.drag_overlay.is_some()),
        )
    };
    let Some(panel) = panel else { return };
    let strip = View::from(&panel);
    let window = strip.window();
    let pal = theme::palette_for_window(window.as_ref());
    let outer = strip.parent_view();
    // CEF panels paint an opaque theme background; colour both levels.
    strip.set_background_color(pal.bg_strip);
    if let Some(outer) = &outer {
        outer.set_background_color(pal.bg_strip);
    }
    for id in [MINIMIZE_ID, MAXIMIZE_ID, CLOSE_ID] {
        if let Some(button) = window.as_ref().and_then(|w| w.view_for_id(id)) {
            button.set_background_color(pal.bg_strip);
            if let Some(label_btn) = button.as_button().and_then(|b| b.as_label_button()) {
                let icon = caption_icon(id, window.as_ref());
                toolbar_style::apply_with_palette(&label_btn, icon, false, &pal);
            }
        }
    }
    panel.remove_all_child_views();
    // Strip width less the caption buttons and the insets; before the first
    // layout, the window width.
    let width = match outer.as_ref().map(|o| o.bounds().width) {
        Some(w) if w > 0 => w,
        _ => window.as_ref().map_or(1100, |w| w.bounds().width),
    };
    // DRAG_FREE stays empty right of the tabs: a place to grab the window
    // even when the tabs overflow.
    let available = width - 3 * CAPTION_SIZE.width - 16 - DRAG_FREE - NEW_TAB_W;
    // Copy only the visible slots before calling Views outside the borrow.
    let (active, pinned_count, normal_count, fit_res, tabs) = {
        let state = nav.borrow();
        let active = state.browser.as_ref().map(|b| b.identifier());
        let active_index = state.tabs.iter().position(|t| Some(t.id) == active);
        let pinned_count = state.tabs.iter().filter(|t| t.pinned).count();
        let normal_count = state.tabs.len() - pinned_count;
        let fit_res = fit_strip(
            pinned_count,
            normal_count,
            available,
            scroll,
            active_index,
            reveal,
        );
        let tabs: Vec<_> = fit_res
            .visible_indices(pinned_count)
            .map(|index| {
                let t = &state.tabs[index];
                let url = if t.pinned && t.favicon.is_none() {
                    t.url()
                } else {
                    String::new()
                };
                (t.id, t.title.clone(), t.favicon.clone(), index, url)
            })
            .collect();
        (active, pinned_count, normal_count, fit_res, tabs)
    };
    nav.borrow_mut().tab_scroll = if fit_res.pinned_shown < pinned_count {
        fit_res.pinned_first + fit_res.normal_first
    } else {
        fit_res.normal_first
    };

    let arrow = |icon: Icon, delta: i32, enabled: bool| -> Option<View> {
        let mut delegate = ScrollButton::new(nav.clone(), delta);
        let button = label_button_create(Some(&mut delegate), Some(&CefString::from("")))?;
        let name = CefString::from(if delta < 0 {
            crate::i18n::t("Прокрутить вкладки влево", "Scroll tabs left")
        } else {
            crate::i18n::t("Прокрутить вкладки вправо", "Scroll tabs right")
        });
        button.set_tooltip_text(Some(&name));
        button.set_accessible_name(Some(&name));
        let size = Size {
            width: ARROW_W,
            height: INACTIVE_HEIGHT,
        };
        button.set_minimum_size(Some(&size));
        button.set_maximum_size(Some(&size));
        button.set_horizontal_alignment(HorizontalAlignment::CENTER);
        let mut view = View::from(&button);
        panel.add_child_view(Some(&mut view));
        view.set_background_color(pal.bg_strip);
        button.set_focusable(0);
        button.set_ink_drop_enabled(0);
        toolbar_style::apply_with_palette(&button, icon, false, &pal);
        button.set_enabled(enabled.into());
        Some(view)
    };
    let left_arrow_view = if fit_res.arrows {
        arrow(
            Icon::ScrollLeft,
            -1,
            fit_res.pinned_first > 0 || fit_res.normal_first > 0,
        )
    } else {
        None
    };

    let mut slots = Vec::with_capacity(fit_res.pinned_shown + fit_res.normal_shown);

    let add_gap = || {
        let mut delegate = FixedBox::new(
            GAP_W,
            crate::UiRef::new(std::cell::Cell::new(INACTIVE_HEIGHT)),
        );
        if let Some(gap) = panel_create(Some(&mut delegate)) {
            let mut gap = View::from(&gap);
            panel.add_child_view(Some(&mut gap));
            gap.set_background_color(pal.bg_strip);
        }
    };

    let cap_w = theme::TAB_CAP_WIDTH as i32;
    for (id, title, favicon, model_index, url) in &tabs[..fit_res.pinned_shown] {
        let is_active = Some(*id) == active;
        let is_dragging = Some(*id) == dragging_tab_id;
        let look = TabAppearance::for_tab(is_active, is_dragging, &pal);
        let cap_h = if is_active {
            TAB_HEIGHT
        } else {
            INACTIVE_HEIGHT
        };
        if is_dragging
            && let Some(gap) = drag_gap(
                &panel,
                &pal,
                *id,
                *model_index,
                true,
                Size {
                    width: PINNED_W,
                    height: cap_h,
                },
            )
        {
            slots.push(gap);
            add_gap();
            continue;
        }
        let center_w = (PINNED_W - 2 * cap_w).max(1);
        let Some(tab_panel) = panel_create(None) else {
            continue;
        };
        tab_panel.set_to_box_layout(Some(&BoxLayoutSettings {
            horizontal: 1,
            between_child_spacing: 0,
            cross_axis_alignment: AxisAlignment::START,
            ..Default::default()
        }));
        let mut left_delegate = TabButton::new(nav.clone(), *id, false);
        let Some(left_cap) =
            label_button_create(Some(&mut left_delegate), Some(&CefString::from("")))
        else {
            continue;
        };
        let mut left_cap_view = View::from(&left_cap);
        tab_panel.add_child_view(Some(&mut left_cap_view));
        let Some(center_panel) = panel_create(None) else {
            continue;
        };
        center_panel.set_to_box_layout(Some(&BoxLayoutSettings {
            horizontal: 0,
            between_child_spacing: 0,
            cross_axis_alignment: AxisAlignment::STRETCH,
            ..Default::default()
        }));
        let top = tab_edge(&center_panel, center_w, look.top_height, look.top_color);
        let text = if favicon.is_some() {
            String::new()
        } else {
            pinned_monogram(title, Some(url.as_str()))
        };
        let mut delegate = TabButton::new(nav.clone(), *id, false);
        let Some(button) =
            label_button_create(Some(&mut delegate), Some(&CefString::from(text.as_str())))
        else {
            continue;
        };
        let full = CefString::from(if is_blank_title(title) {
            blank_title()
        } else {
            title.as_str()
        });
        button.set_tooltip_text(Some(&full));
        button.set_accessible_name(Some(&full));
        button.set_font_list(Some(&CefString::from(theme::FONT_CAPTION)));
        button.set_horizontal_alignment(HorizontalAlignment::CENTER);
        button.set_insets(Some(&Insets::default()));
        button.set_focusable(0);
        button.set_ink_drop_enabled(0);
        let size = Size {
            width: center_w,
            height: look.row_height,
        };
        button.set_minimum_size(Some(&size));
        button.set_maximum_size(Some(&size));
        let mut view = View::from(&button);
        center_panel.add_child_view(Some(&mut view));
        button.set_text_color(
            ButtonState::NORMAL,
            if is_dragging {
                pal.fg_disabled
            } else if is_active {
                pal.fg_primary
            } else {
                pal.fg_secondary
            },
        );
        button.set_text_color(ButtonState::HOVERED, pal.fg_primary);
        button.set_text_color(ButtonState::PRESSED, pal.fg_primary);
        if let Some(mut icon) = favicon.clone() {
            for state in [
                ButtonState::NORMAL,
                ButtonState::HOVERED,
                ButtonState::PRESSED,
            ] {
                button.set_image(state, Some(&mut icon));
            }
        }
        let bottom = tab_edge(&center_panel, center_w, 1, pal.border_subtle);
        if let Some((edge, _)) = &bottom {
            edge.set_visible(look.bottom_border.is_some().into());
        }
        let mut center_view = View::from(&center_panel);
        tab_panel.add_child_view(Some(&mut center_view));
        let mut right_delegate = TabButton::new(nav.clone(), *id, false);
        let Some(right_cap) =
            label_button_create(Some(&mut right_delegate), Some(&CefString::from("")))
        else {
            continue;
        };
        let mut right_cap_view = View::from(&right_cap);
        tab_panel.add_child_view(Some(&mut right_cap_view));
        let mut tab_view = View::from(&tab_panel);
        // Attach before painting so CEF's attach-time OnThemeChanged cannot
        // overwrite our active/inactive tab colours back to theme defaults.
        panel.add_child_view(Some(&mut tab_view));
        tab_view.set_background_color(look.bottom_border.unwrap_or(pal.bg_strip));
        center_view.set_background_color(look.background);
        view.set_background_color(look.background);
        if let Some((top_v, _)) = &top {
            top_v.set_background_color(look.top_color);
        }
        if let Some((bot_v, _)) = &bottom {
            bot_v.set_background_color(pal.border_subtle);
        }
        apply_tab_cap(&left_cap, &pal, &look, cap_h, false);
        apply_tab_cap(&right_cap, &pal, &look, cap_h, true);
        slots.push(TabSlot {
            id: *id,
            pinned: true,
            tab_view,
            close_view: None,
            model_index: *model_index,
            parts: top
                .zip(bottom)
                .map(|((top, top_height), (bottom, _))| TabParts {
                    title: button,
                    row: None,
                    center: center_view,
                    top,
                    top_height,
                    bottom,
                    left_cap,
                    right_cap,
                    label_width: PINNED_W,
                }),
        });
        add_gap();
    }

    if fit_res.pinned_shown > 0
        && fit_res.normal_shown > 0
        && let Some(sep) = panel_create(None)
    {
        sep.set_to_box_layout(Some(&BoxLayoutSettings {
            horizontal: 1,
            inside_border_insets: Insets {
                top: theme::SPACE_03,
                left: 3,
                bottom: theme::SPACE_03,
                right: 4,
            },
            cross_axis_alignment: AxisAlignment::CENTER,
            ..Default::default()
        }));
        let mut line_delegate =
            FixedBox::new(1, crate::UiRef::new(std::cell::Cell::new(theme::SPACE_05)));
        if let Some(line) = panel_create(Some(&mut line_delegate)) {
            let mut line_view = View::from(&line);
            sep.add_child_view(Some(&mut line_view));
            line_view.set_background_color(pal.border_subtle);
        }
        let mut sep_view = View::from(&sep);
        sep_view.set_size(Some(&Size {
            width: PINNED_SEP_W,
            height: INACTIVE_HEIGHT,
        }));
        panel.add_child_view(Some(&mut sep_view));
        sep_view.set_background_color(pal.bg_strip);
    }

    for (id, title, favicon, model_index, _) in &tabs[fit_res.pinned_shown..] {
        let is_active = Some(*id) == active;
        let is_dragging = Some(*id) == dragging_tab_id;
        let look = TabAppearance::for_tab(is_active, is_dragging, &pal);
        let cap_h = if is_active {
            TAB_HEIGHT
        } else {
            INACTIVE_HEIGHT
        };
        if is_dragging
            && fit_res.normal_shown > 1
            && let Some(gap) = drag_gap(
                &panel,
                &pal,
                *id,
                *model_index,
                false,
                Size {
                    width: fit_res.label_width + CLOSE_W,
                    height: cap_h,
                },
            )
        {
            slots.push(gap);
            add_gap();
            continue;
        }
        let label_w_inner = (fit_res.label_width - 2 * cap_w).max(1);
        let center_w = label_w_inner + CLOSE_W;
        let Some(tab_panel) = panel_create(None) else {
            continue;
        };
        tab_panel.set_to_box_layout(Some(&BoxLayoutSettings {
            horizontal: 1,
            between_child_spacing: 0,
            cross_axis_alignment: AxisAlignment::START,
            ..Default::default()
        }));
        let mut left_delegate = TabButton::new(nav.clone(), *id, false);
        let Some(left_cap) =
            label_button_create(Some(&mut left_delegate), Some(&CefString::from("")))
        else {
            continue;
        };
        let mut left_cap_view = View::from(&left_cap);
        tab_panel.add_child_view(Some(&mut left_cap_view));
        let Some(center_panel) = panel_create(None) else {
            continue;
        };
        center_panel.set_to_box_layout(Some(&BoxLayoutSettings {
            horizontal: 0,
            between_child_spacing: 0,
            cross_axis_alignment: AxisAlignment::STRETCH,
            ..Default::default()
        }));
        let top = tab_edge(&center_panel, center_w, look.top_height, look.top_color);
        let Some(row) = panel_create(None) else {
            continue;
        };
        row.set_to_box_layout(Some(&BoxLayoutSettings {
            horizontal: 1,
            between_child_spacing: 0,
            cross_axis_alignment: AxisAlignment::CENTER,
            ..Default::default()
        }));

        let mut delegate = TabButton::new(nav.clone(), *id, false);
        let show_position = is_dragging && fit_res.normal_shown == 1;
        let text = if show_position {
            format!("{}/{}", *model_index - pinned_count + 1, normal_count)
        } else {
            label_for_width(title, fit_res.label_width, favicon.is_some())
        };
        let Some(button) =
            label_button_create(Some(&mut delegate), Some(&CefString::from(text.as_str())))
        else {
            continue;
        };
        let full = CefString::from(if is_blank_title(title) {
            blank_title()
        } else {
            title.as_str()
        });
        button.set_tooltip_text(Some(&full));
        button.set_accessible_name(Some(&full));
        button.set_font_list(Some(&CefString::from(theme::FONT_CAPTION)));
        button.set_horizontal_alignment(HorizontalAlignment::LEFT);
        button.set_insets(Some(&Insets {
            top: 0,
            left: theme::SPACE_02,
            bottom: 0,
            right: theme::SPACE_02,
        }));
        button.set_focusable(0);
        button.set_ink_drop_enabled(0);
        let size = Size {
            width: label_w_inner,
            height: look.row_height,
        };
        button.set_minimum_size(Some(&size));
        button.set_maximum_size(Some(&size));
        let mut view = View::from(&button);
        row.add_child_view(Some(&mut view));
        button.set_text_color(
            ButtonState::NORMAL,
            if show_position {
                pal.fg_primary
            } else if is_dragging {
                pal.fg_disabled
            } else if is_active {
                pal.fg_primary
            } else {
                pal.fg_secondary
            },
        );
        button.set_text_color(ButtonState::HOVERED, pal.fg_primary);
        button.set_text_color(ButtonState::PRESSED, pal.fg_primary);
        if !show_position && let Some(mut icon) = favicon.clone() {
            for state in [
                ButtonState::NORMAL,
                ButtonState::HOVERED,
                ButtonState::PRESSED,
            ] {
                button.set_image(state, Some(&mut icon));
            }
        }
        let mut close_view = None;
        let mut close_delegate = TabButton::new(nav.clone(), *id, true);
        if let Some(close) =
            label_button_create(Some(&mut close_delegate), Some(&CefString::from("")))
        {
            let name = CefString::from(crate::i18n::t("Закрыть вкладку", "Close tab"));
            close.set_tooltip_text(Some(&name));
            close.set_accessible_name(Some(&name));
            let size = Size {
                width: CLOSE_W,
                height: look.row_height,
            };
            close.set_minimum_size(Some(&size));
            close.set_maximum_size(Some(&size));
            close.set_focusable(0);
            close.set_ink_drop_enabled(0);
            let mut cv = View::from(&close);
            row.add_child_view(Some(&mut cv));
            toolbar_style::apply_with_palette(&close, Icon::CloseTab, false, &pal);
            close_view = Some(cv);
        }
        let mut row_view = View::from(&row);
        center_panel.add_child_view(Some(&mut row_view));
        let bottom = tab_edge(&center_panel, center_w, 1, pal.border_subtle);
        if let Some((edge, _)) = &bottom {
            edge.set_visible(look.bottom_border.is_some().into());
        }
        let mut center_view = View::from(&center_panel);
        tab_panel.add_child_view(Some(&mut center_view));
        let mut right_delegate = TabButton::new(nav.clone(), *id, false);
        let Some(right_cap) =
            label_button_create(Some(&mut right_delegate), Some(&CefString::from("")))
        else {
            continue;
        };
        let mut right_cap_view = View::from(&right_cap);
        tab_panel.add_child_view(Some(&mut right_cap_view));
        let mut tab_view = View::from(&tab_panel);
        // Attach before painting so CEF's attach-time OnThemeChanged cannot
        // overwrite our active/inactive tab colours back to theme defaults.
        panel.add_child_view(Some(&mut tab_view));
        tab_view.set_background_color(look.bottom_border.unwrap_or(pal.bg_strip));
        center_view.set_background_color(look.background);
        row_view.set_background_color(look.background);
        view.set_background_color(look.background);
        if let Some(cv) = &close_view {
            cv.set_background_color(look.background);
        }
        if let Some((top_v, _)) = &top {
            top_v.set_background_color(look.top_color);
        }
        if let Some((bot_v, _)) = &bottom {
            bot_v.set_background_color(pal.border_subtle);
        }
        apply_tab_cap(&left_cap, &pal, &look, cap_h, false);
        apply_tab_cap(&right_cap, &pal, &look, cap_h, true);
        slots.push(TabSlot {
            id: *id,
            pinned: false,
            tab_view,
            close_view,
            model_index: *model_index,
            parts: top
                .zip(bottom)
                .map(|((top, top_height), (bottom, _))| TabParts {
                    title: button,
                    row: Some(row_view),
                    center: center_view,
                    top,
                    top_height,
                    bottom,
                    left_cap,
                    right_cap,
                    label_width: fit_res.label_width,
                }),
        });
        add_gap();
    }
    let right_arrow_view = if fit_res.arrows {
        arrow(
            Icon::ScrollRight,
            1,
            fit_res.pinned_first + fit_res.pinned_shown < pinned_count
                || fit_res.normal_first + fit_res.normal_shown < normal_count,
        )
    } else {
        None
    };
    {
        let mut state = nav.borrow_mut();
        state.tab_slots = slots;
        state.tab_strip_arrows = (left_arrow_view, right_arrow_view);
    }
    let mut new_tab_delegate = NewTabButton::new(nav.clone());
    if let Some(new_tab) =
        label_button_create(Some(&mut new_tab_delegate), Some(&CefString::from("")))
    {
        let name = CefString::from(crate::i18n::t("Новая вкладка (Ctrl+T)", "New tab (Ctrl+T)"));
        new_tab.set_tooltip_text(Some(&name));
        new_tab.set_accessible_name(Some(&name));
        let size = Size {
            width: NEW_TAB_W,
            height: INACTIVE_HEIGHT,
        };
        new_tab.set_minimum_size(Some(&size));
        new_tab.set_maximum_size(Some(&size));
        new_tab.set_horizontal_alignment(HorizontalAlignment::CENTER);
        new_tab.set_insets(Some(&Insets::default()));
        let mut view = View::from(&new_tab);
        panel.add_child_view(Some(&mut view));
        view.set_background_color(pal.bg_strip);
        new_tab.set_focusable(0);
        new_tab.set_ink_drop_enabled(0);
        toolbar_style::apply_with_palette(&new_tab, Icon::NewTab, false, &pal);
    }
    if let Some(outer) = &outer {
        outer.set_visible((!fullscreen).into());
    }
    panel.layout();
    if let Some(window) = window {
        window.layout();
    }
    update_drag(nav);
}

pub(crate) fn snapshot_session_locked(state: &crate::Navigation) -> crate::startup::Session {
    let active_id = state.browser.as_ref().map(|b| b.identifier());
    let mut active = 0usize;
    let mut tabs = Vec::new();
    for tab in &state.tabs {
        let url = tab.url();
        if !crate::startup::is_restorable_url(&url) {
            continue;
        }
        if Some(tab.id) == active_id {
            active = tabs.len();
        }
        tabs.push(crate::startup::SavedTab {
            url,
            title: crate::startup::sanitize_title(&tab.title),
            pinned: tab.pinned,
        });
    }
    crate::startup::Session { active, tabs }
}

/// Smoke-only: presses a strip button through its delegate, as a click does.
/// `activate:N`, `close:N`, `pin:N`, `unpin:N`, `toggle_pin:N`, `move:FROM:TO`,
/// `ctx:INDEX:CMD`, `ctx_menu:INDEX`, `close_window`, `list`.
pub fn probe(nav: &Nav, command: &str) {
    let (action, rest) = command.split_once(':').unwrap_or((command, "0"));
    let (index, arg) = match rest.split_once(':') {
        Some((a, b)) => (
            a.parse::<usize>().unwrap_or(0),
            b.parse::<i32>().unwrap_or(0),
        ),
        None => (rest.parse::<usize>().unwrap_or(0), 0),
    };
    let id = nav.borrow().tabs.get(index).map(|t| t.id);
    match (action, id) {
        ("activate", Some(id)) => TabButton::new(nav.clone(), id, false).on_button_pressed(None),
        ("close", Some(id)) => TabButton::new(nav.clone(), id, true).on_button_pressed(None),
        ("new", _) => NewTabButton::new(nav.clone()).on_button_pressed(None),
        ("pin", Some(id)) => set_pinned(nav, id, true),
        ("unpin", Some(id)) => set_pinned(nav, id, false),
        ("toggle_pin", Some(id)) => toggle_pinned(nav, id),
        ("move", Some(id)) => {
            move_tab(nav, id, arg.max(0) as usize);
        }
        ("ctx", Some(id)) => execute_context_command(nav, id, arg),
        ("ctx_menu", Some(id)) => {
            if let Some(model) = build_context_menu(nav, id) {
                let mut items = Vec::new();
                for i in 0..model.count() {
                    if model.type_at(i) == MenuItemType::SEPARATOR {
                        continue;
                    }
                    let cmd = model.command_id_at(i);
                    let enabled = model.is_enabled_at(i) != 0;
                    let label = CefString::from(&model.label_at(i)).to_string();
                    items.push(format!("{cmd}:{enabled}:{label}"));
                }
                smoke_event(&format!(
                    "tabs_ctx_menu; id={id}; items={}",
                    items.join("|")
                ));
            }
        }
        ("close_window", _) => {
            let mut task = TabAction::new(nav.clone(), 11, 0);
            post_task(ThreadId::UI, Some(&mut task));
        }
        _ => {}
    }
    let strip = {
        let state = nav.borrow();
        let active = state
            .browser
            .as_ref()
            .and_then(|b| state.tabs.iter().position(|t| t.matches_browser(b)));
        let live = state
            .tabs
            .iter()
            .filter(|t| matches!(t.kind, TabKind::Live(_)))
            .count();
        let deferred = state.tabs.len() - live;
        let pinned = state.tabs.iter().filter(|t| t.pinned).count();
        let order: Vec<String> = state
            .tabs
            .iter()
            .map(|t| {
                let kind = if t.pinned { "P" } else { "N" };
                let u = t.url();
                let short = if u.is_empty() {
                    "about:blank"
                } else {
                    u.as_str()
                };
                format!("{kind}:{short}")
            })
            .collect();
        format!(
            "count={}; active={active:?}; strip_visible={}; live={live}; deferred={deferred}; pinned={pinned}; order={}",
            state.tabs.len(),
            state
                .tab_strip
                .as_ref()
                .and_then(|p| View::from(p).parent_view())
                .is_some_and(|v| v.is_visible() != 0),
            order.join(",")
        )
    };
    smoke_event(&format!("tabs_probe; {command}; {strip}"));
}

#[cfg(test)]
mod fit_tests {
    #[test]
    fn floating_tabs_use_one_opaque_fill_and_keep_their_height() {
        for base in [0xff161514, 0xffe3e0d8] {
            let pal = crate::theme::palette(base);
            for active in [false, true] {
                let look = super::TabAppearance::floating(active, &pal);
                let height =
                    look.top_height + look.row_height + i32::from(look.bottom_border.is_some());
                assert_eq!(
                    height,
                    if active {
                        super::TAB_HEIGHT
                    } else {
                        super::INACTIVE_HEIGHT
                    }
                );
                assert_eq!(
                    look.background,
                    if active { pal.bg_toolbar } else { pal.bg_hover }
                );
                assert_eq!(look.background >> 24, 255);
                assert_ne!(look.background, pal.bg_strip);
            }
        }
    }

    #[test]
    fn shell_relaunch_skips_extension_and_settings_windows() {
        let mut state = crate::Navigation {
            tabs_enabled: true,
            ..Default::default()
        };
        assert!(super::is_regular_tab_window(&state));
        state.extension_window = true;
        assert!(!super::is_regular_tab_window(&state));
        state.extension_window = false;
        state.settings = true;
        assert!(!super::is_regular_tab_window(&state));
    }

    #[test]
    fn selection_keys_cover_eight_indices_and_the_last_tab() {
        use super::{FIRST_NUMBERED_TAB, LAST_TAB, NEXT_TAB, PREVIOUS_TAB, selection_action};
        assert_eq!(selection_action(NEXT_TAB), Some((3, 0)));
        assert_eq!(selection_action(PREVIOUS_TAB), Some((4, 0)));
        for index in 0..8 {
            assert_eq!(
                selection_action(FIRST_NUMBERED_TAB + index),
                Some((6, index))
            );
        }
        assert_eq!(selection_action(LAST_TAB), Some((5, 0)));
        assert_eq!(selection_action(1008), None);
        assert_eq!(selection_action(LAST_TAB + 1), None);
    }

    #[test]
    fn one_slot_drag_skips_hidden_pins_only_while_dragging_a_regular_tab() {
        let initial = fit_strip(40, 4, 600, 0, Some(40), true);
        assert_eq!((initial.pinned_shown, initial.normal_shown), (11, 1));
        let mut offset = initial.pinned_first + initial.normal_first;
        assert_eq!(offset, 0);
        assert_eq!(super::next_scroll(offset, 1, 0, 44), 1);
        let mut index = 0;
        for (x, expected) in [
            (120, 1),
            (120, 2),
            (120, 3),
            (120, 3),
            (-1, 2),
            (-1, 1),
            (-1, 0),
            (-1, 0),
            (120, 1),
        ] {
            let delta = super::single_slot_scroll(index, 4, x, 100);
            offset = super::next_scroll(offset, delta, 40 - initial.pinned_shown, 44);
            let fit = fit_strip(40, 4, 600, offset, None, false);
            index = fit.normal_first;
            assert_eq!(index, expected);
            assert_eq!(offset, 29 + expected);
        }
    }

    #[test]
    fn one_slot_drag_stops_at_group_edges_and_reverses_immediately() {
        for (i, x, step) in [
            (3, -300, -1),
            (1, 0, -1),
            (0, -300, 0),
            (0, 100, 1),
            (2, 120, 1),
            (3, 120, 0),
            (1, 50, 0),
        ] {
            assert_eq!(super::single_slot_scroll(i, 4, x, 100), step);
        }
    }

    #[test]
    fn edge_scroll_keeps_dragging_when_only_one_normal_tab_fits() {
        let mut source = 40;
        let mut order = [40, 41, 42, 43];
        for next in [41, 42, 43, 42, 41, 40] {
            let fit = fit_strip(40, 4, 600, 29 + next - 40, None, false);
            assert_eq!(fit.normal_shown, 1);
            let first = 40 + fit.normal_first;
            let x = if next > source { 620 } else { 0 };
            assert_eq!(first, next);
            let target = super::drag_target(first, &[(480, 100)], source, x, 50).unwrap();
            assert_eq!(target, next);
            order.swap(source - 40, target - 40);
            assert_eq!(order[target - 40], 40);
            assert_eq!(
                super::drag_target(first, &[(480, 100)], target, x, 50),
                None
            );
            source = target;
        }
        assert_eq!(order, [40, 41, 42, 43]);
        assert_eq!(super::drag_target(0, &[], 40, 620, 50), None);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn only_new_background_web_tabs_use_the_site_hint() {
        use super::{Pending, background_target};
        let mut p = Pending {
            url: "https://example.test/путь".into(),
            background: true,
            replace_id: None,
            insert_after_id: Some(3),
            close_after_restore: Vec::new(),
        };
        assert_eq!(background_target(&p).unwrap().as_bytes(), p.url.as_bytes());
        p.background = false;
        assert!(background_target(&p).is_none());
        p.background = true;
        p.replace_id = Some(-1);
        assert!(background_target(&p).is_none());
        p.replace_id = None;
        for url in [
            "about:blank",
            "chrome://settings",
            "file:///test",
            "http://a\0b",
        ] {
            p.url = url.into();
            assert!(background_target(&p).is_none());
        }
    }

    #[test]
    fn title_limit_preserves_unicode_and_marks_truncation() {
        let text = "я".repeat(24);
        assert_eq!(super::label(&text), text);
        assert_eq!(super::label(&format!("{text}a")), format!("{text}…"));
    }

    #[test]
    fn title_limit_adapts_to_tab_width_and_favicon() {
        let long = "а".repeat(40);
        let wide_no_icon = super::label_for_width(&long, 220, false);
        let wide_with_icon = super::label_for_width(&long, 220, true);
        let narrow = super::label_for_width(&long, 56, true);
        assert_eq!(wide_no_icon.chars().count(), 30); // 29 + '…'
        assert_eq!(wide_with_icon.chars().count(), 27); // 26 + '…'
        assert_eq!(narrow.chars().count(), 6); // 5 + '…'
        assert!(wide_no_icon.ends_with('…'));
        assert!(wide_with_icon.ends_with('…'));
        assert!(narrow.ends_with('…'));
    }

    use super::{
        StripFit, clamp_group_target, compute_drop_slot, compute_insert_index,
        compute_pin_destination, fit, fit_strip, pinned_monogram,
    };

    #[test]
    fn few_tabs_keep_full_width() {
        assert_eq!(fit(3, 1000, 0, Some(0), false), (0, 3, 220, false));
    }

    #[test]
    fn tabs_shrink_before_scrolling() {
        let (first, shown, width, arrows) = fit(10, 1000, 0, Some(0), false);
        assert_eq!((first, shown, arrows), (0, 10, false));
        assert_eq!(width, 1000 / 10 - 28);
    }

    #[test]
    fn overflow_scrolls_to_the_active_tab() {
        // 84 DIP per tab at minimum: 952 DIP after arrows holds 11 tabs.
        let (first, shown, _, arrows) = fit(30, 1000, 0, Some(25), true);
        assert!(arrows);
        assert_eq!(shown, 11);
        assert!(first <= 25 && 25 < first + shown);
        // Without reveal the user's scroll position stays.
        assert_eq!(fit(30, 1000, 3, Some(25), false).0, 3);
        // Scroll never passes the last full window.
        assert_eq!(fit(30, 1000, 29, None, false).0, 30 - 11);
    }

    #[test]
    fn fit_strip_handles_pinned_and_normal_groups() {
        assert_eq!(
            fit_strip(2, 2, 1000, 0, Some(0), false),
            StripFit {
                pinned_first: 0,
                pinned_shown: 2,
                normal_first: 0,
                normal_shown: 2,
                label_width: 220,
                arrows: false,
            }
        );
        // Overflow: 2 pinned (80 DIP) + sep (8) + arrows (48) = 136 -> 464 DIP for normal (5 tabs of 84).
        let over = fit_strip(2, 10, 600, 0, Some(8), true);
        assert!(over.arrows);
        assert_eq!(over.pinned_shown, 2);
        assert_eq!(over.normal_shown, 5);
        assert!(over.normal_first <= 6 && 6 < over.normal_first + over.normal_shown);
        // Pinned-only overflow.
        let pinned_only = fit_strip(10, 0, 200, 0, Some(7), true);
        assert!(pinned_only.arrows);
        assert_eq!(pinned_only.normal_shown, 0);
        assert_eq!(pinned_only.pinned_shown, 3);
        assert!(
            pinned_only.pinned_first <= 7
                && 7 < pinned_only.pinned_first + pinned_only.pinned_shown
        );
    }

    #[test]
    fn revealing_either_group_survives_rebuilding_an_overflowing_strip() {
        // Eleven pinned tabs and one normal tab fit. Jump from the left
        // edge to the last normal tab, then back to the first pinned tab.
        let mut scroll = 0;
        for active in [43, 0, 42, 10, 40, 39] {
            let fit = fit_strip(40, 4, 600, scroll, Some(active), true);
            assert!(fit.visible_indices(40).any(|index| index == active));
            scroll = fit.pinned_first + fit.normal_first;
            assert_eq!(fit_strip(40, 4, 600, scroll, Some(active), false), fit);
        }
    }

    #[test]
    fn visible_model_indices_keep_pinned_and_normal_offsets_separate() {
        let indices = |pins, scroll| {
            fit_strip(pins, 9000 - pins, 600, scroll, None, false)
                .visible_indices(pins)
                .collect::<Vec<_>>()
        };
        assert_eq!(indices(2, 42), [0, 1, 44, 45, 46, 47, 48]);
        // Eleven of forty pins fit beside one normal tab. Scrolling moves
        // the pinned window first, then advances the normal window.
        assert_eq!(indices(40, 5), (5..16).chain([40]).collect::<Vec<_>>());
        assert_eq!(indices(40, 32), (29..40).chain([43]).collect::<Vec<_>>());
        for pins in [0, 2, 40, 9000] {
            let last = indices(pins, 9000);
            assert_eq!(last.last(), Some(&8999));
            assert!(last.windows(2).all(|pair| pair[0] < pair[1]));
        }
    }

    #[test]
    fn large_model_width_does_not_overflow_screen_coordinates() {
        let count = i32::MAX as usize + 1;
        for pins in [0, 2, count - 1, count] {
            let layout = fit_strip(pins, count - pins, 600, 0, Some(count - 1), true);
            assert!(layout.arrows);
            assert!(layout.pinned_shown + layout.normal_shown <= 13);
            assert_eq!(layout.visible_indices(pins).last(), Some(count - 1));
        }
    }

    #[test]
    fn pinned_monogram_falls_back_cleanly() {
        assert_eq!(pinned_monogram("  example page", None), "E");
        assert_eq!(pinned_monogram("пример", None), "П");
        assert_eq!(pinned_monogram("", Some("https://rust-lang.org/")), "R");
        assert_eq!(pinned_monogram("   ", None), "Н");
    }

    #[test]
    fn pin_destination_and_group_clamping_respect_boundary() {
        let flags = [true, true, false, false, false];
        assert_eq!(compute_pin_destination(&flags, 3, true), 2);
        assert_eq!(compute_pin_destination(&flags, 0, false), 1);
        assert_eq!(compute_pin_destination(&flags, 1, false), 1);
        assert_eq!(clamp_group_target(&flags, 0, 4), 1);
        assert_eq!(clamp_group_target(&flags, 1, 0), 0);
        assert_eq!(clamp_group_target(&flags, 3, 0), 2);
        assert_eq!(clamp_group_target(&flags, 3, 99), 4);
    }

    #[test]
    fn drop_slot_uses_dragged_center_with_hysteresis() {
        let slots = [(8, 244), (256, 244), (504, 244)];
        // Grabbed near left edge, moved right by 130px: dragged center is 260 (< 256+6=262) -> stay 0.
        assert_eq!(compute_drop_slot(&slots, 0, 260), 0);
        // Dragged center crosses 262 -> swaps to 1.
        assert_eq!(compute_drop_slot(&slots, 0, 262), 1);
        // After swap cur=1 at same center 262 (> 8+244-6=246) -> no oscillation.
        assert_eq!(compute_drop_slot(&slots, 1, 262), 1);
        // Dragged back left to center 246 -> swaps back to 0.
        assert_eq!(compute_drop_slot(&slots, 1, 246), 0);
        // Multi-tab jump across slot 2.
        assert_eq!(compute_drop_slot(&slots, 0, 520), 2);
        // Pinned narrow tabs (36px, hyst=3).
        let pinned = [(8, 36), (48, 36)];
        assert_eq!(compute_drop_slot(&pinned, 0, 50), 0);
        assert_eq!(compute_drop_slot(&pinned, 0, 51), 1);
        assert_eq!(compute_drop_slot(&pinned, 1, 51), 1);
        assert_eq!(compute_drop_slot(&pinned, 1, 41), 0);
    }

    #[test]
    fn bilinear_scaler_handles_identity_downsample_and_guards() {
        let empty: [u8; 0] = [];
        assert!(super::scale_rgba_bilinear(&empty, 0, 0, 16, 16).is_empty());
        let two_by_two = [
            0, 0, 0, 255, 200, 0, 0, 255, //
            0, 200, 0, 255, 200, 200, 0, 255,
        ];
        assert_eq!(
            super::scale_rgba_bilinear(&two_by_two, 2, 2, 2, 2),
            two_by_two
        );
        let down = super::scale_rgba_bilinear(&two_by_two, 2, 2, 1, 1);
        assert_eq!(down, vec![100, 100, 0, 255]);
    }

    #[test]
    fn new_tab_insert_index_handles_end_after_active_and_pinned() {
        let flags = [true, true, false, false, false];
        assert_eq!(compute_insert_index(&flags, None), 5);
        assert_eq!(compute_insert_index(&flags, Some(2)), 3);
        assert_eq!(compute_insert_index(&flags, Some(4)), 5);
        assert_eq!(compute_insert_index(&flags, Some(0)), 2);
        assert_eq!(compute_insert_index(&flags, Some(1)), 2);
        assert_eq!(compute_insert_index(&[], None), 0);
        assert_eq!(compute_insert_index(&[], Some(0)), 0);
    }
}

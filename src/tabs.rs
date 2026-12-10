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
const BLANK_TITLE: &str = "Новая вкладка";

pub struct Tab {
    pub browser: Browser,
    pub title: String,
    pub favicon_url: Option<String>,
    pub favicon: Option<Image>,
}

/// Request for the next tab this window creates.
pub struct Pending {
    pub url: String,
    pub background: bool,
    /// The settings page (D046) becomes this tab.
    pub settings: bool,
}

thread_local! {
    /// The window holding the settings tab, while there is one.
    static SETTINGS_WINDOW: std::cell::RefCell<Option<Nav>> = const { std::cell::RefCell::new(None) };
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
    let (first, pending) = {
        let mut state = nav.borrow_mut();
        let first = state.browser.is_none();
        state.tabs.push(Tab {
            browser: browser.clone(),
            title: String::new(),
            favicon_url: None,
            favicon: None,
        });
        let pending = if first {
            None
        } else {
            state.pending_tabs.pop_front()
        };
        (first, pending)
    };
    if first {
        return false;
    }
    let background = pending.as_ref().is_none_or(|p| p.background);
    if pending.as_ref().is_some_and(|p| p.settings) {
        // Privileges follow this browser's id (settings_page::api_allowed).
        crate::settings_page::opened(browser);
        SETTINGS_WINDOW.with_borrow_mut(|w| *w = Some(nav.clone()));
        if let Some(frame) = browser.main_frame() {
            frame.load_url(Some(&CefString::from(crate::settings_page::URL)));
        }
        smoke_event("settings_tab_opened");
    } else if let Some(url) = pending.map(|p| p.url).filter(|u| u != "about:blank")
        && let Some(frame) = browser.main_frame()
    {
        frame.load_url(Some(&CefString::from(url.as_str())));
    }
    smoke_event(&format!(
        "tab_created; background={background}; count={}",
        nav.borrow().tabs.len()
    ));
    rebuild(nav);
    if !background {
        // OnAfterCreated runs inside Chrome's tab insertion: focusing the
        // tab now would re-enter the TabStripModel. Activate afterwards.
        let mut task = TabAction::new(nav.clone(), 7, browser.identifier());
        post_task(ThreadId::UI, Some(&mut task));
    }
    true
}

/// Called in OnBeforeClose. Returns true while other tabs remain.
pub fn closed(nav: &Nav, browser: &Browser) -> bool {
    let next = {
        let mut state = nav.borrow_mut();
        let Some(index) = state.tabs.iter().position(|t| same(&t.browser, browser)) else {
            return !state.tabs.is_empty();
        };
        state.tabs.remove(index);
        if state.tabs.is_empty() {
            return false;
        }
        let was_active = state.browser.as_ref().is_some_and(|b| same(b, browser));
        // Chrome's neighbour: the tab that took this place, else the last.
        was_active.then(|| state.tabs[index.min(state.tabs.len() - 1)].browser.clone())
    };
    smoke_event(&format!("tab_closed; count={}", nav.borrow().tabs.len()));
    match next {
        Some(next) => activate(nav, &next),
        None => rebuild(nav),
    }
    true
}

/// Makes `browser` the visible tab and points the toolbar at it.
pub fn activate(nav: &Nav, browser: &Browser) {
    {
        let mut state = nav.borrow_mut();
        state.browser = Some(browser.clone());
        state.tab_reveal = true;
    }
    // OnSetFocus selects the host's tab in Chrome's TabStripModel.
    if let Some(host) = browser.host() {
        host.set_focus(1);
    }
    crate::show_active_tab(nav);
    rebuild(nav);
    let blank = browser
        .main_frame()
        .map(|f| CefString::from(&f.url()).to_string())
        .is_none_or(|u| u.is_empty() || u == "about:blank");
    if blank {
        let field = nav.borrow().address.clone();
        if let Some(field) = field {
            field.request_focus();
        }
    }
    smoke_event(&format!("tab_activated; id={}", browser.identifier()));
}

pub fn set_title(nav: &Nav, browser: &Browser, title: &str) {
    let changed = {
        let mut state = nav.borrow_mut();
        match state.tabs.iter_mut().find(|t| same(&t.browser, browser)) {
            Some(tab) if tab.title != title => {
                tab.title = title.to_owned();
                true
            }
            _ => false,
        }
    };
    if changed {
        rebuild(nav);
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
                    .find(|t| t.browser.identifier() == self.tab_id)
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
        let Some(tab) = state.tabs.iter_mut().find(|t| same(&t.browser, browser)) else {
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

/// Opens `url` in a new tab of this window. False when the window has no
/// tabs (settings, popups); the caller then keeps its previous behaviour.
pub fn open(nav: &Nav, url: &str, background: bool) -> bool {
    request(
        nav,
        Pending {
            url: url.to_owned(),
            background,
            settings: false,
        },
    )
}

/// Opens the settings page as a foreground tab. The caller holds
/// settings_page::begin_open; it is released here on false.
pub fn open_settings(nav: &Nav) -> bool {
    let opened = request(
        nav,
        Pending {
            url: "about:blank".to_owned(),
            background: false,
            settings: true,
        },
    );
    if !opened {
        crate::settings_page::open_failed();
    }
    opened
}

/// Brings an open settings tab to the front (its window, then the tab).
pub fn activate_settings() -> bool {
    let (Some(nav), Some(browser)) = (
        SETTINGS_WINDOW.with_borrow(Clone::clone),
        crate::settings_page::browser(),
    ) else {
        return false;
    };
    let strip = nav.borrow().tab_strip.clone();
    if let Some(window) = strip.and_then(|p| View::from(&p).window()) {
        if window.is_minimized() != 0 {
            window.restore();
        }
        window.activate();
    }
    activate(&nav, &browser);
    true
}

pub fn settings_closed() {
    crate::settings_page::closed();
    SETTINGS_WINDOW.with_borrow_mut(|w| *w = None);
    smoke_event("settings_tab_closed");
}

/// Shows an engine page (downloads) as a tab: this window's existing one,
/// else a new foreground tab. False when the window has no tabs.
pub fn show_page(nav: &Nav, url: &str) -> bool {
    if !nav.borrow().tabs_enabled {
        return false;
    }
    let tabs: Vec<Browser> = nav
        .borrow()
        .tabs
        .iter()
        .map(|t| t.browser.clone())
        .collect();
    let existing = tabs.into_iter().find(|b| {
        b.main_frame()
            .is_some_and(|f| CefString::from(&f.url()).to_string().starts_with(url))
    });
    match existing {
        Some(tab) => {
            activate(nav, &tab);
            true
        }
        None => open(nav, url, false),
    }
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
    nav.borrow_mut().pending_tabs.push_back(pending);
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

pub enum Select {
    Next,
    Previous,
    Index(usize),
    Last,
}

pub fn select(nav: &Nav, which: Select) {
    let target = {
        let state = nav.borrow();
        let count = state.tabs.len();
        if count < 2 {
            return;
        }
        let current = state
            .browser
            .as_ref()
            .and_then(|b| state.tabs.iter().position(|t| same(&t.browser, b)))
            .unwrap_or(0);
        let index = match which {
            Select::Next => (current + 1) % count,
            Select::Previous => (current + count - 1) % count,
            Select::Index(i) if i < count => i,
            Select::Index(_) => return,
            Select::Last => count - 1,
        };
        state.tabs[index].browser.clone()
    };
    activate(nav, &target);
}

fn command(name: &std::ffi::CStr) -> i32 {
    // Static NUL-terminated names; CEF resolves version-specific IDs.
    unsafe { sys::cef_id_for_command_id_name(name.as_ptr()) }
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
                    let active = self.nav.borrow().browser.clone();
                    if let Some(active) = active { close(&active); }
                }
                3 => select(&self.nav, Select::Next),
                4 => select(&self.nav, Select::Previous),
                5 => select(&self.nav, Select::Last),
                9 => rebuild(&self.nav),
                10 => {
                    let count = self.nav.borrow().tabs.len();
                    {
                        let mut state = self.nav.borrow_mut();
                        let next = state.tab_scroll as i32 + self.index;
                        state.tab_scroll = next.clamp(0, count.saturating_sub(1) as i32) as usize;
                    }
                    rebuild(&self.nav);
                }
                7 | 8 => {
                    let tab = self.nav.borrow().tabs.iter()
                        .find(|t| t.browser.identifier() == self.index).map(|t| t.browser.clone());
                    match (tab, self.action) {
                        (Some(tab), 7) => activate(&self.nav, &tab),
                        (Some(tab), _) => close(&tab),
                        _ => {}
                    }
                }
                _ => select(&self.nav, Select::Index(self.index as usize)),
            }
        }
    }
}

wrap_panel_delegate! {
    struct StripPanel { nav: Nav, root: bool }
    impl ViewDelegate {
        fn on_layout_changed(&self, _view: Option<&mut View>, new_bounds: Option<&Rect>) {
            if !self.root { return; }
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
const MIN_LABEL: i32 = 56;
const MAX_LABEL: i32 = 220;
const ARROW_W: i32 = 24;
const NEW_TAB_W: i32 = 36;
const DRAG_FREE: i32 = 64;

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
    if count as i32 * unit <= available {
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
const CAPTION_SIZE: Size = Size {
    width: theme::CAPTION_WIDTH,
    height: theme::STRIP_HEIGHT,
};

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
            left: 8,
            bottom: 0,
            right: 8,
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
        (MINIMIZE_ID, "Свернуть"),
        (MAXIMIZE_ID, "Развернуть"),
        (CLOSE_ID, "Закрыть"),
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
    let rect = |v: &View, draggable| {
        let mut p = Point { x: 0, y: 0 };
        v.convert_point_to_window(Some(&mut p));
        let b = v.bounds();
        DraggableRegion {
            bounds: Rect {
                x: p.x,
                y: p.y,
                width: b.width,
                height: b.height,
            },
            draggable,
        }
    };
    let mut regions = vec![rect(&outer, 1)];
    if let Some(panel) = tabs.as_panel() {
        for i in 0..panel.child_view_count() {
            if let Some(child) = panel.child_view_at(i as i32) {
                regions.push(rect(&child, 0));
            }
        }
    }
    for id in [MINIMIZE_ID, MAXIMIZE_ID, CLOSE_ID] {
        if let Some(button) = window.view_for_id(id) {
            regions.push(rect(&button, 0));
        }
    }
    window.set_draggable_regions(Some(&regions));
}

fn label(title: &str) -> String {
    let title = if title.is_empty() { BLANK_TITLE } else { title };
    let mut text: String = title.chars().take(24).collect();
    if title.chars().count() > 24 {
        text.push('…');
    }
    text
}

/// Redraws the strip from the tab list. A handful of buttons; only on tab
/// changes and title changes, never on a timer.
pub fn rebuild(nav: &Nav) {
    let (panel, tabs, active, fullscreen, scroll, reveal) = {
        let mut state = nav.borrow_mut();
        let reveal = std::mem::take(&mut state.tab_reveal);
        let tabs: Vec<(i32, String, Option<Image>)> = state
            .tabs
            .iter()
            .map(|t| (t.browser.identifier(), t.title.clone(), t.favicon.clone()))
            .collect();
        (
            state.tab_strip.clone(),
            tabs,
            state.browser.as_ref().map(|b| b.identifier()),
            state.fullscreen,
            state.tab_scroll,
            reveal,
        )
    };
    let Some(panel) = panel else { return };
    let strip = View::from(&panel);
    let window = strip.window();
    let toolbar = window
        .as_ref()
        .and_then(|w| w.view_for_id(crate::NAVIGATION_TOOLBAR_ID));
    // The toolbar view itself may be unpainted (its panels are); then the
    // window's background shows behind it.
    let base = [
        toolbar.map(|t| t.background_color()),
        window.as_ref().map(|w| View::from(w).background_color()),
    ]
    .into_iter()
    .flatten()
    .find(|c| c >> 24 == 0xff)
    .unwrap_or(0xff20_2124);
    let pal = theme::palette(base);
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
    let active_index = tabs.iter().position(|(id, _, _)| Some(*id) == active);
    let (first, shown, label_width, arrows) =
        fit(tabs.len(), available, scroll, active_index, reveal);
    nav.borrow_mut().tab_scroll = first;
    let arrow = |icon: Icon, delta: i32, enabled: bool| {
        let mut delegate = ScrollButton::new(nav.clone(), delta);
        if let Some(button) = label_button_create(Some(&mut delegate), Some(&CefString::from(""))) {
            let name = CefString::from(if delta < 0 {
                "Прокрутить вкладки влево"
            } else {
                "Прокрутить вкладки вправо"
            });
            button.set_tooltip_text(Some(&name));
            button.set_accessible_name(Some(&name));
            let size = Size {
                width: ARROW_W,
                height: TAB_HEIGHT,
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
        }
    };
    if arrows {
        arrow(Icon::ScrollLeft, -1, first > 0);
    }
    let row_height = TAB_HEIGHT - 2;
    for (id, title, favicon) in &tabs[first..first + shown] {
        let is_active = Some(*id) == active;
        let background = if is_active {
            pal.bg_toolbar
        } else {
            pal.bg_strip
        };
        let Some(tab_panel) = panel_create(Some(&mut StripPanel::new(nav.clone(), false))) else {
            continue;
        };
        tab_panel.set_to_box_layout(Some(&BoxLayoutSettings {
            horizontal: 0,
            between_child_spacing: 0,
            cross_axis_alignment: AxisAlignment::STRETCH,
            ..Default::default()
        }));
        if let Some(bar) = panel_create(Some(&mut StripPanel::new(nav.clone(), false))) {
            let mut bar_view = View::from(&bar);
            bar_view.set_size(Some(&Size {
                width: label_width + CLOSE_W,
                height: 2,
            }));
            tab_panel.add_child_view(Some(&mut bar_view));
            bar_view.set_background_color(if is_active { pal.accent } else { pal.bg_strip });
        }
        let Some(row) = panel_create(Some(&mut StripPanel::new(nav.clone(), false))) else {
            continue;
        };
        row.set_to_box_layout(Some(&BoxLayoutSettings {
            horizontal: 1,
            between_child_spacing: 0,
            cross_axis_alignment: AxisAlignment::CENTER,
            ..Default::default()
        }));

        let mut delegate = TabButton::new(nav.clone(), *id, false);
        let Some(button) = label_button_create(
            Some(&mut delegate),
            Some(&CefString::from(label(title).as_str())),
        ) else {
            continue;
        };
        let full = CefString::from(if title.is_empty() {
            BLANK_TITLE
        } else {
            title.as_str()
        });
        button.set_tooltip_text(Some(&full));
        button.set_accessible_name(Some(&full));
        button.set_font_list(Some(&CefString::from("Segoe UI, 12px")));
        button.set_horizontal_alignment(HorizontalAlignment::LEFT);
        button.set_insets(Some(&Insets {
            top: 0,
            left: 8,
            bottom: 0,
            right: 4,
        }));
        button.set_focusable(0);
        button.set_ink_drop_enabled(0);
        let size = Size {
            width: label_width,
            height: row_height,
        };
        button.set_minimum_size(Some(&size));
        button.set_maximum_size(Some(&size));
        let mut view = View::from(&button);
        // Adding applies the theme, which resets the background: set it after.
        row.add_child_view(Some(&mut view));
        view.set_background_color(background);
        button.set_text_color(
            ButtonState::NORMAL,
            if is_active {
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
        let mut close_delegate = TabButton::new(nav.clone(), *id, true);
        if let Some(close) =
            label_button_create(Some(&mut close_delegate), Some(&CefString::from("")))
        {
            let name = CefString::from("Закрыть вкладку");
            close.set_tooltip_text(Some(&name));
            close.set_accessible_name(Some(&name));
            let size = Size {
                width: CLOSE_W,
                height: row_height,
            };
            close.set_minimum_size(Some(&size));
            close.set_maximum_size(Some(&size));
            close.set_focusable(0);
            close.set_ink_drop_enabled(0);
            let mut view = View::from(&close);
            row.add_child_view(Some(&mut view));
            view.set_background_color(background);
            toolbar_style::apply_with_palette(&close, Icon::CloseTab, false, &pal);
        }
        let mut row_view = View::from(&row);
        tab_panel.add_child_view(Some(&mut row_view));
        row_view.set_background_color(background);
        let mut tab_view = View::from(&tab_panel);
        panel.add_child_view(Some(&mut tab_view));
        tab_view.set_background_color(background);

        // A gap between tabs shows the darker strip.
        if let Some(gap) = panel_create(Some(&mut StripPanel::new(nav.clone(), false))) {
            let mut gap = View::from(&gap);
            gap.set_size(Some(&Size {
                width: GAP_W,
                height: TAB_HEIGHT,
            }));
            panel.add_child_view(Some(&mut gap));
            gap.set_background_color(pal.bg_strip);
        }
    }
    if arrows {
        arrow(Icon::ScrollRight, 1, first + shown < tabs.len());
    }
    let mut new_tab_delegate = NewTabButton::new(nav.clone());
    if let Some(new_tab) =
        label_button_create(Some(&mut new_tab_delegate), Some(&CefString::from("")))
    {
        let name = CefString::from("Новая вкладка (Ctrl+T)");
        new_tab.set_tooltip_text(Some(&name));
        new_tab.set_accessible_name(Some(&name));
        let size = Size {
            width: NEW_TAB_W,
            height: TAB_HEIGHT,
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
    if let Some(window) = window {
        window.layout();
    }
    update_drag(nav);
}

/// Smoke-only: presses a strip button through its delegate, as a click does.
/// `activate:N` / `close:N` address the N-th tab; `list` reports the strip.
pub fn probe(nav: &Nav, command: &str) {
    let (action, index) = command.split_once(':').unwrap_or((command, "0"));
    let index: usize = index.parse().unwrap_or(0);
    let (id, strip) = {
        let state = nav.borrow();
        let active = state
            .browser
            .as_ref()
            .and_then(|b| state.tabs.iter().position(|t| same(&t.browser, b)));
        (
            state.tabs.get(index).map(|t| t.browser.identifier()),
            format!(
                "count={}; active={active:?}; strip_visible={}",
                state.tabs.len(),
                state
                    .tab_strip
                    .as_ref()
                    .and_then(|p| View::from(p).parent_view())
                    .is_some_and(|v| v.is_visible() != 0)
            ),
        )
    };
    match (action, id) {
        ("activate", Some(id)) => TabButton::new(nav.clone(), id, false).on_button_pressed(None),
        ("close", Some(id)) => TabButton::new(nav.clone(), id, true).on_button_pressed(None),
        _ => {}
    }
    smoke_event(&format!("tabs_probe; {command}; {strip}"));
}

#[cfg(test)]
mod fit_tests {
    use super::fit;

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
}

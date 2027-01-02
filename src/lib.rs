//! Native browser prototype. CEF lifecycle adapted from the MIT/Apache-2.0
//! cef-rs cefsimple example, pinned in Cargo.toml; see THIRD_PARTY.md.

#[cfg(target_os = "macos")]
mod mac;

#[cfg(all(target_os = "windows", feature = "display-lab"))]
mod display_probe;

mod address_input;
mod browser_features;
mod connection_security;
mod default_browser;
#[cfg(target_os = "windows")]
mod dll_warmup;
mod external_protocol;
mod i18n;
#[cfg(any(windows, test))]
mod installation;
mod local_protection;
mod nav_history;
mod page_indicators;
mod protection_privacy;
mod release_check;
mod search;
mod security_panel;
mod settings_page;
mod startup;
mod tabs;
mod tabs_prototype;
mod theme;
mod toolbar_style;
mod ubo_toolbar;
mod window_hook;
mod window_state;

#[cfg(target_os = "windows")]
mod core_updates;

#[cfg(target_os = "windows")]
mod component_ready;

#[cfg(target_os = "windows")]
mod login_prewarm;

#[cfg(target_os = "windows")]
mod network_sandbox;

#[cfg(all(target_os = "windows", feature = "windows-platform-codecs"))]
mod platform_codecs;

use cef::*;
use std::rc::Rc as UiRef;
use std::{
    cell::{Cell, RefCell},
    io::Write,
    path::PathBuf,
    sync::{
        Mutex, OnceLock,
        atomic::{AtomicUsize, Ordering},
    },
    time::{SystemTime, UNIX_EPOCH},
};

static SMOKE_LOG: OnceLock<PathBuf> = OnceLock::new();
static WINDOW_SIZE_PATH: OnceLock<PathBuf> = OnceLock::new();
static WINDOW_SIZE_RESET: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static RUNTIME_CEF_VERSION: OnceLock<String> = OnceLock::new();
static BROWSER_COUNT: AtomicUsize = AtomicUsize::new(0);
static EXTERNAL_ADDRESS_PROBED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);
pub(crate) const NAVIGATION_TOOLBAR_ID: i32 = 2001;
pub(crate) const TOOLBAR_DIVIDER_ID: i32 = 2006;
// Shared with the optional 0005 CEF patch. Stock CEF ignores this view ID.
const DOWNLOAD_ANCHOR_VIEW_ID: i32 = 0x434d4401;

fn cef_version() -> &'static str {
    RUNTIME_CEF_VERSION.get_or_init(|| {
        unsafe extern "C" {
            fn cef_version_full() -> *const std::ffi::c_char;
        }
        let raw = unsafe { cef_version_full() };
        if raw.is_null() {
            return "unknown".to_owned();
        }
        let full = unsafe { std::ffi::CStr::from_ptr(raw) }.to_string_lossy();
        full.split('+').next().unwrap_or("unknown").to_owned()
    })
}

fn application_title(page_title: Option<&str>) -> String {
    let suffix = format!(
        "ChroMinimum v.{} | CEF v.{}",
        env!("CARGO_PKG_VERSION"),
        cef_version()
    );
    match page_title.filter(|title| !title.is_empty()) {
        Some(title) => format!("{title} — {suffix}"),
        None => suffix,
    }
}

thread_local! {
    static ABOUT_WINDOW: RefCell<Option<Window>> = const { RefCell::new(None) };
}

fn close_about_window() {
    let existing = ABOUT_WINDOW.with_borrow(|slot| slot.clone());
    if let Some(window) = existing
        && window.is_closed() == 0
    {
        window.close();
    }
}

fn show_about_window(nav: Nav) {
    let existing = ABOUT_WINDOW.with_borrow(|slot| slot.clone());
    if let Some(window) = existing
        && window.is_closed() == 0
    {
        window.activate();
        return;
    }
    let mut delegate = AboutWindow::new(
        nav,
        UiRef::new(RefCell::new(None)),
        UiRef::new(std::cell::Cell::new(true)),
    );
    if let Some(window) = window_create_top_level(Some(&mut delegate)) {
        ABOUT_WINDOW.with_borrow_mut(|slot| *slot = Some(window));
    }
}

fn saved_window_state() -> (i32, i32, bool) {
    WINDOW_SIZE_PATH
        .get()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|s| window_state::parse(&s))
        .unwrap_or((1100, 760, false))
}

fn saved_window_maximized() -> bool {
    saved_window_state().2
}

fn saved_window_size() -> Size {
    let (width, height, _) = saved_window_state();
    Size { width, height }
}

fn save_window_size(width: i32, height: i32, maximized: bool) {
    if WINDOW_SIZE_RESET.load(Ordering::Relaxed)
        || !(640..=10_000).contains(&width)
        || !(360..=10_000).contains(&height)
    {
        return;
    }
    let Some(path) = WINDOW_SIZE_PATH.get() else {
        return;
    };
    let temporary = path.with_extension("tmp");
    if std::fs::write(
        &temporary,
        format!(
            "{width} {height} {}\n",
            if maximized { "maximized" } else { "normal" }
        ),
    )
    .is_ok()
    {
        let _ = std::fs::rename(temporary, path);
    }
}

pub(crate) fn reset_window_size() -> bool {
    WINDOW_SIZE_RESET.store(true, Ordering::Relaxed);
    let path = WINDOW_SIZE_PATH
        .get()
        .cloned()
        .or_else(|| crate::startup::data_dir().map(|dir| dir.join("window-size")));
    let Some(path) = path else {
        return true;
    };
    let mut ok = true;
    for target in [path.as_path(), path.with_extension("tmp").as_path()] {
        match std::fs::remove_file(target) {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => ok = false,
        }
    }
    ok
}

#[derive(Default)]
struct Navigation {
    downloads: Option<LabelButton>,
    /// In-progress downloads: id -> (received, total bytes; total <= 0 if unknown).
    active_downloads: std::collections::BTreeMap<u32, (i64, i64)>,
    browser: Option<Browser>,
    address: Option<Textfield>,
    address_frame: Option<Panel>,
    address_top: Option<View>,
    address_bottom: Option<View>,
    address_left_cap: Option<LabelButton>,
    address_right_cap: Option<LabelButton>,
    address_slot_sep: Option<View>,
    search_switcher: Option<MenuButton>,
    search_override_id: Option<String>,
    security_indicator: Option<LabelButton>,
    security: connection_security::State,
    security_failed: bool,
    security_pending: bool,
    back: Option<LabelButton>,
    forward: Option<LabelButton>,
    reload: Option<LabelButton>,
    menu: Option<MenuButton>,
    pending_history_steps: Option<(i32, i32)>,
    suppress_nav_click: Option<nav_history::Direction>,
    loading: bool,
    title: String,
    exercise_navigation: bool,
    navigation_probe_started: bool,
    /// Text last placed in the address field from the committed page URL.
    shown_address: String,
    /// Query waiting for an inline default search engine choice.
    pending_search_query: Option<String>,
    /// The window opened on an empty page; start typing in the address field.
    start_blank: bool,
    // Created hidden for chrome.windows.create. Chromium owns presentation.
    extension_window: bool,
    // Only tabs with an outstanding HTTPS guess own a retry.
    http_fallback: std::collections::BTreeMap<i32, HttpFallback>,
    /// The settings window (D046): reduced toolbar, own size, no address field.
    settings: bool,
    /// Zoom and mute indicators beside the address field (D049).
    zoom_indicator: Option<LabelButton>,
    mute_indicator: Option<LabelButton>,
    /// Browser ids of the tabs the user muted.
    muted: Vec<i32>,
    /// Zoom percent the indicator shows; None while it is hidden.
    zoom_shown: Option<i32>,
    zoom_observer: Option<Registration>,
    /// Tabs of this window (D051); `browser` is the active one.
    tabs: Vec<tabs::Tab>,
    tab_strip: Option<Panel>,
    /// Screen hit-test views and arrows from the latest `tabs::rebuild`.
    tab_slots: Vec<tabs::TabSlot>,
    tab_strip_arrows: (Option<View>, Option<View>),
    dragging_tab_id: Option<i32>,
    drag_overlay: Option<OverlayController>,
    drag_overlay_size: (i32, i32),
    /// First tab shown when the strip scrolls, the strip width the tabs
    /// were fitted to, and whether the next rebuild scrolls to the active tab.
    tab_scroll: usize,
    tab_strip_width: i32,
    tab_reveal: bool,
    pending_tabs: std::collections::VecDeque<tabs::Pending>,
    /// Only normal browser windows have tabs (not settings or popups).
    tabs_enabled: bool,
    /// Set while the downloads button runs Chrome's command: with an empty
    /// history patch 0015 loads the list in the active tab, which is then
    /// moved to a tab of its own (D051).
    downloads_as_tab: bool,
    fullscreen: bool,
    /// Tracks whether this window participates in startup session saving.
    tracks_session: bool,
    /// Deferred tabs from startup plan placed before/after the active tab.
    pending_session_before: Vec<startup::SavedTab>,
    pending_session_after: Vec<startup::SavedTab>,
    pending_session_active_pinned: bool,
    /// Snapshot taken when window closing starts before tabs are torn down.
    closing_session: Option<startup::Session>,
    session_saved: bool,
}
type Nav = UiRef<RefCell<Navigation>>;

fn registered_external_scheme(scheme: &str) -> bool {
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::{Foundation::ERROR_SUCCESS, System::Registry::*};
        // Classification only, never permission to launch. Chrome rechecks
        // the association and applies its own consent/sandbox policy later.
        if scheme.len() > 255 {
            return false;
        }
        let key_name: Vec<u16> = scheme.encode_utf16().chain(Some(0)).collect();
        let value_name: Vec<u16> = "URL Protocol".encode_utf16().chain(Some(0)).collect();
        let mut key = std::ptr::null_mut();
        if unsafe {
            RegOpenKeyExW(
                HKEY_CLASSES_ROOT,
                key_name.as_ptr(),
                0,
                KEY_QUERY_VALUE,
                &mut key,
            )
        } != ERROR_SUCCESS
        {
            return false;
        }
        let mut size = 0;
        let found = unsafe {
            RegQueryValueExW(
                key,
                value_name.as_ptr(),
                std::ptr::null(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut size,
            )
        } == ERROR_SUCCESS;
        unsafe {
            RegCloseKey(key);
        }
        found
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = scheme;
        false
    }
}

/// HTTPS guess for an address typed without a scheme: armed by navigate(),
/// started by that navigation's OnBeforeBrowse, due after a connection-level
/// failure and loaded once loading stops. Any redirect, other navigation or
/// HTTP response clears it; there is only one retry.
enum HttpFallback {
    Armed(String),
    Started { https: String, retry: String },
    Due(String),
    Queued(String),
}

fn begin_guess(retry: String, target: &str) -> Option<HttpFallback> {
    let guess = format!("https://{}", retry.strip_prefix("http://")?);
    let https = url::Url::parse(&guess).ok()?;
    (https.as_str() == target).then(|| HttpFallback::Started {
        https: https.into(),
        retry,
    })
}

fn js_string_literal(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\u{2028}' => out.push_str("\\u2028"),
            '\u{2029}' => out.push_str("\\u2029"),
            _ => out.push(ch),
        }
    }
    out.push('"');
    out
}

fn load_typed_url(nav: &Nav, typed: address_input::Typed) {
    nav.borrow_mut().pending_search_query = None;
    clear_active_tab_draft(nav);
    clear_active_search_override(nav);
    refresh_search_switcher(nav);
    let url = typed.url;
    let browser = {
        let mut state = nav.borrow_mut();
        if let Some(id) = state.browser.as_ref().map(|b| b.identifier()) {
            state.http_fallback.remove(&id);
            if let Some(retry) = typed.http_fallback {
                state.http_fallback.insert(id, HttpFallback::Armed(retry));
            }
        }
        state.browser.clone()
    };
    if let Some(browser) = browser {
        if let Some(frame) = browser.main_frame() {
            let current = CefString::from(&frame.url()).to_string();
            if current == "about:blank"
                && (url.starts_with("http://") || url.starts_with("https://"))
            {
                let script = format!("window.location.replace({});", js_string_literal(&url));
                frame.execute_java_script(
                    Some(&CefString::from(script.as_str())),
                    Some(&CefString::from("")),
                    0,
                );
            } else {
                frame.load_url(Some(&CefString::from(url.as_str())));
            }
        }
        if let Some(host) = browser.host() {
            host.set_focus(1);
        }
    }
}

fn navigate(nav: &Nav, text: &str) {
    nav_history::clear_pending_steps(nav);
    if settings_page::is_settings_address(text) {
        save_active_tab_draft(nav);
        nav.borrow_mut().pending_search_query = None;
        show_settings_window(Some(nav));
        return;
    }
    let mut search = startup::load_settings().search;
    if let Some(oid) = active_search_override(nav)
        && search.has_engine(&oid)
    {
        search.default_id = Some(oid);
    }
    let Some(resolution) = address_input::resolve(
        text,
        |text| external_protocol::address_is_external(text, registered_external_scheme),
        &search,
    ) else {
        return;
    };
    let typed = match resolution {
        address_input::Resolution::Navigate(typed) => typed,
        address_input::Resolution::SelectSearchEngine(query) => {
            show_search_engine_picker(nav, query);
            return;
        }
    };
    load_typed_url(nav, typed);
}

wrap_button_delegate! {
    struct NavigationButton { nav: Nav, action: i32 }
    impl ViewDelegate {
        fn on_theme_changed(&self, view: Option<&mut View>) {
            let focused = view.as_ref().is_some_and(|v| v.has_focus() != 0);
            toolbar_style::apply_view(view, self.icon(), focused);
        }
        fn on_focus(&self, view: Option<&mut View>) { toolbar_style::apply_view(view, self.icon(), true); }
        fn on_blur(&self, view: Option<&mut View>) { toolbar_style::apply_view(view, self.icon(), false); }
    }
    impl ButtonDelegate {
        fn on_button_pressed(&self, _button: Option<&mut Button>) {
            let expected = match self.action {
                1 => Some(nav_history::Direction::Back),
                2 => Some(nav_history::Direction::Forward),
                _ => None,
            };
            if let Some(dir) = expected
                && self.nav.borrow_mut().suppress_nav_click.take() == Some(dir)
            {
                return;
            }
            let (browser, loading) = {
                let mut nav = self.nav.borrow_mut();
                nav.pending_history_steps = None;
                (nav.browser.clone(), nav.loading)
            };
            if let Some(browser) = browser {
                // Clear mouse-click focus before opening any download bubble,
                // so its focus is not stolen after it has been displayed.
                if let Some(host) = browser.host() { host.set_focus(1); }
                match self.action {
                    1 => nav_history::go_nearest(&self.nav, nav_history::Direction::Back),
                    2 => nav_history::go_nearest(&self.nav, nav_history::Direction::Forward),
                    4 => {
                        if let Some(host) = browser.host() {
                            let id = unsafe { sys::cef_id_for_command_id_name(c"IDC_SHOW_DOWNLOADS".as_ptr()) };
                            if id >= 0 && host.can_execute_chrome_command(id) != 0 {
                                let as_tab = self.nav.borrow().tabs_enabled;
                                self.nav.borrow_mut().downloads_as_tab = as_tab;
                                host.execute_chrome_command(id, WindowOpenDisposition::CURRENT_TAB);
                            } else { show_downloads(&self.nav); }
                        }
                    },
                    _ if loading => browser.stop_load(),
                    _ => browser.reload(),
                }
            }
        }
    }
}

impl NavigationButton {
    fn icon(&self) -> toolbar_style::Icon {
        use toolbar_style::Icon;
        match self.action {
            1 => Icon::Back,
            2 => Icon::Forward,
            4 if !self.nav.borrow().active_downloads.is_empty() => Icon::DownloadHidden,
            4 => Icon::Download,
            _ if self.nav.borrow().loading => Icon::Stop,
            _ => Icon::Reload,
        }
    }
}

wrap_textfield_delegate! {
    struct AddressInput { nav: Nav }
    impl ViewDelegate {
        fn on_focus(&self, _view: Option<&mut View>) {
            recolor_address_frame(&self.nav, true);
            // A focusing mouse press places the caret after OnFocus; select
            // once that event has been handled, as Chrome's omnibox does.
            let mut task = SelectAddress::new(self.nav.clone());
            post_task(ThreadId::UI, Some(&mut task));
        }
        fn on_blur(&self, _view: Option<&mut View>) {
            recolor_address_frame(&self.nav, false);
            // A kept selection would turn the next focusing click into a
            // text drag, which moves the caret on release; scroll to 0 so
            // the start of a long address stays visible when unfocused.
            let field = self.nav.borrow().address.clone();
            if let Some(field) = field {
                field.select_range(Some(&Range { from: 0, to: 0 }));
            }
        }
        fn preferred_size(&self, _view: Option<&mut View>) -> Size {
            Size {
                width: 400,
                height: theme::FIELD_HEIGHT,
            }
        }
        fn on_theme_changed(&self, view: Option<&mut View>) {
            // The theme restores the field's own border; the frame around
            // [lock][field][indicators] (AddressFrame) replaces it.
            if let Some(view) = view {
                view.set_insets(Some(&ADDRESS_INSETS));
                view.set_background_color(theme::palette_for_view(view).bg_field);
            }
        }
    }
    impl TextfieldDelegate {
        fn on_after_user_action(&self, _textfield: Option<&mut Textfield>) {
            update_search_switcher_visibility(&self.nav);
        }
        fn on_key_event(&self, field: Option<&mut Textfield>, event: Option<&KeyEvent>) -> i32 {
            let (Some(field), Some(event)) = (field, event) else { return 0 };
            if event.type_ != KeyEventType::RAWKEYDOWN { return 0; }
            match event.windows_key_code {
                13 => {
                    navigate(&self.nav, &CefString::from(&field.text()).to_string());
                    1
                }
                27 => {
                    if window_hook::cancel_active_drag(&self.nav) {
                        return 1;
                    }
                    // Esc steps back once: if a one-time search override is active
                    // alongside a typed query, clear only the override and keep the text.
                    let shown = self.nav.borrow().shown_address.clone();
                    let current = CefString::from(&field.text()).to_string();
                    let had_override = active_search_override(&self.nav).is_some();
                    if current == shown && !had_override {
                        return 0;
                    }
                    if had_override && !current.is_empty() && current != shown {
                        clear_active_search_override(&self.nav);
                        refresh_search_switcher(&self.nav);
                        return 1;
                    }
                    self.nav.borrow_mut().pending_search_query = None;
                    clear_active_tab_draft(&self.nav);
                    clear_active_search_override(&self.nav);
                    field.set_text(Some(&CefString::from(shown.as_str())));
                    if !shown.is_empty() {
                        field.select_all(0);
                    }
                    if had_override {
                        refresh_search_switcher(&self.nav);
                    } else {
                        update_search_switcher_visibility(&self.nav);
                    }
                    1
                }
                _ => 0,
            }
        }
    }
}

wrap_task! {
    struct SelectAddress { nav: Nav }
    impl Task {
        fn execute(&self) {
            let (field, shown) = {
                let state = self.nav.borrow();
                (state.address.clone(), state.shown_address.clone())
            };
            // Keep the caret of a returning edit; select only the page address.
            if let Some(field) = field
                && field.has_focus() != 0
                && CefString::from(&field.text()).to_string() == shown {
                field.select_all(0);
            }
        }
    }
}

wrap_panel_delegate! {
    struct ToolbarPanel {}
    impl ViewDelegate {
        fn preferred_size(&self, _view: Option<&mut View>) -> Size {
            Size {
                width: 600,
                height: theme::TOOLBAR_HEIGHT,
            }
        }
        fn on_window_changed(&self, view: Option<&mut View>, added: i32) {
            if added != 0 {
                self.on_theme_changed(view);
            }
        }
        fn on_theme_changed(&self, view: Option<&mut View>) {
            let Some(view) = view else { return };
            view.set_background_color(theme::palette_for_view(view).bg_toolbar);
        }
    }
    impl PanelDelegate {}
}

wrap_panel_delegate! {
    struct ToolbarDivider {}
    impl ViewDelegate {
        fn preferred_size(&self, _view: Option<&mut View>) -> Size { Size { width: 1, height: 1 } }
        fn minimum_size(&self, _view: Option<&mut View>) -> Size { Size { width: 1, height: 1 } }
        fn on_window_changed(&self, view: Option<&mut View>, added: i32) {
            if added != 0 { self.on_theme_changed(view); }
        }
        fn on_theme_changed(&self, view: Option<&mut View>) {
            if let Some(view) = view {
                view.set_background_color(theme::palette_for_view(view).border_subtle);
            }
        }
    }
    impl PanelDelegate {}
}
const ADDRESS_INSETS: Insets = Insets {
    top: theme::SPACE_02,
    left: theme::SPACE_03,
    bottom: theme::SPACE_02,
    right: theme::SPACE_03,
};

type AddressCapKey = (bool, bool, theme::Palette);
thread_local! {
    static ADDRESS_CAP_IMAGES: RefCell<Vec<(AddressCapKey, Image)>> = const { RefCell::new(Vec::new()) };
}

pub(crate) fn clear_address_cap_images() {
    ADDRESS_CAP_IMAGES.with_borrow_mut(Vec::clear);
}

fn apply_address_cap(button: &LabelButton, pal: &theme::Palette, focused: bool, right_side: bool) {
    let key = (focused, right_side, *pal);
    let image = ADDRESS_CAP_IMAGES.with_borrow(|cache| {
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
            let border = if focused {
                pal.accent
            } else {
                pal.border_field
            };
            for (scale_f, factor) in [(1.0f32, 1usize), (2.0, 2)] {
                let w = theme::ADDRESS_CAP_WIDTH * factor;
                let h = theme::ADDRESS_HEIGHT as usize * factor;
                let bitmap = theme::compose_address_cap_bitmap(
                    w,
                    h,
                    theme::RADIUS_SURFACE * factor as f32,
                    right_side,
                    pal.bg_toolbar,
                    border,
                    pal.bevel_inset,
                    pal.bg_field,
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
            ADDRESS_CAP_IMAGES.with_borrow_mut(|cache| {
                if cache.len() >= 16 {
                    cache.clear();
                }
                cache.push((key, img.clone()));
            });
            img
        }
    };
    let size = Size {
        width: theme::ADDRESS_CAP_WIDTH as i32,
        height: theme::ADDRESS_HEIGHT,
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
    View::from(button).set_background_color(pal.bg_toolbar);
}

wrap_button_delegate! {
    struct AddressCap { nav: Nav }
    impl ViewDelegate {}
    impl ButtonDelegate {
        fn on_button_pressed(&self, _button: Option<&mut Button>) {
            let field = self.nav.borrow().address.clone();
            if let Some(field) = field {
                field.request_focus();
            }
        }
    }
}

fn recolor_address_frame(nav: &Nav, focused: bool) {
    let (frame, top, bottom, left_cap, right_cap, slot_sep) = {
        let state = nav.borrow();
        (
            state.address_frame.clone(),
            state.address_top.clone(),
            state.address_bottom.clone(),
            state.address_left_cap.clone(),
            state.address_right_cap.clone(),
            state.address_slot_sep.clone(),
        )
    };
    let Some(frame) = frame else {
        return;
    };
    let view = View::from(&frame);
    let pal = theme::palette_for_view(&view);
    let border = if focused {
        pal.accent
    } else {
        pal.border_field
    };
    view.set_background_color(pal.bg_toolbar);
    if let Some(top) = top {
        top.set_background_color(border);
    }
    if let Some(bottom) = bottom {
        bottom.set_background_color(border);
    }
    if let Some(sep) = slot_sep {
        sep.set_background_color(pal.border_subtle);
    }
    if let Some(cap) = left_cap {
        apply_address_cap(&cap, &pal, focused, false);
    }
    if let Some(cap) = right_cap {
        apply_address_cap(&cap, &pal, focused, true);
    }
}

#[derive(Clone, Copy)]
enum AddressPart {
    Outer,
    Inner,
    Border,
    BevelInset,
    SlotSep,
    Row,
}

wrap_panel_delegate! {
    // Rounded 32 px address bar: Outer (bg_toolbar) holds [left_cap][Inner][right_cap].
    // Inner holds [1px Border][1px BevelInset][Row (29px bg_field)][1px Border].
    struct AddressFrame { nav: Nav, part: AddressPart }
    impl ViewDelegate {
        fn preferred_size(&self, _view: Option<&mut View>) -> Size {
            match self.part {
                AddressPart::Outer => Size { width: 100, height: theme::ADDRESS_HEIGHT },
                AddressPart::Border | AddressPart::BevelInset => Size { width: 1, height: 1 },
                AddressPart::SlotSep => Size { width: 1, height: theme::SPACE_05 },
                _ => Size::default(),
            }
        }
        fn minimum_size(&self, _view: Option<&mut View>) -> Size {
            match self.part {
                AddressPart::Outer => Size { width: 80, height: theme::ADDRESS_HEIGHT },
                AddressPart::Border | AddressPart::BevelInset => Size { width: 1, height: 1 },
                AddressPart::SlotSep => Size { width: 1, height: theme::SPACE_05 },
                _ => Size::default(),
            }
        }
        fn on_window_changed(&self, view: Option<&mut View>, added: i32) {
            if added != 0 { self.on_theme_changed(view); }
        }
        fn on_theme_changed(&self, view: Option<&mut View>) {
            let Some(view) = view else { return };
            let pal = theme::palette_for_view(view);
            match self.part {
                AddressPart::Outer => {
                    let focused = self.nav.borrow().address.as_ref().is_some_and(|f| f.has_focus() != 0);
                    view.set_background_color(pal.bg_toolbar);
                    recolor_address_frame(&self.nav, focused);
                }
                AddressPart::Border => {
                    let focused = self.nav.borrow().address.as_ref().is_some_and(|f| f.has_focus() != 0);
                    view.set_background_color(if focused { pal.accent } else { pal.border_field });
                }
                AddressPart::Inner | AddressPart::Row => {
                    view.set_background_color(pal.bg_field);
                }
                AddressPart::BevelInset => {
                    view.set_background_color(pal.bevel_inset);
                }
                AddressPart::SlotSep => {
                    view.set_background_color(pal.border_subtle);
                }
            }
        }
    }
    impl PanelDelegate {}
}

pub(crate) fn caret_to_end(field: &Textfield) {
    let len = CefString::from(&field.text())
        .to_string()
        .encode_utf16()
        .count() as u32;
    field.select_range(Some(&Range { from: len, to: len }));
}

pub(crate) fn save_active_tab_draft(nav: &Nav) {
    let (active_id, field, shown) = {
        let state = nav.borrow();
        (
            state.browser.as_ref().map(|b| b.identifier()),
            state.address.clone(),
            state.shown_address.clone(),
        )
    };
    let (Some(active_id), Some(field)) = (active_id, field) else {
        return;
    };
    let text = CefString::from(&field.text()).to_string();
    let draft = (text != shown).then_some(text);
    let mut state = nav.borrow_mut();
    if let Some(tab) = state.tabs.iter_mut().find(|t| t.id == active_id) {
        tab.draft_address = draft;
    }
}

pub(crate) fn clear_active_tab_draft(nav: &Nav) {
    let mut state = nav.borrow_mut();
    let Some(active_id) = state.browser.as_ref().map(|b| b.identifier()) else {
        return;
    };
    if let Some(tab) = state.tabs.iter_mut().find(|t| t.id == active_id) {
        tab.draft_address = None;
    }
}

fn show_address(nav: &Nav, url: &str) {
    let shown = address_input::display(url).to_owned();
    let (field, previous) = {
        let mut state = nav.borrow_mut();
        let previous = std::mem::replace(&mut state.shown_address, shown.clone());
        (state.address.clone(), previous)
    };
    let Some(field) = field else { return };
    // Redirects and SPA history updates must not erase what the user is
    // typing; Esc or Enter ends the edit.
    let focused = field.has_focus() != 0;
    if !focused || CefString::from(&field.text()).to_string() == previous {
        field.set_text(Some(&CefString::from(shown.as_str())));
        if focused {
            field.select_all(0);
        } else {
            // Keep the scheme and host visible for long URLs instead of scrolling to the end.
            field.select_range(Some(&Range { from: 0, to: 0 }));
        }
    } else {
        smoke_event("address_edit_preserved");
    }
    update_search_switcher_visibility(nav);
}

fn show_security(nav: &Nav, security: connection_security::State) {
    let button = {
        let mut state = nav.borrow_mut();
        if state.security == security {
            return;
        }
        state.security = security;
        state.security_indicator.clone()
    };
    if let Some(button) = button {
        connection_security::paint(&button, security);
        update_search_switcher_visibility(nav);
    }
    smoke_event(&format!("connection_security={security:?}"));
}

fn can_reload_url(url: &str) -> bool {
    !url.is_empty() && url != "about:blank"
}

fn can_reload(browser: Option<&Browser>, loading: bool) -> bool {
    loading
        || browser
            .and_then(|b| b.main_frame())
            .is_some_and(|f| can_reload_url(&CefString::from(&f.url()).to_string()))
}

fn nav_prefers_dark(nav: &Nav, browser: Option<&Browser>) -> bool {
    if let Some(view) = browser
        .cloned()
        .and_then(|mut b| browser_view_get_for_browser(Some(&mut b)))
        && let Some(window) = view.window()
    {
        return theme::palette_for_window(Some(&window)).is_dark;
    }
    if let Some(strip) = nav.borrow().tab_strip.as_ref() {
        return theme::palette_for_view(&View::from(strip)).is_dark;
    }
    theme::preferred_dark()
}

pub(crate) fn sync_active_blank_canvas(nav: &Nav) {
    let browser = nav.borrow().browser.clone();
    sync_blank_canvas(nav, browser.as_ref());
}

fn sync_blank_canvas(nav: &Nav, browser: Option<&Browser>) {
    if nav.borrow().settings {
        return;
    }
    let frame = browser.and_then(|b| b.main_frame());
    let is_blank = frame
        .as_ref()
        .map(|f| CefString::from(&f.url()).to_string())
        .is_some_and(|u| u.is_empty() || u == "about:blank");
    let is_dark = nav_prefers_dark(nav, browser);
    let canvas = if is_blank {
        theme::blank_canvas_color(is_dark)
    } else {
        0xffff_ffff
    };
    if let Some(view) = browser
        .cloned()
        .and_then(|mut b| browser_view_get_for_browser(Some(&mut b)))
    {
        View::from(&view).set_background_color(canvas);
    }
    if is_blank && let Some(frame) = frame {
        let (bg, scheme) = if is_dark {
            ("#272725", "dark")
        } else {
            ("#ffffff", "light")
        };
        // CEF queues this in the renderer. A navigation can replace the blank
        // document before it runs, including before the new HTML has a root.
        let script = format!(
            "if ((document.URL === 'about:blank' || document.URL === '') && \
             document.documentElement && (!document.body || document.body.childNodes.length === 0)) {{ \
             document.documentElement.style.backgroundColor = '{bg}'; \
             document.documentElement.style.colorScheme = '{scheme}'; }}"
        );
        frame.execute_java_script(
            Some(&CefString::from(script.as_str())),
            Some(&CefString::from("")),
            0,
        );
    }
}

/// Points the toolbar and the window title at the active tab (D051).
fn show_active_tab(nav: &Nav) {
    let Some(mut browser) = nav.borrow().browser.clone() else {
        return;
    };
    let url = browser
        .main_frame()
        .map(|f| CefString::from(&f.url()).to_string())
        .unwrap_or_default();
    let shown = address_input::display(&url).to_owned();
    let (field, title, draft) = {
        let mut state = nav.borrow_mut();
        state.pending_history_steps = None;
        state.security_failed = false;
        state.security_pending = false;
        state.pending_search_query = None;
        state.shown_address = shown.clone();
        let tab = state.tabs.iter().find(|t| t.id == browser.identifier());
        (
            state.address.clone(),
            tab.map(|t| t.title.clone()).unwrap_or_default(),
            tab.and_then(|t| t.draft_address.clone()),
        )
    };
    if let Some(field) = field {
        if let Some(draft) = draft {
            field.set_text(Some(&CefString::from(draft.as_str())));
            caret_to_end(&field);
        } else {
            field.set_text(Some(&CefString::from(shown.as_str())));
            if field.has_focus() != 0 {
                field.select_all(0);
            } else {
                field.select_range(Some(&Range { from: 0, to: 0 }));
            }
        }
    }
    sync_blank_canvas(nav, Some(&browser));
    refresh_search_switcher(nav);
    let (loading, back, forward) = (
        browser.is_loading(),
        browser.can_go_back(),
        browser.can_go_forward(),
    );
    LoadObserver::new(nav.clone()).on_loading_state_change(
        Some(&mut browser),
        loading,
        back,
        forward,
    );
    page_indicators::refresh_zoom(nav);
    let muted = browser.host().is_some_and(|h| h.is_audio_muted() != 0);
    let mute = nav.borrow().mute_indicator.clone();
    if let Some(mute) = mute {
        mute.set_visible(muted.into());
    }
    if let Some(window) = browser_view_get_for_browser(Some(&mut browser)).and_then(|v| v.window())
    {
        let title = (!title.is_empty()).then_some(title.as_str());
        window.set_title(Some(&CefString::from(application_title(title).as_str())));
    }
}

fn refresh_security(nav: &Nav, browser: Option<&Browser>) {
    if !nav.borrow().security_failed && !nav.borrow().security_pending {
        show_security(nav, connection_security::read(browser));
    }
}

wrap_button_delegate! {
    struct SecurityIndicator { nav: Nav }
    impl ViewDelegate {
        fn on_theme_changed(&self, view: Option<&mut View>) {
            if let Some(button) = view.and_then(|v| v.as_button()).and_then(|b| b.as_label_button()) {
                let security = self.nav.borrow().security;
                connection_security::paint(&button, security);
                update_search_switcher_visibility(&self.nav);
            }
        }
    }
    impl ButtonDelegate {
        fn on_button_pressed(&self, _button: Option<&mut Button>) { security_panel::toggle(&self.nav); }
    }
}

fn toolbar(nav: &Nav) -> Option<Panel> {
    let mut delegate = ToolbarPanel::new();
    let panel = panel_create(Some(&mut delegate))?;
    let layout = panel.set_to_box_layout(Some(&BoxLayoutSettings {
        horizontal: 1,
        between_child_spacing: theme::SPACE_02,
        inside_border_insets: Insets {
            top: theme::SPACE_02,
            left: theme::SPACE_03,
            bottom: theme::SPACE_02,
            right: theme::SPACE_03,
        },
        cross_axis_alignment: AxisAlignment::CENTER,
        ..Default::default()
    }))?;
    let mut buttons = Vec::new();
    for (label, action, icon) in [
        (i18n::t("Назад", "Back"), 1, toolbar_style::Icon::Back),
        (
            i18n::t("Вперёд", "Forward"),
            2,
            toolbar_style::Icon::Forward,
        ),
        (
            i18n::t("Обновить", "Reload"),
            3,
            toolbar_style::Icon::Reload,
        ),
    ] {
        let mut delegate = NavigationButton::new(nav.clone(), action);
        let button = label_button_create(Some(&mut delegate), Some(&CefString::from("")))?;
        button.set_accessible_name(Some(&CefString::from(label)));
        button.set_tooltip_text(Some(&CefString::from(label)));
        button.set_minimum_size(Some(&Size {
            width: theme::TOOLBAR_BUTTON,
            height: theme::TOOLBAR_BUTTON,
        }));
        toolbar_style::configure(&button, icon);
        let mut view = View::from(&button);
        panel.add_child_view(Some(&mut view));
        buttons.push(button);
    }
    buttons[0].set_enabled(0);
    buttons[1].set_enabled(0);
    buttons[2].set_enabled(0);
    if nav.borrow().settings {
        let mut state = nav.borrow_mut();
        state.back = Some(buttons.remove(0));
        state.forward = Some(buttons.remove(0));
        state.reload = Some(buttons.remove(0));
        return Some(panel);
    }
    let mut security_delegate = SecurityIndicator::new(nav.clone());
    let security_indicator =
        label_button_create(Some(&mut security_delegate), Some(&CefString::from("")))?;
    security_indicator.set_id(security_panel::ANCHOR_VIEW_ID);
    security_indicator.set_focusable(0);
    security_indicator.set_ink_drop_enabled(0);
    security_indicator.set_insets(Some(&Insets::default()));
    security_indicator.set_minimum_size(Some(&Size {
        width: theme::ADDRESS_SLOT_WIDTH,
        height: theme::FIELD_HEIGHT,
    }));
    security_indicator.set_maximum_size(Some(&Size {
        width: theme::ADDRESS_SLOT_WIDTH,
        height: theme::FIELD_HEIGHT,
    }));
    connection_security::paint(&security_indicator, connection_security::State::Unknown);
    let mut security_view = View::from(&security_indicator);
    let mut switcher_delegate = SearchSwitcherButton::new(nav.clone());
    let search_switcher = menu_button_create(
        Some(&mut switcher_delegate),
        Some(&CefString::from("? \u{25BE}")),
    )?;
    {
        let btn = LabelButton::from(&search_switcher);
        btn.set_focusable(0);
        btn.set_ink_drop_enabled(0);
        btn.set_insets(Some(&Insets::default()));
        btn.set_font_list(Some(&CefString::from(theme::FONT_CAPTION_STRONG)));
        btn.set_horizontal_alignment(HorizontalAlignment::CENTER);
        btn.set_minimum_size(Some(&Size {
            width: theme::ADDRESS_SLOT_WIDTH,
            height: theme::FIELD_HEIGHT,
        }));
        btn.set_maximum_size(Some(&Size {
            width: theme::ADDRESS_SLOT_WIDTH,
            height: theme::FIELD_HEIGHT,
        }));
    }
    let mut switcher_view = View::from(&search_switcher);
    let mut delegate = AddressInput::new(nav.clone());
    let field = textfield_create(Some(&mut delegate))?;
    field.set_accessible_name(Some(&CefString::from(i18n::t(
        "Адресная строка и строка поиска",
        "Address and search bar",
    ))));
    field.set_placeholder_text(Some(&CefString::from(i18n::t(
        "Выберите поиск или введите адрес",
        "Choose search or enter address",
    ))));
    field.set_font_list(Some(&CefString::from(theme::FONT_BODY)));
    // The lock sits inside the address field's frame (Maxthon-style, without
    // an engine patch): the field loses its own border, and nested panels draw
    // a 1px outer frame, 1px recessed top chamfer, and the field background
    // around [lock][field][indicators].
    field.set_insets(Some(&ADDRESS_INSETS));
    let mut frame_delegate = AddressFrame::new(nav.clone(), AddressPart::Outer);
    let frame = panel_create(Some(&mut frame_delegate))?;
    let frame_layout_outer = frame.set_to_box_layout(Some(&BoxLayoutSettings {
        horizontal: 1,
        between_child_spacing: 0,
        cross_axis_alignment: AxisAlignment::STRETCH,
        ..Default::default()
    }))?;
    let mut left_cap_delegate = AddressCap::new(nav.clone());
    let left_cap = label_button_create(Some(&mut left_cap_delegate), Some(&CefString::from("")))?;
    let mut left_cap_view = View::from(&left_cap);
    frame.add_child_view(Some(&mut left_cap_view));
    let mut inner_delegate = AddressFrame::new(nav.clone(), AddressPart::Inner);
    let inner = panel_create(Some(&mut inner_delegate))?;
    let inner_layout = inner.set_to_box_layout(Some(&BoxLayoutSettings {
        horizontal: 0,
        between_child_spacing: 0,
        cross_axis_alignment: AxisAlignment::STRETCH,
        ..Default::default()
    }))?;
    let mut top_delegate = AddressFrame::new(nav.clone(), AddressPart::Border);
    let top_border = panel_create(Some(&mut top_delegate))?;
    let mut top_border_view = View::from(&top_border);
    inner.add_child_view(Some(&mut top_border_view));
    let mut bevel_delegate = AddressFrame::new(nav.clone(), AddressPart::BevelInset);
    let bevel = panel_create(Some(&mut bevel_delegate))?;
    let mut bevel_view = View::from(&bevel);
    inner.add_child_view(Some(&mut bevel_view));
    let mut row_delegate = AddressFrame::new(nav.clone(), AddressPart::Row);
    let row = panel_create(Some(&mut row_delegate))?;
    let row_layout = row.set_to_box_layout(Some(&BoxLayoutSettings {
        horizontal: 1,
        between_child_spacing: 0,
        cross_axis_alignment: AxisAlignment::CENTER,
        ..Default::default()
    }))?;
    row.add_child_view(Some(&mut switcher_view));
    row.add_child_view(Some(&mut security_view));
    let mut sep_delegate = AddressFrame::new(nav.clone(), AddressPart::SlotSep);
    let slot_sep = panel_create(Some(&mut sep_delegate))?;
    let mut slot_sep_view = View::from(&slot_sep);
    row.add_child_view(Some(&mut slot_sep_view));
    let mut view = View::from(&field);
    row.add_child_view(Some(&mut view));
    row_layout.set_flex_for_view(Some(&mut view), 1);
    page_indicators::add_to_toolbar(nav, &row)?;
    let mut row_view = View::from(&row);
    inner.add_child_view(Some(&mut row_view));
    inner_layout.set_flex_for_view(Some(&mut row_view), 1);
    let mut bottom_delegate = AddressFrame::new(nav.clone(), AddressPart::Border);
    let bottom_border = panel_create(Some(&mut bottom_delegate))?;
    let mut bottom_border_view = View::from(&bottom_border);
    inner.add_child_view(Some(&mut bottom_border_view));
    let mut inner_view = View::from(&inner);
    frame.add_child_view(Some(&mut inner_view));
    frame_layout_outer.set_flex_for_view(Some(&mut inner_view), 1);
    let mut right_cap_delegate = AddressCap::new(nav.clone());
    let right_cap = label_button_create(Some(&mut right_cap_delegate), Some(&CefString::from("")))?;
    let mut right_cap_view = View::from(&right_cap);
    frame.add_child_view(Some(&mut right_cap_view));
    let mut frame_view = View::from(&frame);
    panel.add_child_view(Some(&mut frame_view));
    layout.set_flex_for_view(Some(&mut frame_view), 1);
    let mut download_delegate = NavigationButton::new(nav.clone(), 4);
    let download_button =
        label_button_create(Some(&mut download_delegate), Some(&CefString::from("")))?;
    download_button.set_accessible_name(Some(&CefString::from(i18n::t("Загрузки", "Downloads"))));
    download_button.set_id(DOWNLOAD_ANCHOR_VIEW_ID);
    download_button.set_tooltip_text(Some(&CefString::from(i18n::t(
        "Загрузки (Ctrl+J)",
        "Downloads (Ctrl+J)",
    ))));
    download_button.set_minimum_size(Some(&Size {
        width: theme::TOOLBAR_BUTTON,
        height: theme::TOOLBAR_BUTTON,
    }));
    toolbar_style::configure(&download_button, toolbar_style::Icon::Download);
    download_button.set_font_list(Some(&CefString::from(theme::FONT_MICRO)));
    download_button.set_horizontal_alignment(HorizontalAlignment::CENTER);
    // Shown from the first download of the session on; Ctrl+J and the menu
    // open the list before that.
    download_button.set_visible(0);
    let mut view = View::from(&download_button);
    panel.add_child_view(Some(&mut view));
    ubo_toolbar::add_if_available(nav, &panel);
    let mut delegate = BrowserMenuButton::new(nav.clone());
    let menu_button = menu_button_create(Some(&mut delegate), Some(&CefString::from("")))?;
    let menu_label = i18n::t("Меню", "Menu");
    menu_button.set_accessible_name(Some(&CefString::from(menu_label)));
    menu_button.set_tooltip_text(Some(&CefString::from(menu_label)));
    menu_button.set_minimum_size(Some(&Size {
        width: theme::TOOLBAR_BUTTON,
        height: theme::TOOLBAR_BUTTON,
    }));
    toolbar_style::configure(&LabelButton::from(&menu_button), toolbar_style::Icon::Menu);
    let mut view = View::from(&menu_button);
    panel.add_child_view(Some(&mut view));
    let mut state = nav.borrow_mut();
    state.back = Some(buttons.remove(0));
    state.forward = Some(buttons.remove(0));
    state.reload = Some(buttons.remove(0));
    state.address = Some(field);
    state.address_frame = Some(frame);
    state.address_top = Some(top_border_view);
    state.address_bottom = Some(bottom_border_view);
    state.address_left_cap = Some(left_cap);
    state.address_right_cap = Some(right_cap);
    state.address_slot_sep = Some(slot_sep_view);
    state.search_switcher = Some(search_switcher);
    state.security_indicator = Some(security_indicator);
    state.downloads = Some(download_button);
    state.menu = Some(menu_button);
    drop(state);
    recolor_address_frame(nav, false);
    refresh_search_switcher(nav);
    Some(panel)
}

const MENU_ABOUT: i32 = 2;
/// Opens the ChroMinimum settings window (D046).
const MENU_SETTINGS: i32 = 32;
const MENU_DOWNLOADS: i32 = 33;
const MENU_ZOOM: [(i32, ZoomCommand); 3] = [
    (10, ZoomCommand::IN),
    (11, ZoomCommand::OUT),
    (12, ZoomCommand::RESET),
];
/// Chrome's own commands: its find bar, print preview and file dialogs.
const MENU_CHROME: [(i32, &std::ffi::CStr, &str, &str); 4] = [
    (20, c"IDC_FIND", "Найти на странице…", "Find in page…"),
    (21, c"IDC_PRINT", "Печать…", "Print…"),
    (
        22,
        c"IDC_SAVE_PAGE",
        "Сохранить страницу как…",
        "Save page as…",
    ),
    (23, c"IDC_OPEN_FILE", "Открыть файл…", "Open file…"),
];
/// These Chrome pages open in place. Back returns to the previous page.
const MENU_PAGES: [(i32, &str, &str, &str); 2] = [
    (30, "chrome://history/", "История", "History"),
    (
        31,
        "chrome://settings/clearBrowserData",
        "Удалить данные о просмотре…",
        "Clear browsing data…",
    ),
];

fn chrome_command(name: &std::ffi::CStr) -> Option<i32> {
    // Static NUL-terminated names; CEF resolves version-specific IDs.
    let id = unsafe { sys::cef_id_for_command_id_name(name.as_ptr()) };
    (id >= 0).then_some(id)
}

/// Chrome zoom levels are log steps of 1.2.
fn zoom_percent(level: f64) -> i32 {
    (1.2f64.powf(level) * 100.0).round() as i32
}

fn fill_browser_menu(model: &MenuModel, nav: &Nav) {
    let host = nav.borrow().browser.as_ref().and_then(|b| b.host());
    let percent = host.as_ref().map_or(100, |h| zoom_percent(h.zoom_level()));
    for (id, command) in MENU_ZOOM {
        let label = match id {
            10 => i18n::t("Увеличить масштаб", "Zoom in").to_owned(),
            11 => i18n::t("Уменьшить масштаб", "Zoom out").to_owned(),
            _ if i18n::is_en() => format!("Reset zoom ({percent}%)"),
            _ => format!("Сбросить масштаб ({percent}%)"),
        };
        model.add_item(id, Some(&CefString::from(label.as_str())));
        model.set_enabled(
            id,
            host.as_ref()
                .is_some_and(|h| h.can_zoom(command) != 0)
                .into(),
        );
    }
    page_indicators::fill_menu(model, nav);
    model.add_separator();
    for (id, name, ru, en) in MENU_CHROME {
        model.add_item(id, Some(&CefString::from(i18n::t(ru, en))));
        let enabled = host
            .as_ref()
            .zip(chrome_command(name))
            .is_some_and(|(h, c)| h.can_execute_chrome_command(c) != 0);
        model.set_enabled(id, enabled.into());
    }
    // Standard shortcuts mirrored in AppWindow::on_window_created or Chromium.
    for (id, key) in [
        (10, 0xBB),
        (11, 0xBD),
        (12, i32::from(b'0')),
        (20, i32::from(b'F')),
        (21, i32::from(b'P')),
        (22, i32::from(b'S')),
        (23, i32::from(b'O')),
        (30, i32::from(b'H')),
    ] {
        model.set_accelerator(id, key, 0, 1, 0);
    }
    model.add_separator();
    model.add_item(
        MENU_DOWNLOADS,
        Some(&CefString::from(i18n::t("Загрузки", "Downloads"))),
    );
    model.set_accelerator(MENU_DOWNLOADS, i32::from(b'J'), 0, 1, 0);
    for (id, _, ru, en) in MENU_PAGES {
        model.add_item(id, Some(&CefString::from(i18n::t(ru, en))));
    }
    model.add_item(
        MENU_SETTINGS,
        Some(&CefString::from(i18n::t("Настройки", "Settings"))),
    );
    model.add_separator();
    model.add_item(
        MENU_ABOUT,
        Some(&CefString::from(i18n::t("О программе", "About"))),
    );
}

fn run_menu_command(nav: &Nav, id: i32) {
    if id == page_indicators::MENU_MUTE {
        page_indicators::toggle_mute(nav);
        smoke_event(&format!("menu_command; id={id}"));
        return;
    }
    if id == MENU_DOWNLOADS {
        show_downloads(nav);
        smoke_event(&format!("menu_command; id={id}"));
        return;
    }
    if id == MENU_SETTINGS {
        show_settings_window(Some(nav));
        smoke_event(&format!("menu_command; id={id}"));
        return;
    }
    if let Some((_, url, _, _)) = MENU_PAGES.iter().find(|item| item.0 == id) {
        navigate(nav, url);
        smoke_event(&format!("menu_command; id={id}"));
        return;
    }
    let Some(host) = nav.borrow().browser.as_ref().and_then(|b| b.host()) else {
        return;
    };
    if let Some((_, command)) = MENU_ZOOM.iter().find(|item| item.0 == id) {
        host.zoom(*command);
        page_indicators::refresh_zoom(nav);
    } else if let Some((_, name, _, _)) = MENU_CHROME.iter().find(|item| item.0 == id) {
        match chrome_command(name).filter(|c| host.can_execute_chrome_command(*c) != 0) {
            Some(command) => {
                host.execute_chrome_command(command, WindowOpenDisposition::CURRENT_TAB)
            }
            None => return smoke_event(&format!("menu_command_unavailable; id={id}")),
        }
    } else {
        return;
    }
    smoke_event(&format!("menu_command; id={id}"));
}

const SEARCH_PICKER_HEADER_ID: i32 = 900;
const SEARCH_PICKER_SETTINGS_ID: i32 = 901;
const SEARCH_PICKER_ENGINE_BASE: i32 = 1000;

#[derive(Clone)]
enum SearchPickerMode {
    SubmitQuery(String),
    Switcher,
}

fn active_search_override(nav: &Nav) -> Option<String> {
    let state = nav.borrow();
    if let Some(id) = state.browser.as_ref().map(|b| b.identifier())
        && let Some(tab) = state.tabs.iter().find(|t| t.id == id)
    {
        return tab.search_override_id.clone();
    }
    state.search_override_id.clone()
}

fn set_active_search_override(nav: &Nav, value: Option<String>) {
    let mut state = nav.borrow_mut();
    if let Some(id) = state.browser.as_ref().map(|b| b.identifier())
        && let Some(tab) = state.tabs.iter_mut().find(|t| t.id == id)
    {
        tab.search_override_id = value;
        return;
    }
    state.search_override_id = value;
}

fn clear_active_search_override(nav: &Nav) {
    set_active_search_override(nav, None);
}

pub(crate) fn update_search_switcher_visibility(nav: &Nav) {
    let (switcher, security_indicator, slot_sep, address, security_state) = {
        let state = nav.borrow();
        (
            state.search_switcher.clone(),
            state.security_indicator.clone(),
            state.address_slot_sep.clone(),
            state.address.clone(),
            state.security,
        )
    };
    let has_override = active_search_override(nav).is_some();
    let field_text = address
        .as_ref()
        .map(|f| CefString::from(&f.text()).to_string())
        .unwrap_or_default();
    let should_show_switcher = address_input::shows_search_switcher(&field_text, has_override);
    let should_show_security =
        !should_show_switcher && connection_security::has_icon(security_state);
    let should_show_sep = should_show_switcher || should_show_security;
    let mut needs_layout = false;
    let mut row_parent: Option<Panel> = None;
    if let Some(switcher) = switcher {
        let view = View::from(&LabelButton::from(&switcher));
        if (view.is_visible() != 0) != should_show_switcher {
            view.set_visible(should_show_switcher.into());
            needs_layout = true;
            row_parent = view.parent_view().and_then(|p| p.as_panel());
        }
    }
    if let Some(security_indicator) = security_indicator {
        let view = View::from(&security_indicator);
        if (view.is_visible() != 0) != should_show_security {
            view.set_visible(should_show_security.into());
            needs_layout = true;
            if row_parent.is_none() {
                row_parent = view.parent_view().and_then(|p| p.as_panel());
            }
        }
    }
    if let Some(slot_sep) = slot_sep
        && (slot_sep.is_visible() != 0) != should_show_sep
    {
        slot_sep.set_visible(should_show_sep.into());
        needs_layout = true;
        if row_parent.is_none() {
            row_parent = slot_sep.parent_view().and_then(|p| p.as_panel());
        }
    }
    if needs_layout && let Some(parent) = row_parent {
        parent.layout();
    }
}

fn refresh_search_switcher(nav: &Nav) {
    refresh_search_switcher_with(nav, &startup::load_settings().search);
}

fn refresh_search_switcher_with(nav: &Nav, search: &search::SearchConfig) {
    let override_id = active_search_override(nav);
    if override_id
        .as_deref()
        .is_some_and(|id| !search.has_engine(id))
    {
        clear_active_search_override(nav);
    }
    let (switcher, address) = {
        let state = nav.borrow();
        (state.search_switcher.clone(), state.address.clone())
    };
    let default_engine = search
        .default_id
        .as_deref()
        .and_then(|id| search.find_engine(id));
    let override_engine = override_id.as_deref().and_then(|id| search.find_engine(id));
    let effective = override_engine.as_ref().or(default_engine.as_ref());

    if let Some(switcher) = switcher {
        let btn = LabelButton::from(&switcher);
        let view = View::from(&btn);
        let pal = theme::palette_for_view(&view);
        if override_engine.is_some() {
            view.set_background_color(pal.bg_hover);
            btn.set_text_color(ButtonState::NORMAL, pal.accent);
            btn.set_text_color(ButtonState::HOVERED, pal.accent);
            btn.set_text_color(ButtonState::PRESSED, pal.accent);
            btn.set_text_color(ButtonState::DISABLED, pal.fg_disabled);
        } else {
            view.set_background_color(pal.bg_field);
            btn.set_text_color(ButtonState::NORMAL, pal.fg_secondary);
            btn.set_text_color(ButtonState::HOVERED, pal.fg_primary);
            btn.set_text_color(ButtonState::PRESSED, pal.fg_primary);
            btn.set_text_color(ButtonState::DISABLED, pal.fg_disabled);
        }
        let label = format!("{} \u{25BE}", search::badge_glyph(effective));
        if CefString::from(&btn.text()).to_string() != label {
            btn.set_text(Some(&CefString::from(label.as_str())));
            if let Some(parent) = view.parent_view().and_then(|p| p.as_panel()) {
                parent.layout();
            }
        }
        let tip = if let Some(eng) = override_engine.as_ref() {
            format!(
                "{} {}",
                i18n::t("В этот раз искать в", "This time, search with"),
                eng.name
            )
        } else if let Some(eng) = default_engine.as_ref() {
            format!(
                "{} {} ({})",
                i18n::t("Поиск:", "Search:"),
                eng.name,
                i18n::t(
                    "нажмите, чтобы искать в другом",
                    "click to search with another"
                )
            )
        } else {
            i18n::t("Выбрать поисковую систему", "Choose search engine").to_owned()
        };
        let tip_cef = CefString::from(tip.as_str());
        btn.set_tooltip_text(Some(&tip_cef));
        btn.set_accessible_name(Some(&tip_cef));
    }

    if let Some(field) = address {
        let placeholder = if let Some(eng) = override_engine.as_ref() {
            format!(
                "{} {}…",
                i18n::t("В этот раз искать в", "This time, search with"),
                eng.name
            )
        } else if let Some(eng) = default_engine.as_ref() {
            if i18n::active() == i18n::Lang::Ru {
                format!("Найдите в {} или введите адрес", eng.name)
            } else {
                format!("Search with {} or enter address", eng.name)
            }
        } else {
            i18n::t(
                "Выберите поиск или введите адрес",
                "Choose search or enter address",
            )
            .to_owned()
        };
        field.set_placeholder_text(Some(&CefString::from(placeholder.as_str())));
    }
    update_search_switcher_visibility(nav);
}

wrap_menu_button_delegate! {
    struct SearchSwitcherButton { nav: Nav }
    impl ViewDelegate {
        fn on_window_changed(&self, _view: Option<&mut View>, added: i32) {
            if added != 0 {
                refresh_search_switcher(&self.nav);
            }
        }
        fn on_theme_changed(&self, _view: Option<&mut View>) {
            refresh_search_switcher(&self.nav);
        }
    }
    impl ButtonDelegate {}
    impl MenuButtonDelegate {
        fn on_menu_button_pressed(
            &self,
            button: Option<&mut MenuButton>,
            point: Option<&Point>,
            _lock: Option<&mut MenuButtonPressedLock>,
        ) {
            let Some(button) = button else { return };
            let Some((mut model, _)) = build_search_picker_model(&self.nav, SearchPickerMode::Switcher) else {
                return;
            };
            let bounds = button.bounds_in_screen();
            let anchor = if bounds.width > 0 && bounds.height > 0 {
                Point {
                    x: bounds.x,
                    y: bounds.y + bounds.height,
                }
            } else {
                point.cloned().unwrap_or(Point { x: 0, y: 0 })
            };
            button.show_menu(Some(&mut model), Some(&anchor), MenuAnchorPosition::TOPLEFT);
        }
    }
}

wrap_menu_model_delegate! {
    struct SearchPickerMenuModel {
        nav: Nav,
        mode: SearchPickerMode,
        engines: Vec<search::EngineView>,
        handled: UiRef<Cell<bool>>,
    }
    impl MenuModelDelegate {
        fn execute_command(&self, _model: Option<&mut MenuModel>, command_id: i32, _flags: EventFlags) {
            if command_id == SEARCH_PICKER_SETTINGS_ID {
                self.handled.set(true);
                save_active_tab_draft(&self.nav);
                let is_submit = matches!(self.mode, SearchPickerMode::SubmitQuery(_));
                if is_submit {
                    self.nav.borrow_mut().pending_search_query = None;
                }
                if is_submit || startup::load_settings().search.default_id.is_none() {
                    settings_page::request_search_prompt();
                }
                show_settings_window(Some(&self.nav));
                settings_page::notify_state();
                smoke_event(if is_submit {
                    "search_picker_settings"
                } else {
                    "search_switcher_settings"
                });
            } else if command_id >= SEARCH_PICKER_ENGINE_BASE {
                let idx = (command_id - SEARCH_PICKER_ENGINE_BASE) as usize;
                let Some(engine) = self.engines.get(idx) else {
                    return;
                };
                self.handled.set(true);
                match &self.mode {
                    SearchPickerMode::SubmitQuery(query) => {
                        let saved = startup::set_search_default(Some(&engine.id));
                        if saved {
                            settings_page::clear_search_prompt();
                        }
                        settings_page::notify_state();
                        self.nav.borrow_mut().pending_search_query = None;
                        clear_active_tab_draft(&self.nav);
                        clear_active_search_override(&self.nav);
                        tabs::refresh_all_search_switchers(&tabs::SearchChange::Updated);
                        let url = search::build_query_url(&engine.url, query);
                        smoke_event(&format!("search_picker_selected; id={}; saved={saved}", engine.id));
                        load_typed_url(&self.nav, address_input::Typed { url, http_fallback: None });
                    }
                    SearchPickerMode::Switcher => {
                        let search = startup::load_settings().search;
                        let (field, shown) = {
                            let state = self.nav.borrow();
                            (state.address.clone(), state.shown_address.clone())
                        };
                        match search.default_id.as_deref() {
                            None => {
                                let saved = startup::set_search_default(Some(&engine.id));
                                if saved {
                                    settings_page::clear_search_prompt();
                                }
                                settings_page::notify_state();
                                clear_active_search_override(&self.nav);
                                tabs::refresh_all_search_switchers(&tabs::SearchChange::Updated);
                                refresh_search_switcher(&self.nav);
                                smoke_event(&format!(
                                    "search_switcher_selected; mode=first; id={}; saved={saved}",
                                    engine.id
                                ));
                                if let Some(field) = field {
                                    field.request_focus();
                                    caret_to_end(&field);
                                }
                            }
                            Some(def) if def == engine.id => {
                                clear_active_search_override(&self.nav);
                                refresh_search_switcher(&self.nav);
                                smoke_event(&format!(
                                    "search_switcher_selected; mode=reset_default; id={}",
                                    engine.id
                                ));
                                if let Some(field) = field {
                                    field.request_focus();
                                    caret_to_end(&field);
                                }
                            }
                            Some(_) => {
                                set_active_search_override(&self.nav, Some(engine.id.clone()));
                                if let Some(field) = &field {
                                    let current = CefString::from(&field.text()).to_string();
                                    if !shown.is_empty() && current == shown {
                                        field.set_text(Some(&CefString::from("")));
                                    }
                                    save_active_tab_draft(&self.nav);
                                    field.request_focus();
                                    caret_to_end(field);
                                }
                                refresh_search_switcher(&self.nav);
                                smoke_event(&format!(
                                    "search_switcher_selected; mode=once; id={}",
                                    engine.id
                                ));
                            }
                        }
                    }
                }
            }
        }
        fn menu_closed(&self, _menu_model: Option<&mut MenuModel>) {
            if !self.handled.get() {
                match self.mode {
                    SearchPickerMode::SubmitQuery(_) => {
                        self.nav.borrow_mut().pending_search_query = None;
                        smoke_event("search_picker_cancelled");
                        let field = self.nav.borrow().address.clone();
                        if let Some(field) = field {
                            field.request_focus();
                            caret_to_end(&field);
                        }
                    }
                    SearchPickerMode::Switcher => {
                        smoke_event("search_switcher_closed");
                    }
                }
            }
        }
    }
}

fn fill_search_picker_menu(
    model: &MenuModel,
    engines: &[search::EngineView],
    default_id: Option<&str>,
    active_id: Option<&str>,
) {
    let header = if default_id.is_none() {
        i18n::t(
            "Выберите поисковую систему (по умолчанию)",
            "Choose default search engine",
        )
    } else {
        i18n::t("В этот раз искать в:", "This time, search with:")
    };
    model.add_item(SEARCH_PICKER_HEADER_ID, Some(&CefString::from(header)));
    model.set_enabled(SEARCH_PICKER_HEADER_ID, 0);
    model.add_separator();
    for (idx, engine) in engines.iter().enumerate() {
        let base = if engine.keyword.is_empty() {
            engine.name.clone()
        } else {
            format!("{} ({})", engine.name, engine.keyword)
        };
        let label = if default_id == Some(engine.id.as_str()) {
            format!("{base} — {}", i18n::t("по умолчанию", "default"))
        } else {
            base
        };
        let cmd_id = SEARCH_PICKER_ENGINE_BASE + idx as i32;
        model.add_check_item(cmd_id, Some(&CefString::from(label.as_str())));
        model.set_checked(cmd_id, (active_id == Some(engine.id.as_str())).into());
    }
    model.add_separator();
    model.add_item(
        SEARCH_PICKER_SETTINGS_ID,
        Some(&CefString::from(i18n::t(
            "Параметры поиска…",
            "Search settings…",
        ))),
    );
}

fn build_search_picker_model(
    nav: &Nav,
    mode: SearchPickerMode,
) -> Option<(MenuModel, Vec<search::EngineView>)> {
    let search = startup::load_settings().search;
    let engines = search.engines();
    let default_id = search.default_id.clone();
    let override_id = active_search_override(nav);
    let active_id = override_id.as_deref().or(default_id.as_deref());
    let mut delegate = SearchPickerMenuModel::new(
        nav.clone(),
        mode,
        engines.clone(),
        UiRef::new(Cell::new(false)),
    );
    let model = menu_model_create(Some(&mut delegate))?;
    fill_search_picker_menu(&model, &engines, default_id.as_deref(), active_id);
    Some((model, engines))
}

fn show_search_engine_picker(nav: &Nav, query: String) {
    smoke_event(&format!("search_engine_required; query={query}"));
    save_active_tab_draft(nav);
    nav.borrow_mut().pending_search_query = Some(query.clone());
    let Some((mut model, _)) = build_search_picker_model(nav, SearchPickerMode::SubmitQuery(query))
    else {
        return;
    };
    if SMOKE_LOG.get().is_some() {
        let items: Vec<String> = (0..model.count())
            .filter(|&i| model.command_id_at(i) >= 0)
            .map(|i| CefString::from(&model.label_at(i)).to_string())
            .collect();
        smoke_event(&format!("search_picker_menu; items={}", items.join("|")));
        return;
    }
    let anchor_view = {
        let state = nav.borrow();
        state
            .address_frame
            .as_ref()
            .map(View::from)
            .or_else(|| state.address.as_ref().map(View::from))
    };
    let Some(anchor_view) = anchor_view else {
        return;
    };
    let Some(window) = anchor_view.window() else {
        return;
    };
    let bounds = anchor_view.bounds_in_screen();
    let anchor = Point {
        x: bounds.x,
        y: bounds.y + bounds.height,
    };
    window.show_menu(Some(&mut model), Some(&anchor), MenuAnchorPosition::TOPLEFT);
}

wrap_menu_model_delegate! {
    struct BrowserMenuModel { nav: Nav }
    impl MenuModelDelegate {
        fn execute_command(&self, _model: Option<&mut MenuModel>, command_id: i32, _flags: EventFlags) {
            if command_id == MENU_ABOUT {
                show_about_window(self.nav.clone());
            } else {
                run_menu_command(&self.nav, command_id);
            }
        }
    }
}

wrap_menu_button_delegate! {
    struct BrowserMenuButton { nav: Nav }
    impl ViewDelegate {
        fn on_theme_changed(&self, view: Option<&mut View>) {
            let focused = view.as_ref().is_some_and(|v| v.has_focus() != 0);
            toolbar_style::apply_view(view, toolbar_style::Icon::Menu, focused);
        }
        fn on_focus(&self, view: Option<&mut View>) { toolbar_style::apply_view(view, toolbar_style::Icon::Menu, true); }
        fn on_blur(&self, view: Option<&mut View>) { toolbar_style::apply_view(view, toolbar_style::Icon::Menu, false); }
    }
    impl ButtonDelegate {}
    impl MenuButtonDelegate {
        fn on_menu_button_pressed(&self, button: Option<&mut MenuButton>, point: Option<&Point>, _lock: Option<&mut MenuButtonPressedLock>) {
            let Some(button) = button else { return };
            let mut delegate = BrowserMenuModel::new(self.nav.clone());
            let Some(mut model) = menu_model_create(Some(&mut delegate)) else { return };
            fill_browser_menu(&model, &self.nav);
            let bounds = button.bounds_in_screen();
            let anchor = if bounds.width > 0 && bounds.height > 0 {
                Point {
                    x: bounds.x + bounds.width,
                    y: bounds.y + bounds.height,
                }
            } else {
                point.cloned().unwrap_or(Point { x: 0, y: 0 })
            };
            button.show_menu(Some(&mut model), Some(&anchor), MenuAnchorPosition::TOPRIGHT);
        }
    }
}

const ABOUT_ESC_ID: i32 = 2001;

#[derive(Clone)]
enum AboutAction {
    None,
    OpenUrl { url: String, close_about: bool },
    RetryUpdate,
}

struct AboutUpdateCtx {
    button: LabelButton,
    action: UiRef<RefCell<AboutAction>>,
    window: Window,
    panel: Panel,
    active_check: UiRef<RefCell<Option<release_check::ActiveCheck>>>,
    alive: UiRef<std::cell::Cell<bool>>,
}

impl Clone for AboutUpdateCtx {
    fn clone(&self) -> Self {
        Self {
            button: self.button.clone(),
            action: self.action.clone(),
            window: self.window.clone(),
            panel: self.panel.clone(),
            active_check: self.active_check.clone(),
            alive: self.alive.clone(),
        }
    }
}

fn start_about_update_check(ctx: AboutUpdateCtx) {
    if let Some(mut old) = ctx.active_check.borrow_mut().take() {
        old.cancel();
    }
    let alive = ctx.alive.clone();
    let win_ref = ctx.window.clone();
    let panel_ref = ctx.panel.clone();
    let update_button = ctx.button.clone();
    let action_cell = ctx.action.clone();
    let check = release_check::start_check(Box::new(move |result| {
        if !alive.get() || win_ref.is_closed() != 0 {
            return;
        }
        let pal = theme::palette_for_window(Some(&win_ref));
        match result {
            release_check::CheckResult::UpToDate => {
                let label = i18n::t("Установлена актуальная версия", "ChroMinimum is up to date");
                *action_cell.borrow_mut() = AboutAction::None;
                update_button.set_text(Some(&CefString::from(label)));
                update_button.set_accessible_name(Some(&CefString::from(label)));
                update_button.set_enabled(0);
                update_button.set_focusable(0);
                update_button.set_ink_drop_enabled(0);
                update_button.set_text_color(ButtonState::NORMAL, pal.fg_secondary);
                update_button.set_text_color(ButtonState::DISABLED, pal.fg_secondary);
                View::from(&update_button).set_background_color(pal.bg_toolbar);
            }
            release_check::CheckResult::Available(rel) => {
                let label = if i18n::is_en() {
                    format!("Version v{} available — download", rel.version)
                } else {
                    format!("Доступна версия v{} — скачать", rel.version)
                };
                *action_cell.borrow_mut() = AboutAction::OpenUrl {
                    url: rel.url,
                    close_about: true,
                };
                update_button.set_text(Some(&CefString::from(label.as_str())));
                update_button.set_accessible_name(Some(&CefString::from(label.as_str())));
                update_button.set_enabled(1);
                update_button.set_focusable(1);
                update_button.set_ink_drop_enabled(1);
                update_button.set_text_color(ButtonState::NORMAL, pal.accent);
                update_button.set_text_color(ButtonState::DISABLED, pal.accent);
                View::from(&update_button).set_background_color(pal.bg_toolbar);
            }
            release_check::CheckResult::Failed => {
                let label = i18n::t(
                    "Не удалось проверить обновления — повторить",
                    "Could not check for updates — retry",
                );
                *action_cell.borrow_mut() = AboutAction::RetryUpdate;
                update_button.set_text(Some(&CefString::from(label)));
                update_button.set_accessible_name(Some(&CefString::from(label)));
                update_button.set_enabled(1);
                update_button.set_focusable(1);
                update_button.set_ink_drop_enabled(1);
                update_button.set_text_color(ButtonState::NORMAL, pal.accent);
                update_button.set_text_color(ButtonState::DISABLED, pal.accent);
                View::from(&update_button).set_background_color(pal.bg_toolbar);
            }
        }
        panel_ref.layout();
        win_ref.layout();
    }));
    *ctx.active_check.borrow_mut() = check;
}

wrap_button_delegate! {
    struct AboutTextButton {
        nav: Nav,
        action: UiRef<RefCell<AboutAction>>,
        retry: UiRef<RefCell<Option<AboutUpdateCtx>>>,
        is_title: bool,
    }
    impl ViewDelegate {
        fn on_theme_changed(&self, view: Option<&mut View>) {
            let Some(view) = view else { return };
            let pal = theme::palette_for_view(view);
            view.set_background_color(pal.bg_toolbar);
            if let Some(button) = view.as_button().and_then(|b| b.as_label_button()) {
                let is_link = !matches!(*self.action.borrow(), AboutAction::None);
                let color = if is_link {
                    pal.accent
                } else if self.is_title {
                    pal.fg_primary
                } else {
                    pal.fg_secondary
                };
                button.set_text_color(ButtonState::NORMAL, color);
                button.set_text_color(ButtonState::DISABLED, color);
                button.set_text_color(ButtonState::HOVERED, pal.fg_primary);
                button.set_text_color(ButtonState::PRESSED, pal.fg_primary);
            }
        }
    }
    impl ButtonDelegate {
        fn on_button_pressed(&self, button: Option<&mut Button>) {
            let action = self.action.borrow().clone();
            match action {
                AboutAction::None => {}
                AboutAction::OpenUrl { url, close_about } => {
                    if tabs::open(&self.nav, &url, false) {
                        let window = self
                            .nav
                            .borrow()
                            .tab_strip
                            .as_ref()
                            .and_then(|s| View::from(s).window());
                        if let Some(window) = window {
                            window.activate();
                        }
                    } else {
                        open_window(&url, false);
                    }
                    if close_about {
                        close_about_window();
                    }
                }
                AboutAction::RetryUpdate => {
                    let Some(ctx) = self.retry.borrow().clone() else {
                        return;
                    };
                    if !ctx.alive.get() || ctx.window.is_closed() != 0 {
                        return;
                    }
                    let pal = theme::palette_for_window(Some(&ctx.window));
                    let label = i18n::t("Проверка обновлений…", "Checking for updates…");
                    *self.action.borrow_mut() = AboutAction::None;
                    if let Some(button) = button.and_then(|b| b.as_label_button()) {
                        button.set_text(Some(&CefString::from(label)));
                        button.set_accessible_name(Some(&CefString::from(label)));
                        button.set_enabled(0);
                        button.set_focusable(0);
                        button.set_ink_drop_enabled(0);
                        button.set_text_color(ButtonState::NORMAL, pal.fg_secondary);
                        button.set_text_color(ButtonState::DISABLED, pal.fg_secondary);
                        View::from(&button).set_background_color(pal.bg_toolbar);
                    }
                    ctx.panel.layout();
                    ctx.window.layout();
                    start_about_update_check(ctx);
                }
            }
        }
    }
}

wrap_panel_delegate! {
    struct AboutPanel {}
    impl ViewDelegate {
        fn preferred_size(&self, _view: Option<&mut View>) -> Size {
            Size { width: theme::ABOUT_WINDOW_WIDTH, height: theme::ABOUT_WINDOW_HEIGHT }
        }
        fn on_theme_changed(&self, view: Option<&mut View>) {
            if let Some(view) = view {
                view.set_background_color(theme::palette_for_view(view).bg_toolbar);
            }
        }
    }
    impl PanelDelegate {}
}

wrap_panel_delegate! {
    struct AboutDivider {}
    impl ViewDelegate {
        fn preferred_size(&self, _view: Option<&mut View>) -> Size { Size { width: 1, height: 1 } }
        fn minimum_size(&self, _view: Option<&mut View>) -> Size { Size { width: 1, height: 1 } }
        fn on_theme_changed(&self, view: Option<&mut View>) {
            if let Some(view) = view {
                view.set_background_color(theme::palette_for_view(view).border_subtle);
            }
        }
    }
    impl PanelDelegate {}
}

wrap_window_delegate! {
    struct AboutWindow {
        nav: Nav,
        active_check: UiRef<RefCell<Option<release_check::ActiveCheck>>>,
        alive: UiRef<std::cell::Cell<bool>>,
    }
    impl ViewDelegate {
        fn preferred_size(&self, _view: Option<&mut View>) -> Size {
            Size { width: theme::ABOUT_WINDOW_WIDTH, height: theme::ABOUT_WINDOW_HEIGHT }
        }
        fn minimum_size(&self, _view: Option<&mut View>) -> Size {
            Size { width: theme::ABOUT_WINDOW_WIDTH, height: theme::ABOUT_WINDOW_HEIGHT }
        }
    }
    impl PanelDelegate {}
    impl WindowDelegate {
        fn with_standard_window_buttons(&self, _window: Option<&mut Window>) -> i32 { 1 }
        fn can_resize(&self, _window: Option<&mut Window>) -> i32 { 0 }
        fn can_maximize(&self, _window: Option<&mut Window>) -> i32 { 0 }
        fn can_minimize(&self, _window: Option<&mut Window>) -> i32 { 0 }
        fn on_window_created(&self, window: Option<&mut Window>) {
            let Some(window) = window else { return };
            let pal = theme::palette_for_window(Some(window));
            let Some(window_layout) = window.set_to_box_layout(Some(&BoxLayoutSettings {
                horizontal: 0,
                cross_axis_alignment: AxisAlignment::STRETCH,
                ..Default::default()
            })) else { return };
            let mut panel_delegate = AboutPanel::new();
            let Some(panel) = panel_create(Some(&mut panel_delegate)) else { return };
            let Some(_layout) = panel.set_to_box_layout(Some(&BoxLayoutSettings {
                horizontal: 0,
                between_child_spacing: theme::SPACE_03,
                inside_border_insets: Insets {
                    top: theme::SPACE_06,
                    left: theme::SPACE_06,
                    bottom: theme::SPACE_06,
                    right: theme::SPACE_06,
                },
                cross_axis_alignment: AxisAlignment::STRETCH,
                ..Default::default()
            })) else { return };
            let rows = [
                (format!("ChroMinimum v.{}", env!("CARGO_PKG_VERSION")), None, theme::FONT_TITLE, true, false),
                (format!("CEF v.{}", cef_version()), None, theme::FONT_CAPTION, false, false),
                (
                    i18n::t(
                        "Минималистичная оболочка на Rust и CEF Views",
                        "Minimal browser shell built with Rust and CEF Views",
                    )
                    .to_owned(),
                    None,
                    theme::FONT_CAPTION,
                    false,
                    false,
                ),
                (
                    i18n::t("Проверка обновлений…", "Checking for updates…").to_owned(),
                    None,
                    theme::FONT_CAPTION,
                    false,
                    true,
                ),
                (String::new(), None, "", false, false),
                ("https://chrominimum.download".to_owned(), Some("https://chrominimum.download"), theme::FONT_SUBBODY, false, false),
                ("GitHub: SargeMadovsky/ChroMinimum".to_owned(), Some("https://github.com/SargeMadovsky/ChroMinimum"), theme::FONT_SUBBODY, false, false),
            ];
            struct AboutUpdateSlot {
                button: LabelButton,
                action: UiRef<RefCell<AboutAction>>,
                retry: UiRef<RefCell<Option<AboutUpdateCtx>>>,
            }
            let mut update_slot: Option<AboutUpdateSlot> = None;
            for (text, url, font, is_title, is_update) in rows {
                if text.is_empty() {
                    let mut div_delegate = AboutDivider::new();
                    if let Some(div) = panel_create(Some(&mut div_delegate)) {
                        let mut div_view = View::from(&div);
                        panel.add_child_view(Some(&mut div_view));
                        div_view.set_background_color(pal.border_subtle);
                    }
                    continue;
                }
                let initial_action = match url {
                    Some(u) => AboutAction::OpenUrl {
                        url: u.to_owned(),
                        close_about: false,
                    },
                    None => AboutAction::None,
                };
                let action_cell = UiRef::new(RefCell::new(initial_action));
                let retry_cell = UiRef::new(RefCell::new(None));
                let mut button_delegate = AboutTextButton::new(
                    self.nav.clone(),
                    action_cell.clone(),
                    retry_cell.clone(),
                    is_title,
                );
                let Some(button) = label_button_create(
                    Some(&mut button_delegate),
                    Some(&CefString::from(text.as_str())),
                ) else { return };
                button.set_font_list(Some(&CefString::from(font)));
                button.set_horizontal_alignment(HorizontalAlignment::LEFT);
                if url.is_none() {
                    button.set_focusable(0);
                    button.set_enabled(0);
                } else {
                    button.set_focusable(1);
                    button.set_ink_drop_enabled(1);
                }
                if is_title && let Some(mut image) = image_create() {
                    image.add_png(1.0, Some(include_bytes!("../assets/chrominimum-32.png")));
                    image.add_png(2.0, Some(include_bytes!("../assets/chrominimum-64.png")));
                    button.set_image(ButtonState::NORMAL, Some(&mut image));
                    button.set_image(ButtonState::DISABLED, Some(&mut image));
                }
                button.set_accessible_name(Some(&CefString::from(text.as_str())));
                let mut view = View::from(&button);
                panel.add_child_view(Some(&mut view));
                view.set_background_color(pal.bg_toolbar);
                let color = if url.is_some() {
                    pal.accent
                } else if is_title {
                    pal.fg_primary
                } else {
                    pal.fg_secondary
                };
                button.set_text_color(ButtonState::NORMAL, color);
                button.set_text_color(ButtonState::DISABLED, color);
                button.set_text_color(ButtonState::HOVERED, pal.fg_primary);
                button.set_text_color(ButtonState::PRESSED, pal.fg_primary);
                if is_update {
                    update_slot = Some(AboutUpdateSlot {
                        button,
                        action: action_cell,
                        retry: retry_cell,
                    });
                }
            }
            let mut panel_view = View::from(&panel);
            window.add_child_view(Some(&mut panel_view));
            window_layout.set_flex_for_view(Some(&mut panel_view), 1);
            panel_view.set_background_color(pal.bg_toolbar);
            set_window_icons(window);
            window.set_accelerator(ABOUT_ESC_ID, 27, 0, 0, 0, 1);
            window.set_title(Some(&CefString::from(i18n::t(
                "О программе — ChroMinimum",
                "About — ChroMinimum",
            ))));
            window.center_window(Some(&Size { width: theme::ABOUT_WINDOW_WIDTH, height: theme::ABOUT_WINDOW_HEIGHT }));
            window.show();
            window.layout();
            // Center the actual outer frame, including native decorations.
            if let Some(display) = window.display() {
                let work = display.work_area();
                let bounds = window.bounds();
                window.set_position(Some(&Point {
                    x: work.x + (work.width - bounds.width) / 2,
                    y: work.y + (work.height - bounds.height) / 2,
                }));
            }
            window.activate();
            smoke_event("about_window_opened");
            if let Some(slot) = update_slot {
                let ctx = AboutUpdateCtx {
                    button: slot.button,
                    action: slot.action,
                    window: window.clone(),
                    panel,
                    active_check: self.active_check.clone(),
                    alive: self.alive.clone(),
                };
                *slot.retry.borrow_mut() = Some(ctx.clone());
                start_about_update_check(ctx);
            }
        }
        fn on_key_event(&self, window: Option<&mut Window>, event: Option<&KeyEvent>) -> i32 {
            if let Some(e) = event
                && e.type_ == KeyEventType::RAWKEYDOWN
                && e.windows_key_code == 27
            {
                if let Some(window) = window {
                    window.close();
                }
                return 1;
            }
            0
        }
        fn on_accelerator(&self, window: Option<&mut Window>, command_id: i32) -> i32 {
            if command_id == ABOUT_ESC_ID {
                if let Some(window) = window {
                    window.close();
                }
                return 1;
            }
            0
        }
        fn can_close(&self, _window: Option<&mut Window>) -> i32 { 1 }
        fn on_window_destroyed(&self, _window: Option<&mut Window>) {
            self.alive.set(false);
            if let Some(mut check) = self.active_check.borrow_mut().take() {
                check.cancel();
            }
            ABOUT_WINDOW.with_borrow_mut(|slot| {
                slot.take();
            });
        }
    }
}

// Test-only evidence, using a disposable profile; normal browsing writes no URL
// or document contents here. Failure to write is visible to the smoke runner.
fn smoke_event(event: &str) {
    if let Some(path) = SMOKE_LOG.get()
        && let Ok(mut file) = std::fs::OpenOptions::new().append(true).open(path)
    {
        let _ = writeln!(file, "{event}");
    }
}

/// Startup stage marks before the smoke log exists; `None` once flushed.
static STARTUP_MARKS: Mutex<Option<Vec<(&'static str, u128)>>> = Mutex::new(Some(Vec::new()));

fn unix_micros() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |time| time.as_micros())
}

/// Test-only startup timing: wall-clock microseconds, so a harness can line
/// marks up across the launcher, core and its own clock. Kept in memory and
/// written only to a smoke run's log; ordinary launches drop them unwritten.
fn startup_mark(stage: &'static str) {
    startup_mark_at(stage, unix_micros());
}

fn startup_mark_at(stage: &'static str, time: u128) {
    if SMOKE_LOG.get().is_some() {
        smoke_event(&format!("startup; stage={stage}; t_us={time}"));
    } else if let Ok(mut marks) = STARTUP_MARKS.lock()
        && let Some(marks) = marks.as_mut()
    {
        marks.push((stage, time));
    }
}

/// Write (smoke) or drop the early marks; later marks go straight to the log.
fn flush_startup_marks() {
    let marks = STARTUP_MARKS
        .lock()
        .ok()
        .and_then(|mut marks| marks.take())
        .unwrap_or_default();
    if SMOKE_LOG.get().is_none() {
        return;
    }
    // The smoke launcher passes its own marks: `name=micros` pairs.
    if let Ok(launcher) = std::env::var("CHROMINIMUM_TEST_LAUNCH_MARKS") {
        for (name, time) in launcher.split(',').filter_map(|pair| pair.split_once('=')) {
            if let (Some(name), Ok(time)) = (
                ["launcher_start", "launcher_selected", "launcher_spawn"]
                    .into_iter()
                    .find(|known| *known == name),
                time.parse(),
            ) {
                startup_mark_at(name, time);
            }
        }
    }
    for (stage, time) in marks {
        startup_mark_at(stage, time);
    }
}

#[cfg(target_os = "windows")]
fn process_created_micros() -> Option<u128> {
    use windows_sys::Win32::{
        Foundation::FILETIME,
        System::Threading::{GetCurrentProcess, GetProcessTimes},
    };
    let zero = FILETIME {
        dwLowDateTime: 0,
        dwHighDateTime: 0,
    };
    let (mut created, mut exited, mut kernel, mut user) = (zero, zero, zero, zero);
    // SAFETY: the pseudo-handle is always valid; the out-pointers are locals.
    if unsafe {
        GetProcessTimes(
            GetCurrentProcess(),
            &mut created,
            &mut exited,
            &mut kernel,
            &mut user,
        )
    } == 0
    {
        return None;
    }
    // FILETIME counts 100 ns from 1601; Unix time starts 11644473600 s later.
    let ticks = (u128::from(created.dwHighDateTime) << 32) | u128::from(created.dwLowDateTime);
    ticks.checked_sub(116_444_736_000_000_000).map(|t| t / 10)
}

// The CEF-supplied bootstrap initializes the Windows sandbox before loading this
// DLL. Do not replace this entry point with an ordinary executable/no_sandbox.
#[unsafe(no_mangle)]
#[cfg(target_os = "windows")]
unsafe extern "C" fn RunWinMain(
    instance: sys::HINSTANCE,
    _command_line: *const u8,
    _command_show: i32,
    sandbox_info: *mut u8,
    version_info: *mut std::ffi::c_void,
) -> i32 {
    unsafe extern "C" {
        fn cm_load_engine(info: *mut std::ffi::c_void, managed: bool) -> i32;
    }
    startup_mark("core_dll_entry");
    if let Some(created) = process_created_micros() {
        startup_mark_at("core_process_created", created);
    }
    if unsafe { cm_load_engine(version_info, false) } != 1 {
        return 1;
    }
    startup_mark("engine_loaded");
    // Never unwind a Rust panic across the bootstrap's C ABI boundary.
    std::panic::catch_unwind(|| run(args::Args::from(MainArgs { instance }), sandbox_info))
        .unwrap_or(1)
}

#[cfg(not(target_os = "windows"))]
pub fn main_process() -> i32 {
    #[cfg(target_os = "macos")]
    let _loader = {
        let loader = library_loader::LibraryLoader::new(
            &std::env::current_exe().expect("executable"),
            false,
        );
        assert!(loader.load(), "Cannot load bundled CEF framework");
        mac::setup();
        loader
    };
    run(args::Args::new(), std::ptr::null_mut())
}

fn run(args: args::Args, sandbox_info: *mut u8) -> i32 {
    let api = api_hash(sys::CEF_API_VERSION_LAST, 0);
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        // The versioned CEF C API is shared by the client SDK and the engine.
        // Re-check this pin when changing cef-rs or the wrapper headers.
        const _: () = assert!(sys::CEF_API_VERSION_LAST == 15400);
        if api.is_null()
            || unsafe { std::ffi::CStr::from_ptr(api) }
                != c"726dc73763db22edb289e41af2421a232617f7f4"
        {
            return 1;
        }
    }
    #[cfg(unix)]
    {
        const _: () = assert!(sys::CEF_API_VERSION_LAST == 15400);
        #[cfg(target_os = "linux")]
        let expected = c"5c8344ae7d7f6421bc801401e35d4dbf6d38e101";
        #[cfg(target_os = "macos")]
        let expected = c"e5cd28047fc1f8bbb972e54692fc665040c7f034";
        if api.is_null() || unsafe { std::ffi::CStr::from_ptr(api) } != expected {
            eprintln!("Incompatible CEF API 15400");
            return 1;
        }
    }
    #[cfg(all(target_os = "windows", not(target_arch = "x86_64")))]
    if api.is_null() {
        return 1;
    }
    let Some(command) = args.as_cmd_line() else {
        return 1;
    };
    let mut child_app = subprocess_app();
    let child_exit = execute_process(
        Some(args.as_main_args()),
        Some(&mut child_app),
        sandbox_info,
    );
    if child_exit >= 0 {
        return child_exit;
    }
    startup_mark("browser_process");
    #[cfg(target_os = "windows")]
    if !network_sandbox::supported() {
        eprintln!("ChroMinimum requires native Windows x64 build 19041+ for the network sandbox");
        return 1;
    }
    #[cfg(target_os = "windows")]
    dll_warmup::start();
    #[cfg(target_os = "windows")]
    let _runtime_lease = match core_updates::runtime_lease() {
        Ok(lease) => lease,
        Err(_) => return 1,
    };

    #[cfg(target_os = "windows")]
    let Some(directory) = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(PathBuf::from))
    else {
        return 1;
    };
    let smoke = command.has_switch(Some(&CefString::from("smoke-test"))) != 0;
    // Direct smoke override only; a managed component selection takes precedence.
    let test_locale = if smoke {
        CefString::from(&command.switch_value(Some(&CefString::from("test-cef-locale"))))
            .to_string()
    } else {
        String::new()
    };
    if !test_locale.is_empty() && !matches!(test_locale.as_str(), "en-US" | "ru") {
        return 1;
    }
    let component_locale = if std::env::var_os("CHROMINIMUM_COMPONENT_ID").is_some() {
        match std::env::var("CHROMINIMUM_COMPONENT_LOCALE") {
            Ok(locale) if matches!(locale.as_str(), "en-US" | "ru") => locale,
            _ => return 1,
        }
    } else {
        String::new()
    };
    let install_locale = std::env::var("CHROMINIMUM_INSTALL_LOCALE").unwrap_or_default();
    if !install_locale.is_empty() && !matches!(install_locale.as_str(), "en-US" | "ru") {
        return 1;
    }
    let directory = std::env::var_os("CHROMINIMUM_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            #[cfg(target_os = "windows")]
            {
                directory
            }
            #[cfg(target_os = "macos")]
            {
                PathBuf::from(std::env::var_os("HOME").expect("HOME"))
                    .join("Library/Application Support/ChroMinimum")
            }
            #[cfg(target_os = "linux")]
            {
                std::env::var_os("XDG_DATA_HOME")
                    .map(PathBuf::from)
                    .unwrap_or_else(|| {
                        PathBuf::from(std::env::var_os("HOME").expect("HOME")).join(".local/share")
                    })
                    .join("chrominimum")
            }
        });
    if std::fs::create_dir_all(&directory).is_err() {
        return 1;
    }
    if !smoke {
        let _ = WINDOW_SIZE_PATH.set(directory.join("window-size"));
    }
    startup::configure(directory.clone());
    let shell_settings = startup::load_settings();
    let available_locales = i18n::installed_locales();
    let active_lang = i18n::resolve_locale(
        (!component_locale.is_empty()).then_some(component_locale.as_str()),
        (!test_locale.is_empty()).then_some(test_locale.as_str()),
        shell_settings.ui_locale,
        (!install_locale.is_empty()).then_some(install_locale.as_str()),
        i18n::system_prefers_russian(),
        &available_locales,
    );
    i18n::init(active_lang);
    let locale = active_lang.cef_code();
    if smoke {
        let path = directory.join("smoke.log");
        if std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .and_then(|mut file| file.write_all(b"starting; sandbox_requested=true\n"))
            .is_err()
        {
            return 1;
        }
        let _ = SMOKE_LOG.set(path);
        if !component_locale.is_empty() {
            smoke_event(&format!("component_locale={component_locale}"));
        }
        if !test_locale.is_empty() {
            smoke_event(&format!("test_cef_locale={test_locale}"));
        }
        if !install_locale.is_empty() {
            smoke_event(&format!("installed_locale={install_locale}"));
        }
        smoke_event(&format!(
            "ui_locale_active={}; ui_locale_pref={}",
            active_lang.cef_code(),
            shell_settings.ui_locale.as_str()
        ));
        flush_startup_marks();
        {
            // Stable CEF C API (15101+); not exposed by this cef-rs revision.
            unsafe extern "C" {
                fn cef_version_full() -> *const std::ffi::c_char;
            }
            let version = unsafe { cef_version_full() };
            if !version.is_null() {
                smoke_event(&format!(
                    "engine_version={}",
                    unsafe { std::ffi::CStr::from_ptr(version) }.to_string_lossy()
                ));
            }
        }
    }
    if !smoke {
        flush_startup_marks();
    }
    let profile = directory.join(if smoke { "profile-smoke" } else { "profile" });
    if std::fs::create_dir_all(&profile).is_err() {
        return 1;
    }
    let profile = profile.to_string_lossy();
    let log = directory.join("cef.log");
    let settings = Settings {
        no_sandbox: 0,
        background_color: 0xFFFFFFFF,
        command_line_args_disabled: 1,
        // Initial wait after a V8 memory-reduction signal, not a recurring GC.
        javascript_flags: CefString::from("--gc-memory-reducer-start-delay-ms=5000"),
        chrome_app_icon_id: 1,
        locale: CefString::from(locale),
        root_cache_path: CefString::from(profile.as_ref()),
        cache_path: CefString::from(profile.as_ref()),
        log_file: CefString::from(log.to_string_lossy().as_ref()),
        ..Default::default()
    };
    let initial_url =
        CefString::from(&command.switch_value(Some(&CefString::from("url")))).to_string();
    let net_log = if smoke && command.has_switch(Some(&CefString::from("test-net-log"))) != 0 {
        directory.join("netlog.json").to_string_lossy().into_owned()
    } else {
        String::new()
    };
    let trace_log =
        if smoke && command.has_switch(Some(&CefString::from("test-startup-trace"))) != 0 {
            directory
                .join("startup-trace.json")
                .to_string_lossy()
                .into_owned()
        } else {
            String::new()
        };
    let mut app = BrowserApp::new(initial_url, smoke, net_log, trace_log, profile.into_owned());
    #[cfg(target_os = "windows")]
    core_updates::configure(directory.clone());
    startup_mark("cef_initialize_start");
    if initialize(
        Some(args.as_main_args()),
        Some(&settings),
        Some(&mut app),
        sandbox_info,
    ) != 1
    {
        let code = get_exit_code();
        return if code == sys::cef_resultcode_t::CEF_RESULT_CODE_NORMAL_EXIT_PROCESS_NOTIFIED as i32
        {
            0
        } else if code == 0 {
            1
        } else {
            code
        };
    }
    startup_mark("cef_initialize_done");
    run_message_loop();
    local_protection::shutdown();
    protection_privacy::shutdown();
    toolbar_style::clear_images();
    connection_security::clear_images();
    clear_address_cap_images();
    tabs::clear_images();
    shutdown();
    smoke_event("shutdown_complete");
    0
}

wrap_app! {
    struct BrowserApp { url: String, smoke: bool, net_log: String, trace_log: String, profile: String }
    impl App {
        fn on_before_command_line_processing(&self, process_type: Option<&CefString>, command: Option<&mut CommandLine>) {
            if self.smoke && std::env::args().any(|arg| arg == "--test-signin-log")
                && let Some(command) = command.as_ref() {
                command.append_switch_with_value(Some(&CefString::from("vmodule")), Some(&CefString::from("account_reconcilor=2,gaia_auth_fetcher=2,identity_manager=2,gaia_cookie_manager_service=2,sync_session_durations_metrics_recorder=2")));
            }
            if let Some(command) = command.as_ref() {
                browser_features::apply(command);
                #[cfg(all(target_os = "windows", feature = "display-lab"))]
                if self.smoke && display_probe::enabled() {
                    display_probe::configure(command);
                }
            }
            if self.smoke && std::env::args().any(|arg| arg == "--test-cdp")
                && let Some(command) = command.as_ref() {
                command.append_switch_with_value(Some(&CefString::from("remote-debugging-port")), Some(&CefString::from("0")));
                command.append_switch_with_value(Some(&CefString::from("remote-debugging-address")), Some(&CefString::from("127.0.0.1")));
                // Only the isolated extension test may override the native UI scale.
                if std::env::args().any(|arg| arg == "--test-menu")
                    && let Some(scale) = std::env::args().find_map(|arg| match arg.as_str() {
                        "--test-ui-scale=125" => Some("1.25"),
                        "--test-ui-scale=150" => Some("1.5"),
                        "--test-ui-scale=200" => Some("2"),
                        _ => None,
                    }) {
                    command.append_switch_with_value(Some(&CefString::from("force-device-scale-factor")), Some(&CefString::from(scale)));
                }
                // A public-looking name served by the local HTTP-only fixture,
                // to exercise the typed HTTPS→HTTP retry without the network.
                if std::env::args().any(|arg| arg == "--test-address-input") {
                    command.append_switch_with_value(Some(&CefString::from("host-resolver-rules")), Some(&CefString::from("MAP fallback.example 127.0.0.1")));
                }
                // Isolated media experiment only; ordinary launches keep the
                // default decoder order. CEF propagates features to children.
                if std::env::args().any(|arg| arg == "--test-platform-aac") {
                    let enabled = CefString::from(&command.switch_value(Some(&CefString::from("enable-features")))).to_string();
                    let enabled = if enabled.is_empty() { "ChroMinimumPlatformAudioFirst".to_owned() } else { format!("{enabled},ChroMinimumPlatformAudioFirst") };
                    command.append_switch_with_value(Some(&CefString::from("enable-features")), Some(&CefString::from(enabled.as_str())));
                }
            }
            // CEF removes application arguments with command_line_args_disabled.
            // Restore our parsed target for ProcessSingleton's relaunch IPC.
            if process_type.is_none_or(|kind| kind.to_string().is_empty())
                && let Some(command) = command.as_ref() {
                // 0046 checks this exact CEF cache path against the actual
                // Default profile. Smoke runs keep their own explicit opt-in.
                if cfg!(target_os = "windows") && !self.smoke {
                    command.append_switch_with_value(Some(&CefString::from("cm-extensions-profile")), Some(&CefString::from(self.profile.as_str())));
                }
                // Only the browser selects children for automatic stack sampling.
                // Explicit DevTools profiling is independent of this switch.
                command.append_switch(Some(&CefString::from("disable-stack-profiler")));
                if !self.url.is_empty() {
                    command.append_switch_with_value(Some(&CefString::from("url")), Some(&CefString::from(self.url.as_str())));
                }
                // Preserve only the explicit smoke probe opt-in for native
                // download geometry diagnostics; normal launches omit both.
                if self.smoke && std::env::args().any(|arg| arg == "--test-chrome-downloads") {
                    command.append_switch(Some(&CefString::from("smoke-test")));
                    command.append_switch(Some(&CefString::from("test-chrome-downloads")));
                }
                if self.smoke && std::env::args().any(|arg| arg == "--test-native-security-panel") {
                    command.append_switch(Some(&CefString::from("smoke-test")));
                    command.append_switch(Some(&CefString::from("test-native-security-panel")));
                }
                // Chromium 154 ExternalProviderImpl returns before registry and
                // bundled-extension providers. Do not globally disable extensions;
                // do not disable the separate security component updater.
                command.append_switch(Some(&CefString::from("disable-default-apps")));
                // Benchmark only. CEF intentionally removes the original command line.
                if self.smoke && std::env::args().any(|arg| arg == "--test-disable-extensions") {
                    command.append_switch(Some(&CefString::from("disable-extensions")));
                }
                if self.smoke && std::env::var_os("CHROMINIMUM_MV2_LAB_ROOT").is_some() {
                    smoke_event(if command.has_switch(Some(&CefString::from("disable-extensions"))) != 0 {
                        "extensions_switch=disabled"
                    } else {
                        "extensions_switch=enabled"
                    });
                }
            }
            // This variant is explicitly built for the verified system-codec core.
            // Apply in every process, including Chromium relaunch, without test flags.
            #[cfg(all(target_os = "windows", feature = "windows-platform-codecs"))]
            if let Some(command) = command.as_ref() {
                let enabled = CefString::from(&command.switch_value(Some(&CefString::from("enable-features")))).to_string();
                let disabled = CefString::from(&command.switch_value(Some(&CefString::from("disable-features")))).to_string();
                let (enabled, disabled) = platform_codecs::enforce_features(&enabled, &disabled);
                command.remove_switch(Some(&CefString::from("enable-features")));
                command.remove_switch(Some(&CefString::from("disable-features")));
                command.append_switch_with_value(Some(&CefString::from("enable-features")), Some(&CefString::from(enabled.as_str())));
                if !disabled.is_empty() {
                    command.append_switch_with_value(Some(&CefString::from("disable-features")), Some(&CefString::from(disabled.as_str())));
                }
            }
            #[cfg(target_os = "windows")]
            if let Some(command) = command.as_ref() {
                let enable = CefString::from(&command.switch_value(Some(&CefString::from("enable-features")))).to_string();
                let disable = CefString::from(&command.switch_value(Some(&CefString::from("disable-features")))).to_string();
                let (enable, disable) = network_sandbox::enforce_features(&enable, &disable);
                for (name, value) in [("enable-features", enable), ("disable-features", disable)] {
                    command.remove_switch(Some(&CefString::from(name)));
                    if !value.is_empty() { command.append_switch_with_value(Some(&CefString::from(name)), Some(&CefString::from(value.as_str()))); }
                }
            }
            if self.smoke && !self.trace_log.is_empty() && let Some(command) = command.as_ref() {
                    for (name, value) in [
                        ("trace-startup", "net,startup,toplevel,os_crypt,sql,base,disabled-by-default-toplevel.flow"),
                        ("trace-startup-format", "json"),
                        ("trace-startup-duration", "60"),
                        ("trace-startup-file", self.trace_log.as_str()),
                    ] {
                        command.append_switch_with_value(Some(&CefString::from(name)), Some(&CefString::from(value)));
                    }
            }
            if self.smoke && !self.net_log.is_empty() && let Some(command) = command {
                    command.append_switch_with_value(Some(&CefString::from("log-net-log")), Some(&CefString::from(self.net_log.as_str())));
            }
        }
        fn on_register_custom_schemes(&self, registrar: Option<&mut SchemeRegistrar>) {
            settings_page::register_scheme(registrar);
        }
        fn browser_process_handler(&self) -> Option<BrowserProcessHandler> {
            Some(ProcessHandler::new(self.url.clone(), self.smoke))
        }
    }
}

// Child processes get only the custom scheme, which CEF requires in every
// process: no command-line changes and no handlers there (D046).
wrap_app! {
    struct SchemeApp;
    impl App {
        fn on_register_custom_schemes(&self, registrar: Option<&mut SchemeRegistrar>) {
            settings_page::register_scheme(registrar);
        }
    }
}

/// The App passed to `execute_process` in child processes (macOS helper).
pub fn subprocess_app() -> App {
    SchemeApp::new()
}

wrap_browser_process_handler! {
    struct ProcessHandler { url: String, smoke: bool }
    impl BrowserProcessHandler {
        fn on_before_child_process_launch(&self, _command: Option<&mut CommandLine>) {
            #[cfg(target_os = "windows")]
            if let Some(command) = _command {
                let subtype = CefString::from(&command.switch_value(Some(&CefString::from("utility-sub-type")))).to_string();
                let sandbox = CefString::from(&command.switch_value(Some(&CefString::from("service-sandbox-type")))).to_string();
                if network_sandbox::refuse_network_launch(&subtype, &sandbox) {
                    smoke_event("network_sandbox_refused");
                    eprintln!("Refusing unsandboxed network service; check installation read/execute permissions");
                    // Chromium retries unsandboxed after a failed sandbox launch. Stop
                    // before that child can be spawned; never unwind across this callback.
                    network_sandbox::terminate_refused_network();
                }
            }
        }
        fn on_context_initialized(&self) {
            startup_mark("context_initialized");
            if !protection_privacy::install() { smoke_event("local_protection_pref_conflict"); }
            local_protection::initialize();
            if !settings_page::register_handler() { smoke_event("settings_scheme_handler_failed"); }
            open_initial_window(&self.url, self.smoke);
        }
        fn on_already_running_app_relaunch(&self, command: Option<&mut CommandLine>, _current_directory: Option<&CefString>) -> i32 {
            let url = command.map(|c| CefString::from(&c.switch_value(Some(&CefString::from("url")))).to_string())
                .filter(|s| !s.is_empty()).unwrap_or_else(|| "about:blank".into());
            smoke_event("app_relaunch_received");
            if tabs::open_in_existing_window(&url) {
                smoke_event("app_relaunch_tab");
            } else {
                open_window(&url, self.smoke);
            }
            1
        }
    }
}

thread_local! {
    /// Allowed popups awaiting their window: (opener browser id, popup id,
    /// frame), from OnBeforePopup until OnPopupBrowserViewCreated (or
    /// OnBeforePopupAborted). One opener creates its popups in request order;
    /// the pinned CEF calls OnPopupBrowserViewCreated before OnAfterCreated.
    static POPUP_BOUNDS: RefCell<Vec<(i32, i32, Rect)>> = const { RefCell::new(Vec::new()) };
}

/// A `width`×`height` rectangle at (`x`, `y`), moved and shrunk into `area`.
fn inside(area: &Rect, x: i32, y: i32, width: i32, height: i32) -> Rect {
    let width = width.min(area.width);
    let height = height.min(area.height);
    Rect {
        x: x.clamp(area.x, area.x + area.width - width),
        y: y.clamp(area.y, area.y + area.height - height),
        width,
        height,
    }
}

fn work_area(near: &Rect) -> Rect {
    display_get_matching_bounds(Some(near), 0)
        .map(|display| display.work_area())
        .filter(|area| area.width > 0 && area.height > 0)
        .unwrap_or_else(|| near.clone())
}

// A work area rounded to the nearest DIP can grow by a physical pixel
// on the way back (1024 px at 150% becomes 683 DIP, then 1025 px).
#[cfg(target_os = "windows")]
fn primary_area_in_dip(px: &windows_sys::Win32::Foundation::RECT, scale: f64) -> Option<Rect> {
    if !scale.is_finite() || scale <= 0.0 {
        return None;
    }
    let x = (f64::from(px.left) / scale).ceil() as i32;
    let y = (f64::from(px.top) / scale).ceil() as i32;
    let width = ((f64::from(px.right) / scale).floor() as i32).checked_sub(x)?;
    let height = ((f64::from(px.bottom) / scale).floor() as i32).checked_sub(y)?;
    (width > 0 && height > 0).then_some(Rect {
        x,
        y,
        width,
        height,
    })
}

fn first_window_bounds(size: Size) -> Rect {
    let requested = Rect {
        x: 0,
        y: 0,
        width: size.width,
        height: size.height,
    };
    #[cfg(target_os = "windows")]
    if let Some(display) = display_get_primary() {
        use windows_sys::Win32::UI::WindowsAndMessaging::{SPI_GETWORKAREA, SystemParametersInfoW};
        let scale = f64::from(display.device_scale_factor());
        let area = display.work_area();
        if scale.fract() != 0.0 && (size.width >= area.width || size.height >= area.height) {
            let mut px = windows_sys::Win32::Foundation::RECT::default();
            // SPI_GETWORKAREA writes one RECT for the primary monitor.
            if unsafe {
                SystemParametersInfoW(SPI_GETWORKAREA, 0, std::ptr::from_mut(&mut px).cast(), 0)
            } != 0
                && let Some(area) = primary_area_in_dip(&px, scale)
            {
                return inside(&area, 0, 0, size.width, size.height);
            }
        }
    }
    requested
}

#[cfg(all(test, target_os = "windows"))]
#[test]
fn primary_work_area_rounds_inward_at_fractional_scale() {
    use windows_sys::Win32::Foundation::RECT;
    let mut px = RECT {
        left: 0,
        top: 0,
        right: 1024,
        bottom: 708,
    };
    let area = primary_area_in_dip(&px, 1.5).unwrap();
    assert_eq!((area.width, area.height), (682, 472));
    px.right = 1920;
    px.bottom = 1140;
    let area = primary_area_in_dip(&px, 1.5).unwrap();
    assert_eq!((area.width, area.height), (1280, 760));
    px.left = 42;
    let area = primary_area_in_dip(&px, 1.25).unwrap();
    assert_eq!((area.x, area.width), (34, 1502));
    assert!(primary_area_in_dip(&px, 0.0).is_none());
}

/// Frame for a script popup: the requested size kept on screen, centred on
/// the opener unless the page asked for a position.
fn popup_bounds(opener: Option<&mut Browser>, features: Option<&PopupFeatures>) -> Rect {
    let parent = browser_view_get_for_browser(opener)
        .and_then(|view| view.window())
        .map(|window| window.bounds())
        .unwrap_or(Rect {
            x: 0,
            y: 0,
            width: 1100,
            height: 760,
        });
    let pick = |set: i32, value: i32, default: i32| if set != 0 { value } else { default };
    let f = features.cloned().unwrap_or_default();
    let width = pick(f.width_set, f.width, 500).max(250);
    let height = pick(f.height_set, f.height, 600).max(200);
    let x = pick(f.x_set, f.x, parent.x + (parent.width - width) / 2);
    let y = pick(f.y_set, f.y, parent.y + (parent.height - height) / 2);
    inside(&work_area(&parent), x, y, width, height)
}

fn open_initial_window(cli_url: &str, smoke: bool) {
    let plan = startup::resolve_launch(cli_url);
    let nav = UiRef::new(RefCell::new(Navigation::default()));
    {
        let mut state = nav.borrow_mut();
        state.tracks_session = plan.tracks_session;
        state.pending_session_before = plan.before;
        state.pending_session_after = plan.after;
        state.pending_session_active_pinned = plan.active_pinned;
    }
    open_window_with_nav(&plan.active_url, smoke, None, false, nav);
}

// Reuse the native single-page window for explicit shell relaunches.
fn open_window(url: &str, smoke: bool) {
    open_window_from(url, smoke, None, false);
}

/// A full window for a link the user asked to open aside (middle click,
/// Ctrl/Shift+click). `background` keeps the opener in front.
fn open_window_from(url: &str, smoke: bool, opener: Option<Window>, background: bool) {
    let nav = UiRef::new(RefCell::new(Navigation::default()));
    open_window_with_nav(url, smoke, opener, background, nav);
}

fn open_window_with_nav(
    url: &str,
    smoke: bool,
    opener: Option<Window>,
    background: bool,
    nav: Nav,
) {
    {
        let mut state = nav.borrow_mut();
        state.exercise_navigation = smoke && url.ends_with("/smoke.html");
        state.start_blank = url == "about:blank";
    }
    let mut client = BrowserClient::new(smoke, nav.clone(), nav.borrow().extension_window);
    let mut delegate = PageDelegate::new(nav.clone(), false);
    let mut view = browser_view_create(
        Some(&mut client),
        Some(&CefString::from(url)),
        Some(&BrowserSettings {
            background_color: if url == "about:blank" {
                theme::blank_canvas_color(theme::preferred_dark())
            } else {
                0xFFFFFFFF
            },
            ..Default::default()
        }),
        None,
        None,
        Some(&mut delegate),
    );
    let mut window_delegate = AppWindow::new(RefCell::new(view.take()), nav, opener, background);
    window_create_top_level(Some(&mut window_delegate));
}

fn capture_closing_session(nav: &Nav) {
    let mut state = nav.borrow_mut();
    if !state.tracks_session
        || state.settings
        || state.session_saved
        || state.closing_session.is_some()
    {
        return;
    }
    state.closing_session = Some(tabs::snapshot_session_locked(&state));
}

fn flush_closing_session(nav: &Nav) {
    let session = {
        let mut state = nav.borrow_mut();
        if !state.tracks_session || state.settings || state.session_saved {
            return;
        }
        state.session_saved = true;
        state
            .closing_session
            .take()
            .unwrap_or_else(|| tabs::snapshot_session_locked(&state))
    };
    startup::save_session(&session);
}

const SETTINGS_WINDOW_SIZE: Size = Size {
    width: 860,
    height: 680,
};

const DOWNLOADS_URL: &str = "chrome://downloads/";
const EXTENSIONS_URL: &str = "chrome://extensions/";

fn show_extensions(nav: &Nav) {
    if !tabs::show_exact_page(nav, EXTENSIONS_URL) {
        let mut task = OpenAside::new(EXTENSIONS_URL.to_owned(), None, false);
        post_task(ThreadId::UI, Some(&mut task));
    }
}

fn show_downloads(nav: &Nav) {
    if !tabs::show_page(nav, DOWNLOADS_URL) {
        navigate(nav, DOWNLOADS_URL);
    }
}

wrap_task! {
    struct ShowDownloadsTab { nav: Nav }
    impl Task {
        fn execute(&self) { tabs::show_page(&self.nav, DOWNLOADS_URL); }
    }
}

/// Shell settings: the engine's own section (D052), else the single settings
/// window (D046); asking again brings that window to the front.
fn show_settings_window(nav: Option<&Nav>) {
    // Engines with patch 0019 hold the shell settings as a section of
    // chrome://settings (D052): a tab of this window, else its own window.
    if settings_page::engine_has_section(cef_version()) {
        if nav.is_some_and(|n| tabs::show_page(n, settings_page::SECTION_URL)) {
            smoke_event("settings_section_tab");
        } else {
            smoke_event("settings_section_window");
            let mut task = OpenAside::new(settings_page::SECTION_URL.to_owned(), None, false);
            post_task(ThreadId::UI, Some(&mut task));
        }
        return;
    }
    if let Some(mut browser) = settings_page::browser() {
        if let Some(window) =
            browser_view_get_for_browser(Some(&mut browser)).and_then(|v| v.window())
        {
            if window.is_minimized() != 0 {
                window.restore();
            }
            window.activate();
        }
        smoke_event("settings_window_activated");
        return;
    }
    if !settings_page::begin_open() {
        return;
    }
    let nav = UiRef::new(RefCell::new(Navigation {
        settings: true,
        ..Default::default()
    }));
    let mut client = BrowserClient::new(SMOKE_LOG.get().is_some(), nav.clone(), false);
    let mut delegate = PageDelegate::new(nav.clone(), false);
    // Blank first: the page loads from OnAfterCreated, once the scheme
    // handler knows this browser's identifier.
    let view = browser_view_create(
        Some(&mut client),
        Some(&CefString::from("")),
        Some(&BrowserSettings {
            background_color: 0xFFFFFFFF,
            ..Default::default()
        }),
        None,
        None,
        Some(&mut delegate),
    );
    if view.is_none() {
        settings_page::open_failed();
        return;
    }
    let mut window_delegate = AppWindow::new(RefCell::new(view), nav, None, false);
    window_create_top_level(Some(&mut window_delegate));
}

wrap_browser_view_delegate! {
    struct PageDelegate { nav: Nav, popup: bool }
    impl ViewDelegate {
        fn on_theme_changed(&self, view: Option<&mut View>) {
            // Keep popups and real pages on a white fallback canvas; only
            // browser about:blank adapts to the dark/light shell theme.
            let Some(view) = view else { return };
            if self.popup {
                view.set_background_color(0xFFFFFFFF);
                return;
            }
            let browser = view.as_browser_view().and_then(|bv| bv.browser());
            if let Some(browser) = browser.as_ref() {
                sync_blank_canvas(&self.nav, Some(browser));
            } else {
                let blank = self.nav.borrow().start_blank;
                view.set_background_color(if blank {
                    theme::blank_canvas_color(nav_prefers_dark(&self.nav, None))
                } else {
                    0xFFFFFFFF
                });
            }
        }
        fn on_window_changed(&self, view: Option<&mut View>, added: i32) {
            // Chrome creates the popup's location bar only after the
            // BrowserView joins a window; put it above the page.
            if !self.popup || added == 0 { return; }
            let Some(view) = view else { return };
            let (Some(page), Some(window)) = (view.as_browser_view(), view.window()) else { return };
            match page.chrome_toolbar() {
                Some(mut toolbar) => {
                    window.add_child_view_at(Some(&mut toolbar), 0);
                    window.layout();
                    smoke_event("popup_location_bar");
                }
                None => smoke_event("popup_location_bar_missing"),
            }
        }
    }
    impl BrowserViewDelegate {
        fn on_browser_destroyed(&self, view: Option<&mut BrowserView>, _browser: Option<&mut Browser>) {
            // Return Chrome's location bar to Chrome before the window goes.
            if !self.popup { return; }
            let Some(view) = view else { return };
            if let (Some(mut toolbar), Some(window)) = (view.chrome_toolbar(), view.window()) {
                window.remove_child_view(Some(&mut toolbar));
                smoke_event("popup_location_bar_removed");
            }
        }
        fn browser_runtime_style(&self) -> RuntimeStyle { RuntimeStyle::CHROME }
        fn chrome_toolbar_type(&self, _view: Option<&mut BrowserView>) -> ChromeToolbarType {
            // A popup has no shell toolbar; Chrome's location bar shows its
            // origin and security state, as in Chrome's own popup windows.
            if self.popup { ChromeToolbarType::LOCATION } else { ChromeToolbarType::NONE }
        }
        fn delegate_for_popup_browser_view(&self, _view: Option<&mut BrowserView>, _settings: Option<&BrowserSettings>, _client: Option<&mut Client>, is_devtools: i32) -> Option<BrowserViewDelegate> {
            (is_devtools == 0).then(|| PageDelegate::new(self.nav.clone(), true))
        }
        fn on_popup_browser_view_created(&self, view: Option<&mut BrowserView>, popup: Option<&mut BrowserView>, is_devtools: i32) -> i32 {
            let Some(popup) = popup.filter(|_| is_devtools == 0) else { return 0 };
            let Some(opener) = view.and_then(|v| v.browser()).map(|b| b.identifier()) else { return 0 };
            let bounds = POPUP_BOUNDS.with_borrow_mut(|pending| {
                pending.iter().position(|(id, _, _)| *id == opener).map(|i| pending.remove(i).2)
            });
            // Unknown popup: let CEF create its default window.
            let Some(bounds) = bounds else { smoke_event("popup_view_without_bounds"); return 0 };
            let mut window = PopupWindow::new(RefCell::new(Some(popup.clone())), bounds);
            window_create_top_level(Some(&mut window));
            1
        }
    }
}

fn set_window_icons(window: &Window) {
    if let Some(mut icon) = image_create() {
        // CEF requires exactly 16 logical pixels for the title-bar icon.
        icon.add_png(1.0, Some(include_bytes!("../assets/chrominimum-16.png")));
        icon.add_png(2.0, Some(include_bytes!("../assets/chrominimum-32.png")));
        window.set_window_icon(Some(&mut icon));
        if let Some(mut app_icon) = image_create() {
            app_icon.add_png(1.0, Some(include_bytes!("../assets/chrominimum-32.png")));
            app_icon.add_png(8.0, Some(include_bytes!("../assets/chrominimum.png")));
            window.set_window_app_icon(Some(&mut app_icon));
        }
    }
}

// Window of a script popup (sign-in, payment confirmation): keeps
// window.opener, closes with window.close() and never saves its size.
wrap_window_delegate! {
    struct PopupWindow { page: RefCell<Option<BrowserView>>, bounds: Rect }
    impl ViewDelegate {
        fn preferred_size(&self, _view: Option<&mut View>) -> Size {
            Size { width: self.bounds.width, height: self.bounds.height }
        }
        fn minimum_size(&self, _view: Option<&mut View>) -> Size { Size { width: 200, height: 150 } }
    }
    impl PanelDelegate {}
    impl WindowDelegate {
        fn initial_bounds(&self, _window: Option<&mut Window>) -> Rect { self.bounds.clone() }
        fn with_standard_window_buttons(&self, _window: Option<&mut Window>) -> i32 { 1 }
        fn can_resize(&self, _window: Option<&mut Window>) -> i32 { 1 }
        fn can_maximize(&self, _window: Option<&mut Window>) -> i32 { 1 }
        fn can_minimize(&self, _window: Option<&mut Window>) -> i32 { 1 }
        fn on_window_created(&self, window: Option<&mut Window>) {
            let Some(window) = window else { return };
            let Some(page) = self.page.borrow().clone() else { return };
            let layout = window.set_to_box_layout(Some(&BoxLayoutSettings {
                horizontal: 0, cross_axis_alignment: AxisAlignment::STRETCH, ..Default::default()
            }));
            let mut content = View::from(&page);
            window.add_child_view(Some(&mut content));
            if let Some(layout) = layout { layout.set_flex_for_view(Some(&mut content), 1); }
            set_window_icons(window);
            window.set_title(Some(&CefString::from(application_title(None).as_str())));
            window.show();
            window.layout();
            content.request_focus();
            smoke_event(&format!("popup_window_shown; width={}; height={}", self.bounds.width, self.bounds.height));
        }
        fn can_close(&self, _window: Option<&mut Window>) -> i32 {
            let page = self.page.borrow().clone();
            page.and_then(|p| p.browser()).and_then(|b| b.host())
                .map(|host| host.try_close_browser()).unwrap_or(1)
        }
        fn on_window_destroyed(&self, _window: Option<&mut Window>) {
            self.page.borrow_mut().take();
        }
        fn window_runtime_style(&self) -> RuntimeStyle { RuntimeStyle::CHROME }
    }
}

wrap_window_delegate! {
    struct AppWindow { page: RefCell<Option<BrowserView>>, nav: Nav, opener: Option<Window>, background: bool }
    impl ViewDelegate {
        fn preferred_size(&self, _view: Option<&mut View>) -> Size {
            if self.nav.borrow().settings { SETTINGS_WINDOW_SIZE } else { saved_window_size() }
        }
        fn minimum_size(&self, _view: Option<&mut View>) -> Size {
            Size { width: 640, height: 360 }
        }
    }
    impl PanelDelegate {}
    impl WindowDelegate {
        fn initial_bounds(&self, _window: Option<&mut Window>) -> Rect {
            if self.nav.borrow().settings {
                let size = SETTINGS_WINDOW_SIZE;
                let area = display_get_primary().map(|d| d.work_area())
                    .filter(|a| a.width > 0 && a.height > 0)
                    .unwrap_or(Rect { x: 0, y: 0, width: size.width, height: size.height });
                return inside(&area, area.x + (area.width - size.width) / 2, area.y + (area.height - size.height) / 2, size.width, size.height);
            }
            let size = saved_window_size();
            match self.opener.as_ref().filter(|w| w.is_closed() == 0).map(|w| w.bounds()) {
                // Cascade from the opener so the new window does not cover it exactly.
                Some(o) => inside(&work_area(&o), o.x + 32, o.y + 32, size.width, size.height),
                None => first_window_bounds(size),
            }
        }
        fn initial_show_state(&self, _window: Option<&mut Window>) -> ShowState {
            let nav = self.nav.borrow();
            if !nav.settings && !nav.extension_window && saved_window_maximized() { ShowState::MAXIMIZED } else { ShowState::NORMAL }
        }

        fn with_standard_window_buttons(&self, _window: Option<&mut Window>) -> i32 { 1 }
        // cef-rs defaults these bool callbacks to 0, unlike the C++ delegate.
        // Set them explicitly so Windows exposes its normal frame controls.
        fn can_resize(&self, _window: Option<&mut Window>) -> i32 { 1 }
        fn can_maximize(&self, _window: Option<&mut Window>) -> i32 { 1 }
        fn can_minimize(&self, _window: Option<&mut Window>) -> i32 { 1 }
        // The tab strip is the title bar, with its own caption buttons (D055).
        fn is_frameless(&self, _window: Option<&mut Window>) -> i32 {
            (!self.nav.borrow().settings && !tabs_prototype::enabled()).into()
        }
        fn on_window_bounds_changed(&self, window: Option<&mut Window>, _new_bounds: Option<&Rect>) {
            if let Some(window) = window { tabs::window_state_changed(window); }
        }
        fn on_window_fullscreen_transition(&self, window: Option<&mut Window>, is_completed: i32) {
            // Match cefclient: macOS notifies at the beginning and completion;
            // other platforms notify once after the synchronous transition.
            let should_change = if cfg!(target_os = "macos") { is_completed == 0 } else { is_completed != 0 };
            if !should_change { return; }
            let Some(window) = window else { return };
            let fullscreen = window.is_fullscreen() != 0;
            self.nav.borrow_mut().fullscreen = fullscreen;
            tabs::rebuild(&self.nav);
            if let Some(toolbar) = window.view_for_id(NAVIGATION_TOOLBAR_ID) {
                toolbar.set_visible((!fullscreen).into());
                if let Some(divider) = window.view_for_id(TOOLBAR_DIVIDER_ID) {
                    divider.set_visible((!fullscreen).into());
                }
                window.layout();
                smoke_event(if fullscreen { "fullscreen_toolbar_hidden" } else { "fullscreen_toolbar_restored" });
            }
            if fullscreen {
                let page = self.page.borrow().clone();
                if let Some(page) = page { page.request_focus(); }
            }
        }
        fn on_window_created(&self, window: Option<&mut Window>) {
            startup_mark("window_created");
            let Some(window) = window else { return };
            // Clone and release the RefCell borrow before calling into CEF.
            let Some(page) = self.page.borrow().clone() else { return };
            let layout = window.set_to_box_layout(Some(&BoxLayoutSettings {
                horizontal: 0, cross_axis_alignment: AxisAlignment::STRETCH, ..Default::default()
            }));
            let mut content = View::from(&page);
            window.add_child_view(Some(&mut content));
            if let Some(toolbar) = toolbar(&self.nav) {
                let mut toolbar = View::from(&toolbar);
                toolbar.set_id(NAVIGATION_TOOLBAR_ID);
                window.add_child_view_at(Some(&mut toolbar), 0);
                ubo_toolbar::attach(&self.nav, window);
                let mut divider_delegate = ToolbarDivider::new();
                if let Some(divider) = panel_create(Some(&mut divider_delegate)) {
                    let mut divider = View::from(&divider);
                    divider.set_id(TOOLBAR_DIVIDER_ID);
                    window.add_child_view_at(Some(&mut divider), 1);
                }
                smoke_event("toolbar_created");
                startup_mark("toolbar_created");
            } else {
                eprintln!("ChroMinimum: native toolbar creation failed");
            }
            if let Some(layout) = layout { layout.set_flex_for_view(Some(&mut content), 1); }
            set_window_icons(window);
            if window.window_icon().is_some() && window.window_app_icon().is_some() { smoke_event("window_icons_set"); }
            let settings = self.nav.borrow().settings;
            if !settings && !tabs_prototype::enabled() && let Some(strip) = tabs::strip(&self.nav) {
                let mut strip = View::from(&strip);
                window.add_child_view_at(Some(&mut strip), 0);
                self.nav.borrow_mut().tabs_enabled = true;
                tabs::set_selection_accelerators(window);
                tabs::register_window(&self.nav);
                tabs::rebuild(&self.nav);
            }
            if !settings {
                window.set_accelerator(1001, 76, 0, 1, 0, 1);
                window.set_accelerator(1004, 68, 0, 0, 1, 1);
                window.set_accelerator(1005, 117, 0, 0, 0, 1);
                window.set_accelerator(1006, 70, 0, 1, 0, 1);
                window.set_accelerator(1007, 83, 0, 1, 0, 1);
                window.set_accelerator(1008, 79, 0, 1, 0, 1);
                window.set_accelerator(1009, 72, 0, 1, 0, 1);
                window.set_accelerator(1010, 82, 0, 1, 0, 1);
                window.set_accelerator(1011, 37, 0, 0, 1, 1);
                window.set_accelerator(1012, 39, 0, 0, 1, 1);
            }
            window.set_accelerator(1002, 116, 0, 0, 0, 1);
            if !settings { window.set_accelerator(1003, 74, 0, 1, 0, 1); }
            if !settings && tabs_prototype::enabled() { tabs_prototype::set_accelerators(window); }
            window.layout();
            window.set_title(Some(&CefString::from(application_title(None).as_str())));
            // Let windows.create populate and size the view before Show or
            // ShowInactive. An eager Show here would steal focus and flash.
            if self.nav.borrow().extension_window {
                window_hook::attach_window(window, &self.nav);
                return;
            }
            // Measurement-only tab prototype (D047): a background tab is never shown.
            let tab = if tabs_prototype::enabled() { tabs_prototype::adopt(window) } else { tabs_prototype::Adopt::None };
            startup_mark("window_show_call");
            if !matches!(tab, tabs_prototype::Adopt::Background) { window.show(); }
            if let tabs_prototype::Adopt::Foreground(opener) = &tab { opener.hide(); }
            window_hook::attach_window(window, &self.nav);
            startup_mark("window_shown");
            window.layout();
            let address = { let nav = self.nav.borrow(); nav.address.clone().filter(|_| nav.start_blank) };
            match address {
                Some(field) => field.request_focus(),
                None => content.request_focus(),
            }
            if self.background && let Some(opener) = self.opener.as_ref().filter(|w| w.is_closed() == 0) {
                opener.activate();
                smoke_event("aside_window_behind_opener");
            }
        }
        fn can_close(&self, _window: Option<&mut Window>) -> i32 {
            capture_closing_session(&self.nav);
            // Every live tab gets its beforeunload; the window closes once all agree.
            let tabs: Vec<Browser> = self
                .nav
                .borrow()
                .tabs
                .iter()
                .filter_map(|t| t.browser().cloned())
                .collect();
            if tabs.len() > 1 {
                let mut all = 1;
                for tab in tabs {
                    if let Some(host) = tab.host() { all &= host.try_close_browser(); }
                }
                return all;
            }
            let page = self.page.borrow().clone();
            page.and_then(|p| p.browser()).and_then(|b| b.host())
                .map(|host| host.try_close_browser()).unwrap_or(1)
        }
        fn on_window_closing(&self, window: Option<&mut Window>) {
            close_about_window();
            if tabs_prototype::enabled() && let Some(window) = window.as_deref() { tabs_prototype::closing(window); }
            // The settings window never changes the browser window's size.
            if self.nav.borrow().settings { return; }
            tabs::window_closing(&self.nav);
            flush_closing_session(&self.nav);
            // Never save an extension's popup bounds as the user's window size.
            if self.nav.borrow().extension_window { return; }
            if let Some(window) = window {
                let bounds = window.bounds();
                let maximized = window.is_maximized() != 0;
                #[cfg(target_os = "windows")]
                {
                    use windows_sys::Win32::UI::WindowsAndMessaging::{GetWindowPlacement, WINDOWPLACEMENT, WPF_RESTORETOMAXIMIZED, SW_SHOWMAXIMIZED, SW_SHOWMINIMIZED};
                    let mut placement: WINDOWPLACEMENT = unsafe { std::mem::zeroed() };
                    placement.length = std::mem::size_of::<WINDOWPLACEMENT>() as u32;
                    if unsafe { GetWindowPlacement(window.window_handle().0 as _, &mut placement) } != 0 {
                        let r = placement.rcNormalPosition;
                        let bounds = display_convert_screen_rect_from_pixels(Some(&Rect {
                            x: r.left, y: r.top, width: r.right-r.left, height: r.bottom-r.top,
                        }));
                        let maximized = placement.showCmd == SW_SHOWMAXIMIZED as u32
                            || (placement.showCmd == SW_SHOWMINIMIZED as u32 && placement.flags & WPF_RESTORETOMAXIMIZED != 0);
                        save_window_size(bounds.width, bounds.height, maximized);
                        return;
                    }
                }
                save_window_size(bounds.width, bounds.height, maximized);
            }
        }
        fn on_window_destroyed(&self, window: Option<&mut Window>) {
            if let Some(window) = window.as_deref() {
                window_hook::detach_window(window);
            }
            self.page.borrow_mut().take();
            if tabs_prototype::enabled() && let Some(window) = window.as_deref() { tabs_prototype::release(window); }
            let mut nav = self.nav.borrow_mut();
            nav.security_indicator = None; nav.search_switcher = None; nav.address = None; nav.address_frame = None;
            nav.address_top = None; nav.address_bottom = None; nav.address_left_cap = None; nav.address_right_cap = None; nav.address_slot_sep = None;
            nav.back = None; nav.forward = None; nav.reload = None; nav.menu = None;
            nav.zoom_indicator = None; nav.mute_indicator = None;
            nav.downloads = None;
            nav.tab_strip = None;
            nav.tab_slots.clear();
            nav.tab_strip_arrows = (None, None);
            nav.dragging_tab_id = None;
            if let Some(overlay) = nav.drag_overlay.take()
                && overlay.is_valid() != 0
            {
                overlay.destroy();
            }
            nav.drag_overlay_size = (0, 0);
        }
        fn on_key_event(&self, _window: Option<&mut Window>, event: Option<&KeyEvent>) -> i32 {
            // Patch 0020: a wheel over the tab strip arrives as private key
            // code 0x434d with the wheel delta in native_key_code.
            match event {
                Some(e) if e.windows_key_code == tabs::WHEEL_KEY_CODE => tabs::wheel(&self.nav, e.native_key_code).into(),
                Some(e) if e.type_ == KeyEventType::RAWKEYDOWN && e.windows_key_code == 27 => {
                    window_hook::cancel_active_drag(&self.nav).into()
                }
                _ => 0,
            }
        }
        fn on_accelerator(&self, _window: Option<&mut Window>, command_id: i32) -> i32 {
            if tabs::selection_accelerator(&self.nav, command_id) {
                return 1;
            }
            if tabs_prototype::enabled() && let Some(window) = _window.as_deref() {
                match command_id {
                    tabs_prototype::NEXT => return tabs_prototype::switch(window, true).into(),
                    tabs_prototype::PREVIOUS => return tabs_prototype::switch(window, false).into(),
                    tabs_prototype::CLOSE => return tabs_prototype::close_shown(window).into(),
                    _ => {}
                }
            }
            if command_id == 1003 {
                show_downloads(&self.nav);
                return 1;
            }
            if matches!(command_id, 1001 | 1004 | 1005) {
                let field = self.nav.borrow().address.clone();
                if let Some(field) = field { field.request_focus(); field.select_all(0); }
                return 1;
            }
            if command_id == 1002 || command_id == 1010 {
                let browser = self.nav.borrow().browser.clone();
                if let Some(browser) = browser { browser.reload(); }
                return 1;
            }
            if matches!(command_id, 1006..=1008) {
                let name = match command_id {
                    1006 => c"IDC_FIND",
                    1007 => c"IDC_SAVE_PAGE",
                    _ => c"IDC_OPEN_FILE",
                };
                if let Some(host) = self.nav.borrow().browser.as_ref().and_then(|b| b.host())
                    && let Some(cmd) = chrome_command(name)
                    && host.can_execute_chrome_command(cmd) != 0
                {
                    host.execute_chrome_command(cmd, WindowOpenDisposition::CURRENT_TAB);
                }
                return 1;
            }
            if command_id == 1009 {
                navigate(&self.nav, "chrome://history/");
                return 1;
            }
            if matches!(command_id, 1011 | 1012) {
                nav_history::go_nearest(&self.nav, if command_id == 1011 {
                    nav_history::Direction::Back
                } else {
                    nav_history::Direction::Forward
                });
                return 1;
            }
            0
        }
        fn window_runtime_style(&self) -> RuntimeStyle { RuntimeStyle::CHROME }
    }
}

wrap_focus_handler! {
    struct ExtensionWindowFocus {}
    impl FocusHandler {
        fn on_set_focus(&self, browser: Option<&mut Browser>, source: FocusSource) -> i32 {
            // CEF requests focus even for its initial about:blank. Do not
            // activate a hidden or inactive window on navigation. Keyboard
            // and mouse activation still follow the normal system path.
            if source != FocusSource::NAVIGATION { return 0; }
            browser_view_get_for_browser(browser)
                .and_then(|view| view.window())
                .is_none_or(|window| window.is_active() == 0)
                .into()
        }
    }
}

wrap_client! {
    struct BrowserClient { smoke: bool, nav: Nav, extension_window: bool }
    impl Client {
        fn focus_handler(&self) -> Option<FocusHandler> {
            self.extension_window.then(ExtensionWindowFocus::new)
        }
        fn life_span_handler(&self) -> Option<LifeSpanHandler> { Some(Lifetime::new(self.smoke, self.nav.clone())) }
        fn load_handler(&self) -> Option<LoadHandler> { Some(LoadObserver::new(self.nav.clone())) }
        fn download_handler(&self) -> Option<DownloadHandler> { Some(DownloadAppearance::new(self.nav.clone())) }
        fn command_handler(&self) -> Option<CommandHandler> { Some(SinglePageCommands::new(self.nav.clone())) }
        fn display_handler(&self) -> Option<DisplayHandler> { Some(PageTitle::new(self.nav.clone())) }
        fn request_handler(&self) -> Option<RequestHandler> { Some(SinglePageLinks::new(self.nav.clone())) }
    }
}

wrap_download_handler! {
    struct DownloadAppearance { nav: Nav }
    impl DownloadHandler {
        // Match CEF's default; Chromium's own policy checks remain in control.
        fn can_download(&self, _browser: Option<&mut Browser>, _url: Option<&CefString>, _request_method: Option<&CefString>) -> i32 {
            reveal_downloads(&self.nav);
            1
        }
        // Default OnBeforeDownload=false retains Chrome's handling and dialog.
        fn on_download_updated(&self, _browser: Option<&mut Browser>, item: Option<&mut DownloadItem>, _callback: Option<&mut DownloadItemCallback>) {
            let Some(item) = item else { return };
            let (button, hidden, changed, badge) = {
                let mut state = self.nav.borrow_mut();
                let was_hidden = !state.active_downloads.is_empty();
                if item.is_in_progress() != 0 {
                    state.active_downloads.insert(item.id(), (item.received_bytes(), item.total_bytes()));
                } else {
                    state.active_downloads.remove(&item.id());
                }
                let hidden = !state.active_downloads.is_empty();
                (state.downloads.clone(), hidden, hidden != was_hidden, download_badge(&state.active_downloads))
            };
            reveal_downloads(&self.nav);
            let Some(button) = button else { return };
            if changed {
                let icon = if hidden { toolbar_style::Icon::DownloadHidden } else { toolbar_style::Icon::Download };
                toolbar_style::apply(&button, icon, button.has_focus() != 0);
                smoke_event(if hidden { "download_glyph_hidden" } else { "download_glyph_restored" });
            }
            let (text, tooltip) = badge;
            if CefString::from(&button.text()).to_string() != text {
                button.set_text(Some(&CefString::from(text.as_str())));
                button.set_tooltip_text(Some(&CefString::from(tooltip.as_str())));
                smoke_event(&format!("download_badge; text={text}"));
            }
        }
    }
}

/// Shows the downloads button once a download has begun in this session.
fn reveal_downloads(nav: &Nav) {
    let button = nav.borrow().downloads.clone();
    if let Some(button) = button.filter(|b| b.is_visible() == 0) {
        button.set_visible(1);
        if let Some(parent) = button.parent_view().and_then(|p| p.as_panel()) {
            parent.layout();
        }
        smoke_event("downloads_button_shown");
    }
}

/// Text in the ring's centre: the percent of a single download of known
/// size, otherwise the number of downloads; with the matching tooltip.
fn download_badge(active: &std::collections::BTreeMap<u32, (i64, i64)>) -> (String, String) {
    match active.values().collect::<Vec<_>>().as_slice() {
        [] => (
            String::new(),
            i18n::t("Загрузки (Ctrl+J)", "Downloads (Ctrl+J)").into(),
        ),
        [(received, total)] if *total > 0 => {
            let percent = (received * 100 / total).clamp(0, 99);
            let tip = if i18n::is_en() {
                format!("Downloading: {percent}% (Ctrl+J)")
            } else {
                format!("Загрузка: {percent}% (Ctrl+J)")
            };
            (percent.to_string(), tip)
        }
        all => {
            let tip = if i18n::is_en() {
                format!("Downloading {} files (Ctrl+J)", all.len())
            } else {
                format!("Загружается файлов: {} (Ctrl+J)", all.len())
            };
            (all.len().to_string(), tip)
        }
    }
}

wrap_display_handler! {
    struct PageTitle { nav: Nav }
    impl DisplayHandler {
        fn on_loading_progress_change(&self, browser: Option<&mut Browser>, _progress: f64) {
            if !tabs::is_active(&self.nav, browser.as_deref()) { return; }
            refresh_security(&self.nav, browser.as_deref());
        }
        fn on_address_change(&self, browser: Option<&mut Browser>, frame: Option<&mut Frame>, url: Option<&CefString>) {
            if let Some(frame) = frame.as_deref() && frame.is_main() != 0 {
                page_indicators::restore_mute(&self.nav, browser.as_deref());
                // Pinned CEF emits this after commit, including same-document
                // navigation where it intentionally omits OnLoadStart.
                let committed = url.map(CefString::to_string).unwrap_or_default();
                settings_page::route_committed(frame, &committed);
                if !tabs::is_active(&self.nav, browser.as_deref()) { return; }
                self.nav.borrow_mut().security_pending = false;
                show_address(&self.nav, &committed);
                let (reload, loading) = {
                    let state = self.nav.borrow();
                    (state.reload.clone(), state.loading)
                };
                if let Some(button) = reload {
                    button.set_enabled((loading || can_reload_url(&committed)).into());
                }
                refresh_security(&self.nav, browser.as_deref());
                sync_blank_canvas(&self.nav, browser.as_deref());
                nav_history::continue_pending_steps(&self.nav, browser.as_deref(), &committed);
                page_indicators::refresh_zoom(&self.nav);
                smoke_event("connection_security_address_committed");
            }
        }
        fn on_favicon_urlchange(&self, browser: Option<&mut Browser>, icon_urls: Option<&mut CefStringList>) {
            let Some(browser) = browser.as_deref() else { return };
            let list: *mut sys::_cef_string_list_t = icon_urls.map(Into::into).unwrap_or(std::ptr::null_mut());
            let mut chosen = None;
            if !list.is_null() {
                let count = unsafe { sys::cef_string_list_size(list) };
                for index in 0..count {
                    let mut value = unsafe { std::mem::zeroed() };
                    if unsafe { sys::cef_string_list_value(list, index, &mut value) } > 0 {
                        let url = CefString::from(std::ptr::from_ref(&value)).to_string();
                        if let Some(dtor) = value.dtor {
                            unsafe { dtor(value.str_); }
                        }
                        if url.starts_with("https://")
                            || url.starts_with("http://")
                            || url.starts_with("data:")
                            || url.starts_with("chrome://")
                        {
                            chosen = Some(url);
                            break;
                        }
                    }
                }
            }
            tabs::set_favicon_url(&self.nav, browser, chosen.as_deref());
        }
        fn on_title_change(&self, browser: Option<&mut Browser>, title: Option<&CefString>) {
            if let Some(tab) = browser.as_deref() {
                tabs::set_title(&self.nav, tab, &title.map(CefString::to_string).unwrap_or_default());
                if !tabs::is_active(&self.nav, Some(tab)) { return; }
            }
            if let Some(view) = browser_view_get_for_browser(browser)
                && let Some(window) = view.window() {
                    let title = title.map(CefString::to_string).unwrap_or_default();
                    let title_changed = {
                        let mut state = self.nav.borrow_mut();
                        let changed = state.title != title;
                        state.title = title.clone();
                        changed
                    };
                    if title_changed && SMOKE_LOG.get().is_some() && std::env::args().any(|a| a == "--test-native-security-panel") {
                        if title == "ChroMinimum test security panel open" {
                            SecurityIndicator::new(self.nav.clone()).on_button_pressed(None);
                        } else if title == "ChroMinimum test security panel inspect" {
                            security_panel::inspect(&self.nav);
                        } else if title == "ChroMinimum test security panel close" {
                            security_panel::toggle(&self.nav);
                        }
                    }
                    if title == "ChroMinimum smoke JS OK" { smoke_event("fixture_javascript_ok"); }
                    if SMOKE_LOG.get().is_some() && std::env::args().any(|a| a == "--test-external-protocols")
                        && let Some(url) = title.strip_prefix("ChroMinimum test external address ")
                        && !EXTERNAL_ADDRESS_PROBED.swap(true, Ordering::Relaxed) {
                        let mut task = ExternalAddressProbe::new(self.nav.clone(), url.to_owned());
                        post_task(ThreadId::UI, Some(&mut task));
                    }
                    if title_changed && SMOKE_LOG.get().is_some() && std::env::args().any(|a| a == "--test-address-input")
                        && let Some(command) = title.strip_prefix("ChroMinimum test address ") {
                        let mut task = AddressProbe::new(self.nav.clone(), command.to_owned());
                        post_task(ThreadId::UI, Some(&mut task));
                    }
                    if title_changed && SMOKE_LOG.get().is_some() && std::env::args().any(|a| a == "--test-tabs")
                        && let Some(command) = title.strip_prefix("ChroMinimum test tabs ") {
                        tabs::probe(&self.nav, command.split('#').next().unwrap_or_default());
                    }
                    if title_changed && SMOKE_LOG.get().is_some() && std::env::args().any(|a| a == "--test-menu")
                        && let Some(command) = title.strip_prefix("ChroMinimum test menu ") {
                        let mut task = MenuProbe::new(self.nav.clone(), command.to_owned());
                        post_task(ThreadId::UI, Some(&mut task));
                    }
                    if title_changed && SMOKE_LOG.get().is_some() && std::env::args().any(|a| a == "--test-chrome-downloads") {
                        let action = match title.as_str() {
                            "ChroMinimum test downloads button" => 1,
                            "ChroMinimum test downloads shortcut" => 2,
                            "ChroMinimum test downloads resize" => 3,
                            _ => 0,
                        };
                        if action != 0 {
                            let mut task = DownloadsUiProbe::new(self.nav.clone(), action);
                            post_task(ThreadId::UI, Some(&mut task));
                        }
                    }
                    window.set_title(Some(&CefString::from(application_title(Some(&title)).as_str())));
            }
        }
    }
}

// Smoke-only invocation of the actual native delegates, without desktop input.
wrap_task! {
    struct ExternalAddressProbe { nav: Nav, url: String }
    impl Task {
        fn execute(&self) {
            let field = self.nav.borrow().address.clone();
            if let Some(mut field) = field {
                field.set_text(Some(&CefString::from(self.url.as_str())));
                AddressInput::new(self.nav.clone()).on_key_event(Some(&mut field), Some(&KeyEvent {
                    type_: KeyEventType::RAWKEYDOWN, windows_key_code: 13, ..Default::default()
                }));
                smoke_event("external_address_delegate_invoked");
            }
        }
    }
}

// Smoke-only: drives the real address field delegate; set_text stands in for typing.
wrap_task! {
    struct AddressProbe { nav: Nav, command: String }
    impl Task {
        fn execute(&self) {
            let Some(field) = self.nav.borrow().address.clone() else { return };
            let command = self.command.rsplit_once('#').map_or(self.command.as_str(), |(c, _)| c);
            let key = |code| AddressInput::new(self.nav.clone()).on_key_event(Some(&mut field.clone()), Some(&KeyEvent {
                type_: KeyEventType::RAWKEYDOWN, windows_key_code: code, ..Default::default()
            }));
            match command {
                "focus" => field.request_focus(),
                "enter" => { key(13); }
                "escape" => { key(27); }
                "alt-back" | "alt-forward" => {
                    let id = if command == "alt-back" { 1011 } else { 1012 };
                    AppWindow::new(RefCell::new(None), self.nav.clone(), None, false).on_accelerator(None, id);
                }
                "report" => smoke_event(&format!(
                    "address_field; focused={}; text={}; selected={}",
                    field.has_focus(), CefString::from(&field.text()), CefString::from(&field.selected_text()),
                )),
                "search-settings" => {
                    let query = self.nav.borrow().pending_search_query.clone();
                    if let Some(query) = query {
                        let engines = startup::load_settings().search.engines();
                        let delegate = SearchPickerMenuModel::new(
                            self.nav.clone(),
                            SearchPickerMode::SubmitQuery(query),
                            engines,
                            UiRef::new(Cell::new(false)),
                        );
                        delegate.execute_command(None, SEARCH_PICKER_SETTINGS_ID, EventFlags::default());
                    }
                }
                "search-cancel" => {
                    let query = self.nav.borrow().pending_search_query.clone();
                    if let Some(query) = query {
                        let engines = startup::load_settings().search.engines();
                        let delegate = SearchPickerMenuModel::new(
                            self.nav.clone(),
                            SearchPickerMode::SubmitQuery(query),
                            engines,
                            UiRef::new(Cell::new(false)),
                        );
                        delegate.menu_closed(None);
                    }
                }
                "search-switcher-report" => {
                    let (switcher, security_indicator) = {
                        let state = self.nav.borrow();
                        (
                            state.search_switcher.clone(),
                            state.security_indicator.clone(),
                        )
                    };
                    let ovr = active_search_override(&self.nav).unwrap_or_else(|| "none".to_owned());
                    let def = startup::load_settings()
                        .search
                        .default_id
                        .unwrap_or_else(|| "none".to_owned());
                    let (vis, text) = switcher
                        .map(|b| {
                            let lb = LabelButton::from(&b);
                            (
                                View::from(&lb).is_visible(),
                                CefString::from(&lb.text()).to_string(),
                            )
                        })
                        .unwrap_or((0, String::new()));
                    let lock_vis = security_indicator
                        .as_ref()
                        .map(|b| View::from(b).is_visible())
                        .unwrap_or(0);
                    smoke_event(&format!(
                        "search_switcher; visible={vis}; text={text}; override={ovr}; default={def}; lock={lock_vis}"
                    ));
                }
                "search-switcher-menu" => {
                    if let Some((model, _)) =
                        build_search_picker_model(&self.nav, SearchPickerMode::Switcher)
                    {
                        let items: Vec<String> = (0..model.count())
                            .filter(|&i| model.command_id_at(i) >= 0)
                            .map(|i| CefString::from(&model.label_at(i)).to_string())
                            .collect();
                        smoke_event(&format!("search_switcher_menu; items={}", items.join("|")));
                    }
                }
                "search-switcher-settings" => {
                    let engines = startup::load_settings().search.engines();
                    let delegate = SearchPickerMenuModel::new(
                        self.nav.clone(),
                        SearchPickerMode::Switcher,
                        engines,
                        UiRef::new(Cell::new(false)),
                    );
                    delegate.execute_command(
                        None,
                        SEARCH_PICKER_SETTINGS_ID,
                        EventFlags::default(),
                    );
                }
                _ => if let Some(id) = command.strip_prefix("search-switcher-pick:") {
                    let engines = startup::load_settings().search.engines();
                    if let Some(idx) = engines.iter().position(|e| e.id == id) {
                        let delegate = SearchPickerMenuModel::new(
                            self.nav.clone(),
                            SearchPickerMode::Switcher,
                            engines,
                            UiRef::new(Cell::new(false)),
                        );
                        delegate.execute_command(
                            None,
                            SEARCH_PICKER_ENGINE_BASE + idx as i32,
                            EventFlags::default(),
                        );
                    }
                } else if let Some(id) = command.strip_prefix("search-pick:") {
                    let query = self.nav.borrow().pending_search_query.clone();
                    if let Some(query) = query {
                        let engines = startup::load_settings().search.engines();
                        if let Some(idx) = engines.iter().position(|e| e.id == id) {
                            let delegate = SearchPickerMenuModel::new(
                                self.nav.clone(),
                                SearchPickerMode::SubmitQuery(query),
                                engines,
                                UiRef::new(Cell::new(false)),
                            );
                            delegate.execute_command(
                                None,
                                SEARCH_PICKER_ENGINE_BASE + idx as i32,
                                EventFlags::default(),
                            );
                        }
                    }
                } else if let Some(text) = command.strip_prefix("type:") {
                    field.set_text(Some(&CefString::from(text)));
                    update_search_switcher_visibility(&self.nav);
                },
            }
        }
    }
}

// Smoke-only: builds the real menu and runs its delegate, without showing it.
wrap_task! {
    struct MenuProbe { nav: Nav, command: String }
    impl Task {
        fn execute(&self) {
            let command = self.command.rsplit_once('#').map_or(self.command.as_str(), |(c, _)| c);
            let mut delegate = BrowserMenuModel::new(self.nav.clone());
            if command == "items" {
                let Some(model) = menu_model_create(Some(&mut delegate)) else { return };
                fill_browser_menu(&model, &self.nav);
                let items: Vec<String> = (0..model.count())
                    .filter(|&i| model.command_id_at(i) >= 0)
                    .map(|i| format!("{}:{}:{}:{}", model.command_id_at(i), model.is_enabled_at(i), model.is_checked_at(i), CefString::from(&model.label_at(i))))
                    .collect();
                smoke_event(&format!("menu_items; {}", items.join("|")));
            } else if page_indicators::probe(&self.nav, command) {
            } else if let Some(id) = command.strip_prefix("run:").and_then(|id| id.parse().ok()) {
                delegate.execute_command(None, id, EventFlags::default());
            }
        }
    }
}

wrap_task! {
    struct DownloadsUiProbe { nav: Nav, action: i32 }
    impl Task {
        fn execute(&self) {
            if self.action == 1 {
                let button = self.nav.borrow().downloads.clone();
                if button.is_some_and(|b| b.id() == DOWNLOAD_ANCHOR_VIEW_ID && b.is_drawn() != 0) {
                    smoke_event("downloads_button_drawn");
                    NavigationButton::new(self.nav.clone(), 4).on_button_pressed(None);
                    smoke_event("downloads_button_pressed");
                }
            } else if self.action == 2 {
                let handled = AppWindow::new(RefCell::new(None), self.nav.clone(), None, false).on_accelerator(None, 1003);
                if handled != 0 { smoke_event("downloads_shortcut_handled"); }
            } else {
                let mut browser = self.nav.borrow().browser.clone();
                if let Some(view) = browser_view_get_for_browser(browser.as_mut())
                    && let Some(window) = view.window() {
                    let mut bounds = window.bounds();
                    bounds.width = 900; bounds.height = 600;
                    window.set_bounds(Some(&bounds)); window.layout();
                    smoke_event("downloads_window_resized");
                }
            }
        }
    }
}

// Integration test of the same delegates used by the actual controls, with two
// local documents. This does not substitute for a real mouse/keyboard UI check.
wrap_task! {
    struct NavigationProbe { nav: Nav, step: i32 }
    impl Task {
        fn execute(&self) {
            let (field, back, forward, browser, title) = {
                let state = self.nav.borrow();
                (state.address.clone(), state.back.clone(), state.forward.clone(), state.browser.clone(), state.title.clone())
            };
            let (Some(mut field), Some(back), Some(forward), Some(browser)) = (field, back, forward, browser) else { return };
            let ok = match self.step {
                0 => {
                    let bounds = field.bounds();
                    let (reload, menu) = { let state = self.nav.borrow(); (state.reload.clone(), state.menu.clone()) };
                    let has_states = |b: &LabelButton| [ButtonState::NORMAL, ButtonState::HOVERED, ButtonState::PRESSED, ButtonState::DISABLED]
                        .into_iter().all(|state| b.image(state).is_some());
                    let downloads = self.nav.borrow().downloads.clone();
                    let icons_drawn = [Some(back.clone()), Some(forward.clone()), reload].into_iter()
                        .all(|button| button.is_some_and(|b| b.is_drawn() != 0 && has_states(&b)))
                        // Hidden until the first download in the session (D054), but still configured.
                        && downloads.is_some_and(|b| b.is_visible() == 0 && has_states(&b));
                    let menu_drawn = menu.is_some_and(|b| b.is_drawn() != 0 && has_states(&LabelButton::from(&b)));
                    let drawn = field.is_drawn() != 0 && back.is_drawn() != 0 && forward.is_drawn() != 0
                        && bounds.width > 100 && bounds.height >= 24 && icons_drawn && menu_drawn;
                    if drawn {
                        smoke_event("toolbar_icons_and_menu_drawn");
                        smoke_event("toolbar_state_images_present");
                        smoke_event("navigation_controls_drawn");
                        let url = CefString::from(&field.text()).to_string().replace("smoke.html", "navigation.html");
                        field.set_text(Some(&CefString::from(url.as_str())));
                        let delegate = AddressInput::new(self.nav.clone());
                        delegate.on_key_event(Some(&mut field), Some(&KeyEvent {
                            type_: KeyEventType::RAWKEYDOWN, windows_key_code: 13, ..Default::default()
                        }));
                    }
                    drawn
                }
                1 if title == "ChroMinimum navigation ready" && back.is_enabled() != 0 => {
                    smoke_event("address_enter_navigated");
                    NavigationButton::new(self.nav.clone(), 1).on_button_pressed(None);
                    true
                }
                2 if title == "ChroMinimum smoke JS OK" && forward.is_enabled() != 0 => {
                    smoke_event("back_button_navigated");
                    NavigationButton::new(self.nav.clone(), 2).on_button_pressed(None);
                    true
                }
                3 if title == "ChroMinimum navigation ready" && browser.can_go_forward() == 0 => {
                    smoke_event("forward_button_navigated");
                    NavigationButton::new(self.nav.clone(), 3).on_button_pressed(None);
                    true
                }
                4 if title == "ChroMinimum navigation reloaded" => {
                    smoke_event("reload_button_navigated");
                    #[cfg(unix)]
                    {
                        let mut close = SmokeClose::new(browser.clone());
                        post_delayed_task(ThreadId::UI, Some(&mut close), 250);
                    }
                    if cfg!(target_os = "windows") && let Some(window) = field.window() {
                        let original = window.bounds();
                        let mut probe = WindowProbe::new(window, original, 0, browser.clone());
                        post_delayed_task(ThreadId::UI, Some(&mut probe), 250);
                    }
                    return;
                }
                _ => false,
            };
            if ok {
                let mut next = NavigationProbe::new(self.nav.clone(), self.step + 1);
                post_delayed_task(ThreadId::UI, Some(&mut next), 2000);
            } else { smoke_event(&format!("navigation_probe_failed; step={}", self.step)); }
        }
    }
}

// Exercise actual CEF window state changes, without synthesizing OS input.
wrap_task! {
    struct WindowProbe { window: Window, original: Rect, step: i32, browser: Browser }
    impl Task {
        fn execute(&self) {
            let ok = match self.step {
                0 => {
                    self.window.set_bounds(Some(&Rect { width: 900, height: 600, ..self.original.clone() }));
                    true
                }
                1 if self.window.bounds().width == 900 && self.window.bounds().height == 600 => {
                    smoke_event("window_resized");
                    self.window.maximize();
                    true
                }
                2 if self.window.is_maximized() != 0 => {
                    smoke_event("window_maximized");
                    self.window.restore();
                    true
                }
                3 if self.window.is_maximized() == 0 && self.window.is_minimized() == 0 => {
                    smoke_event("window_restored");
                    self.window.minimize();
                    true
                }
                4 if self.window.is_minimized() != 0 => {
                    smoke_event("window_minimized");
                    self.window.restore();
                    true
                }
                5 if self.window.is_minimized() == 0 && self.window.is_maximized() == 0 => {
                    self.window.set_bounds(Some(&self.original));
                    smoke_event("window_returned_to_normal");
                    // Finish the smoke after its assertions, not on a timer racing page load.
                    let mut close = SmokeClose::new(self.browser.clone());
                    post_delayed_task(ThreadId::UI, Some(&mut close), 250);
                    return;
                }
                _ => false,
            };
            if ok {
                let mut next = WindowProbe::new(self.window.clone(), self.original.clone(), self.step + 1, self.browser.clone());
                post_delayed_task(ThreadId::UI, Some(&mut next), 250);
            } else { smoke_event(&format!("window_probe_failed; step={}", self.step)); }
        }
    }
}

fn opens_another_page(command_id: i32) -> bool {
    [
        c"IDC_NEW_TAB",
        c"IDC_NEW_WINDOW",
        c"IDC_NEW_INCOGNITO_WINDOW",
        c"IDC_NEW_ISOLATED_WINDOW",
        c"IDC_NEW_SPLIT_TAB",
        c"IDC_DUPLICATE_TAB",
        c"IDC_DUPLICATE_TARGET_TAB",
        c"IDC_RESTORE_TAB",
        c"IDC_RESTORE_WINDOW",
        c"IDC_NEW_TAB_TO_RIGHT",
    ]
    .iter()
    .any(|name| {
        // Static NUL-terminated names; CEF resolves version-specific IDs.
        command_id == unsafe { sys::cef_id_for_command_id_name(name.as_ptr()) }
    })
}

wrap_command_handler! {
    struct SinglePageCommands { nav: Nav }
    impl CommandHandler {
        fn on_chrome_command(&self, browser: Option<&mut Browser>, id: i32, disposition: WindowOpenDisposition) -> i32 {
            if id == ubo_toolbar::NEW_EXTENSION_WINDOW {
                return ubo_toolbar::create_window(browser, disposition);
            }
            if id == ubo_toolbar::SHOW_EXTENSIONS {
                if disposition == WindowOpenDisposition::NEW_FOREGROUND_TAB
                    && browser.as_deref().is_some_and(tabs::is_active_in_cef)
                {
                    show_extensions(&self.nav);
                }
                return 1;
            }
            if tabs::chrome_command(&self.nav, id) { return 1; }
            (opens_another_page(id) || disposition == WindowOpenDisposition::NEW_FOREGROUND_TAB
                || disposition == WindowOpenDisposition::NEW_BACKGROUND_TAB
                || disposition == WindowOpenDisposition::NEW_WINDOW).into()
        }
        fn is_chrome_app_menu_item_visible(&self, _browser: Option<&mut Browser>, id: i32) -> i32 {
            (!opens_another_page(id)).into()
        }
        fn is_chrome_app_menu_item_enabled(&self, _browser: Option<&mut Browser>, id: i32) -> i32 {
            (!opens_another_page(id)).into()
        }
        fn is_chrome_toolbar_button_visible(&self, button: ChromeToolbarButtonType) -> i32 {
            (button != ChromeToolbarButtonType::AVATAR).into()
        }
        fn is_chrome_page_action_icon_visible(&self, _icon: ChromePageActionIconType) -> i32 { 1 }
    }
}

// Only explicit web-link gestures may replace the current page. Never promote
// script URLs, local files or unsolicited popups to top-level navigation.
fn queue_link(
    nav: &Nav,
    browser: Option<&mut Browser>,
    source_frame: Option<&mut Frame>,
    url: Option<&CefString>,
    user_gesture: i32,
) {
    if user_gesture == 0 {
        return;
    }
    let Some(url) = url else { return };
    let text = url.to_string();
    // Settings opens its built-in Extensions link with target="_blank".
    // Never promote a site-provided chrome: URL to a privileged navigation.
    if text == EXTENSIONS_URL {
        let from_settings = source_frame.is_some_and(|frame| {
            frame.is_valid() != 0
                && frame.is_main() != 0
                && CefString::from(&frame.url())
                    .to_string()
                    .starts_with("chrome://settings/")
        });
        if from_settings {
            show_extensions(nav);
        }
        return;
    }
    let scheme = text.split(':').next().unwrap_or_default();
    if !scheme.eq_ignore_ascii_case("http")
        && !scheme.eq_ignore_ascii_case("https")
        && !external_protocol::is_external(&text)
    {
        return;
    }
    if let Some(browser) = browser {
        let source_frame = if external_protocol::is_external(&text) {
            source_frame.cloned()
        } else {
            None
        };
        if external_protocol::is_external(&text) && source_frame.is_none() {
            return;
        }
        let source_url = source_frame
            .as_ref()
            .map(|f| CefString::from(&f.url()).to_string())
            .unwrap_or_default();
        let mut task = FollowWebLink::new(browser.clone(), source_frame, source_url, text);
        post_task(ThreadId::UI, Some(&mut task));
    }
}

fn is_web_url(url: &str) -> bool {
    let scheme = url.split(':').next().unwrap_or_default();
    scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https")
}

/// Middle click, Ctrl+click and Shift+click ask for another page. Without tabs
/// that is a new window, so the current page keeps its scroll and input.
fn opens_aside(disposition: WindowOpenDisposition) -> bool {
    disposition == WindowOpenDisposition::NEW_BACKGROUND_TAB
        || disposition == WindowOpenDisposition::NEW_FOREGROUND_TAB
        || disposition == WindowOpenDisposition::NEW_WINDOW
}

fn queue_aside_window(
    browser: Option<&mut Browser>,
    url: Option<&CefString>,
    disposition: WindowOpenDisposition,
) {
    let Some(url) = url.map(CefString::to_string).filter(|u| is_web_url(u)) else {
        return;
    };
    let opener = browser_view_get_for_browser(browser).and_then(|view| view.window());
    let background = disposition == WindowOpenDisposition::NEW_BACKGROUND_TAB;
    smoke_event(&format!("aside_window_requested; background={background}"));
    let mut task = OpenAside::new(url, opener, background);
    post_task(ThreadId::UI, Some(&mut task));
}

wrap_task! {
    struct OpenAside { url: String, opener: Option<Window>, background: bool }
    impl Task {
        fn execute(&self) {
            // Measurement-only tab prototype (D047): a page in the opener's window.
            if tabs_prototype::enabled() && let Some(opener) = self.opener.as_ref().filter(|w| w.is_closed() == 0) {
                tabs_prototype::add(opener, &self.url, self.background);
                return;
            }
            open_window_from(&self.url, SMOKE_LOG.get().is_some(), self.opener.clone(), self.background);
        }
    }
}

wrap_task! {
    struct FollowWebLink { browser: Browser, source_frame: Option<Frame>, source_url: String, url: String }
    impl Task {
        fn execute(&self) {
            if let Some(frame) = &self.source_frame {
                if frame.is_valid() != 0 && external_protocol::without_fragment(&CefString::from(&frame.url()).to_string()) == external_protocol::without_fragment(&self.source_url) {
                    // Navigate in the real initiating document. CEF LoadURL and
                    // LoadRequest discard its initiator/sandbox context. Escape
                    // every UTF-16 unit, so URL text cannot become script code.
                    let code = external_protocol::renderer_navigation(&self.url, &self.source_url);
                    frame.execute_java_script(Some(&CefString::from(code.as_str())), None, 0);
                }
                return;
            }
            if let Some(frame) = self.browser.main_frame() {
                frame.load_url(Some(&CefString::from(self.url.as_str())));
            }
        }
    }
}

// CEF delegates to Chrome's ExternalProtocolHandler. Consent, OS association
// lookup and launch remain in Chromium; never call ShellExecute from our UI.
wrap_resource_request_handler! {
    struct ExternalProtocols;
    impl ResourceRequestHandler {
        fn on_before_resource_load(&self, _browser: Option<&mut Browser>, _frame: Option<&mut Frame>, _request: Option<&mut Request>, _callback: Option<&mut Callback>) -> ReturnValue { ReturnValue::CONTINUE }
        fn on_protocol_execution(&self, _browser: Option<&mut Browser>, _frame: Option<&mut Frame>, request: Option<&mut Request>, allow_os_execution: Option<&mut i32>) {
            let Some(request) = request else { return };
            let url = CefString::from(&request.url()).to_string();
            if external_protocol::is_external(&url) {
                if let Some(allow) = allow_os_execution { *allow = 1; }
                smoke_event("external_protocol_delegated_to_chrome");
            }
        }
    }
}

wrap_request_handler! {
    struct SinglePageLinks { nav: Nav }
    impl RequestHandler {
        fn resource_request_handler(&self, _browser: Option<&mut Browser>, _frame: Option<&mut Frame>, request: Option<&mut Request>, _is_navigation: i32, _is_download: i32, _request_initiator: Option<&CefString>, _disable_default_handling: Option<&mut i32>) -> Option<ResourceRequestHandler> {
            // chrominimum:// is served here, where the request initiator is known (D046).
            let address=CefString::from(&request.as_ref()?.url()).to_string();
            if settings_page::is_internal(&address) {
                return Some(settings_page::request_handler(_request_initiator));
            }
            request.filter(|_| external_protocol::is_external(&address)).map(|r| {
                if SMOKE_LOG.get().is_some() {
                    let origin = _request_initiator.map(CefString::to_string).unwrap_or_default();
                    smoke_event(&format!("external_request_metadata; transition={:#x}; origin_empty={}; origin_opaque={}; navigation={}", r.transition_type().get_raw(), origin.is_empty(), origin == "null", _is_navigation));
                }
                smoke_event("external_resource_handler_created"); ExternalProtocols::new()
            })
        }
        fn on_before_browse(&self, _browser: Option<&mut Browser>, _frame: Option<&mut Frame>, request: Option<&mut Request>, _user_gesture: i32, _is_redirect: i32) -> i32 {
            if SMOKE_LOG.get().is_some() && std::env::args().any(|a| a == "--test-external-protocols")
                && request.as_ref().is_some_and(|r| {
                    let url = CefString::from(&r.url()).to_string();
                    url.starts_with("http://chrominimum-probe-") || url.starts_with("https://chrominimum-probe-")
                }) {
                smoke_event("test_numeric_protocol_rewritten_as_web_blocked");
                return 1;
            }
            let target = request.as_ref().map(|r| CefString::from(&r.url()).to_string()).unwrap_or_default();
            let settings = self.nav.borrow().settings;
            let main_frame = _frame.as_ref().is_some_and(|f| f.is_main() != 0);
            let guess = if main_frame && let Some(browser) = _browser.as_deref() {
                local_protection::cancel(browser);
                let id = browser.identifier();
                self.nav.borrow_mut().http_fallback.remove(&id).map(|g| (id, g))
            } else { None };
            if main_frame && target == local_protection::NOTICE { return 0; }
            // Only the settings window shows chrominimum://settings/ (D046); a typed
            // address is redirected there by navigate().
            if !settings && settings_page::is_internal(&target) {
                smoke_event("settings_navigation_blocked");
                return 1;
            }
            // Web content never loads in the settings window: a help link
            // from an engine page opens a normal window instead.
            if settings && is_web_url(&target) {
                if _frame.as_ref().is_some_and(|f| f.is_main() != 0) {
                    let mut task = OpenAside::new(target, None, false);
                    post_task(ThreadId::UI, Some(&mut task));
                    smoke_event("settings_web_link_moved");
                }
                return 1;
            }
            if is_web_url(&target) && (!protection_privacy::ready() || local_protection::deny(&target)) {
                if main_frame {
                    if tabs::is_active(&self.nav, _browser.as_deref()) {
                        let mut state = self.nav.borrow_mut();
                        state.security_pending = false;
                    }
                    if let Some(browser) = _browser.as_deref() { local_protection::show(browser); }
                }
                smoke_event("local_protection_blocked");
                return 1;
            }
            if _frame.as_ref().is_some_and(|f| f.is_main() != 0) && tabs::is_active(&self.nav, _browser.as_deref())
                && std::mem::take(&mut self.nav.borrow_mut().downloads_as_tab) && target.starts_with(DOWNLOADS_URL) {
                let mut task = ShowDownloadsTab::new(self.nav.clone());
                post_task(ThreadId::UI, Some(&mut task));
                smoke_event("downloads_moved_to_tab");
                return 1;
            }
            if _is_redirect == 0 && let Some((id, HttpFallback::Armed(retry))) = guess
                && let Some(started) = begin_guess(retry, &target) {
                self.nav.borrow_mut().http_fallback.insert(id, started);
            }
            if main_frame && tabs::is_active(&self.nav, _browser.as_deref()) {
                let mut state = self.nav.borrow_mut();
                state.security_failed = false;
                state.security_pending = true;
                drop(state);
                show_security(&self.nav, connection_security::State::Unknown);
            }
            if request.is_some_and(|r| external_protocol::is_external(&CefString::from(&r.url()).to_string())) { smoke_event("external_before_browse_allowed"); }
            0
        }
        fn on_open_urlfrom_tab(&self, browser: Option<&mut Browser>, frame: Option<&mut Frame>, target_url: Option<&CefString>, target_disposition: WindowOpenDisposition, user_gesture: i32) -> i32 {
            // Only web pages go aside; chrome:// pages (downloads) keep the page.
            if user_gesture != 0 && opens_aside(target_disposition) && target_url.is_some_and(|u| is_web_url(&u.to_string())) {
                if target_disposition == WindowOpenDisposition::NEW_WINDOW
                    || !tabs::open(&self.nav, &target_url.map(CefString::to_string).unwrap_or_default(),
                        target_disposition == WindowOpenDisposition::NEW_BACKGROUND_TAB) {
                    queue_aside_window(browser, target_url, target_disposition);
                }
            } else {
                queue_link(&self.nav, browser, frame, target_url, user_gesture);
            }
            1
        }
    }
}

fn smoke_close_timeout(nav: &Nav) -> i64 {
    if std::env::args().any(|a| {
        a == "--test-chrome-downloads"
            || a == "--test-external-protocols"
            || a == "--test-native-security-panel"
            || a == "--test-address-input"
            || a == "--test-menu"
            || a == "--test-local-protection"
            // Manual import review needs time, without enabling the menu title probe.
            || a == "--test-extensions-inspect"
            || a == "--test-tabs-prototype"
    }) {
        600000
    } else if std::env::args().any(|a| a == "--test-startup-marks") {
        // Startup measurement repeats launches; the marks end at load.
        5000
    } else if nav.borrow().exercise_navigation {
        45000
    } else {
        30000
    }
}

wrap_life_span_handler! {
    struct Lifetime { smoke: bool, nav: Nav }
    impl LifeSpanHandler {
        fn on_after_created(&self, browser: Option<&mut Browser>) {
            BROWSER_COUNT.fetch_add(1, Ordering::Relaxed);
            let browser = browser.cloned();
            if let Some(tab) = browser.as_ref() && tabs::created(&self.nav, tab) {
                if self.smoke {
                    let mut close = SmokeClose::new(tab.clone());
                    post_delayed_task(ThreadId::UI, Some(&mut close), smoke_close_timeout(&self.nav));
                }
                return;
            }
            self.nav.borrow_mut().browser = browser.clone();
            if self.nav.borrow().settings && let Some(browser) = browser.as_ref() {
                settings_page::opened(browser);
                if let Some(frame) = browser.main_frame() {
                    frame.load_url(Some(&CefString::from(settings_page::URL)));
                }
                smoke_event("settings_window_opened");
            } else if let Some(browser) = browser.as_ref() {
                page_indicators::observe(&self.nav, browser);
            }
            #[cfg(target_os = "macos")]
            mac::set_browser(browser.clone());
            startup_mark("browser_created");
            smoke_event("browser_created");
            if self.smoke && let Some(browser) = browser {
                    let mut close = SmokeClose::new(browser.clone());
                    // Navigation closes on WindowProbe completion; retain a bounded watchdog.
                    post_delayed_task(ThreadId::UI, Some(&mut close), smoke_close_timeout(&self.nav));
            }
        }
        fn on_before_close(&self, _browser: Option<&mut Browser>) {
            smoke_event("browser_closed");
            if let Some(browser) = _browser.as_deref() { local_protection::cancel(browser); }
            if let Some(closed) = _browser.as_deref().map(|b| b.identifier()) {
                self.nav.borrow_mut().http_fallback.remove(&closed);
                POPUP_BOUNDS.with_borrow_mut(|pending| pending.retain(|(id, _, _)| *id != closed));
            }
            if self.nav.borrow().tabs.len() == 1 {
                capture_closing_session(&self.nav);
            }
            let tabs_remain = _browser.as_deref().is_some_and(|b| tabs::closed(&self.nav, b));
            if tabs_remain {
                if BROWSER_COUNT.fetch_sub(1, Ordering::Relaxed) == 1 { quit_message_loop(); }
                return;
            }
            tabs::window_closing(&self.nav);
            flush_closing_session(&self.nav);
            page_indicators::closed(&self.nav);
            self.nav.borrow_mut().browser = None;
            if self.nav.borrow().settings {
                settings_page::closed();
                smoke_event("settings_window_closed");
            }
            #[cfg(target_os = "macos")]
            mac::set_browser(None);
            // CEF can create auxiliary browsers (e.g. DevTools). Never shut
            // down the runtime while another browser still exists.
            if BROWSER_COUNT.fetch_sub(1, Ordering::Relaxed) == 1 { quit_message_loop(); }
        }
        fn on_before_popup_aborted(&self, browser: Option<&mut Browser>, popup_id: i32) {
            let Some(opener) = browser.map(|b| b.identifier()) else { return };
            POPUP_BOUNDS.with_borrow_mut(|pending| pending.retain(|(id, popup, _)| (*id, *popup) != (opener, popup_id)));
        }
        // A clicked window.open with a size (sign-in, 3-D Secure) gets a real
        // popup with window.opener; Ctrl/middle/Shift+click opens a new
        // window; plain target=_blank reuses this page (D036, D044).
        // Popups without a user gesture stay blocked.
        fn on_before_popup(
            &self, browser: Option<&mut Browser>, frame: Option<&mut Frame>, popup_id: i32,
            target_url: Option<&CefString>, _target_frame_name: Option<&CefString>,
            target_disposition: WindowOpenDisposition, user_gesture: i32,
            popup_features: Option<&PopupFeatures>, _window_info: Option<&mut WindowInfo>,
            client: Option<&mut Option<Client>>, _settings: Option<&mut BrowserSettings>,
            _extra_info: Option<&mut Option<DictionaryValue>>, _no_javascript_access: Option<&mut i32>,
        ) -> i32 {
            if user_gesture == 0 {
                smoke_event("popup_blocked_without_gesture");
                return 1;
            }
            let target = target_url.map(CefString::to_string).unwrap_or_default();
            if target_disposition == WindowOpenDisposition::NEW_POPUP
                && (is_web_url(&target) || target.is_empty() || target == "about:blank")
                && let Some(client) = client
                && let Some(opener) = browser.as_ref().map(|b| b.identifier()) {
                let bounds = popup_bounds(browser, popup_features);
                POPUP_BOUNDS.with_borrow_mut(|pending| pending.push((opener, popup_id, bounds)));
                // Own client and state: the popup must not drive the opener's toolbar.
                let nav = UiRef::new(RefCell::new(Navigation::default()));
                *client = Some(BrowserClient::new(self.smoke, nav, false));
                smoke_event("popup_window_allowed");
                return 0;
            }
            // NEW_FOREGROUND_TAB here is a plain target=_blank click.
            if opens_aside(target_disposition) && target_disposition != WindowOpenDisposition::NEW_FOREGROUND_TAB && is_web_url(&target) {
                if target_disposition == WindowOpenDisposition::NEW_WINDOW || !tabs::open(&self.nav, &target, true) {
                    queue_aside_window(browser, target_url, target_disposition);
                }
            } else {
                queue_link(&self.nav, browser, frame, target_url, user_gesture);
            }
            1
        }
    }
}

wrap_load_handler! {
    struct LoadObserver { nav: Nav }
    impl LoadHandler {
        fn on_load_start(&self, browser: Option<&mut Browser>, frame: Option<&mut Frame>, _transition: TransitionType) {
            if frame.as_ref().is_some_and(|f| {
                f.is_main() != 0 && CefString::from(&f.url()).to_string() == "about:blank"
            }) && let Some(tab) = browser.as_deref()
            {
                tabs::set_favicon_url(&self.nav, tab, None);
            }
            if !tabs::is_active(&self.nav, browser.as_deref()) { return; }
            if frame.is_some_and(|f| f.is_main() != 0) {
                let mut state = self.nav.borrow_mut();
                state.security_pending = false;
                state.closing_session = None;
                drop(state);
                refresh_security(&self.nav, browser.as_deref());
                sync_blank_canvas(&self.nav, browser.as_deref());
            }
        }

        fn on_loading_state_change(&self, browser: Option<&mut Browser>, loading: i32, back: i32, forward: i32) {
            // Wait for the error page to settle in the originating tab. An
            // intervening navigation or close invalidates the queued retry.
            if loading == 0 && let Some(browser) = browser.as_deref() {
                let id = browser.identifier();
                let mut state = self.nav.borrow_mut();
                if matches!(state.http_fallback.get(&id), Some(HttpFallback::Due(_)))
                    && let Some(HttpFallback::Due(url)) = state.http_fallback.remove(&id) {
                    let mut task = LoadAddress::new(self.nav.clone(), browser.clone());
                    if post_task(ThreadId::UI, Some(&mut task)) != 0 {
                        state.http_fallback.insert(id, HttpFallback::Queued(url));
                    }
                }
            }
            if !tabs::is_active(&self.nav, browser.as_deref()) { return; }
            let (back_button, forward_button, reload_button) = {
                let mut state = self.nav.borrow_mut();
                state.loading = loading != 0;
                (state.back.clone(), state.forward.clone(), state.reload.clone())
            };
            refresh_security(&self.nav, browser.as_deref());
            let (has_back, has_forward) = nav_history::available(browser.as_deref(), back != 0, forward != 0);
            if let Some(button) = back_button { button.set_enabled(has_back.into()); }
            if let Some(button) = forward_button { button.set_enabled(has_forward.into()); }
            if let Some(button) = reload_button {
                button.set_enabled(can_reload(browser.as_deref(), loading != 0).into());
                let (label, icon) = if loading != 0 {
                    (i18n::t("Остановить", "Stop"), toolbar_style::Icon::Stop)
                } else {
                    (i18n::t("Обновить", "Reload"), toolbar_style::Icon::Reload)
                };
                let label = CefString::from(label);
                button.set_accessible_name(Some(&label));
                button.set_tooltip_text(Some(&label));
                toolbar_style::apply(&button, icon, button.has_focus() != 0);
            }
        }
        fn on_load_end(&self, browser: Option<&mut Browser>, frame: Option<&mut Frame>, status: i32) {
            if let Some(frame) = frame.as_deref() && frame.is_main() != 0 {
                page_indicators::restore_mute(&self.nav, browser.as_deref());
                let url = CefString::from(&frame.url()).to_string();
                settings_page::attach_controls(frame, &url);
                if status > 0 && let Some(browser) = browser.as_deref() {
                    let mut state = self.nav.borrow_mut();
                    let id = browser.identifier();
                    if matches!(state.http_fallback.get(&id), Some(HttpFallback::Started { .. })) {
                        state.http_fallback.remove(&id);
                    }
                }
                if !tabs::is_active(&self.nav, browser.as_deref()) { return; }
                refresh_security(&self.nav, browser.as_deref());
                sync_blank_canvas(&self.nav, browser.as_deref());
                page_indicators::refresh_zoom(&self.nav);
                smoke_event(&format!("main_frame_url={url}"));
            }
            if frame.is_some_and(|f| f.is_main() != 0) {
                #[cfg(target_os = "windows")]
                if (0..400).contains(&status) {
                    core_updates::healthy();
                }
                startup_mark("main_frame_loaded");
                #[cfg(all(target_os = "windows", feature = "display-lab"))]
                if SMOKE_LOG.get().is_some() && display_probe::enabled()
                    && let Some(page) = browser_view_get_for_browser(browser)
                    && let Some(window) = page.window() {
                    display_probe::start(&window, page);
                }
                smoke_event(&format!("main_frame_loaded; status={status}"));
                eprintln!("ChroMinimum main frame loaded; status={status}");
                let start_probe = {
                    let mut state = self.nav.borrow_mut();
                    let start = state.exercise_navigation && !state.navigation_probe_started;
                    if start { state.navigation_probe_started = true; }
                    start
                };
                if start_probe {
                    let mut probe = NavigationProbe::new(self.nav.clone(), 0);
                    post_delayed_task(ThreadId::UI, Some(&mut probe), 250);
                }
            }
        }
        fn on_load_error(
            &self, _browser: Option<&mut Browser>, frame: Option<&mut Frame>, code: Errorcode,
            _text: Option<&CefString>, url: Option<&CefString>,
        ) {
            if frame.is_some_and(|f| f.is_main() != 0) {
                if let Some(browser) = _browser.as_deref() {
                    let id = browser.identifier();
                    let mut state = self.nav.borrow_mut();
                    if let Some(HttpFallback::Started { https, retry }) = state.http_fallback.remove(&id)
                        && address_input::falls_back_to_http(code.get_raw())
                        && url.is_some_and(|u| u.to_string() == https) {
                        smoke_event(&format!("address_http_fallback; code={code:?}"));
                        state.http_fallback.insert(id, HttpFallback::Due(retry));
                    }
                }
                if !tabs::is_active(&self.nav, _browser.as_deref()) { return; }
                #[cfg(target_os = "windows")]
                core_updates::healthy(); // A network/TLS failure is not a failed engine startup.
                // CEF reports no address change for error pages; show the
                // failed URL like Chrome, unless the user is editing.
                if code != Errorcode::ABORTED && let Some(url) = url {
                    show_address(&self.nav, &url.to_string());
                }
                if code != Errorcode::ABORTED {
                    self.nav.borrow_mut().security_failed = true;
                    let raw = code.get_raw();
                    let security = if (-299..=-200).contains(&raw) {
                        connection_security::State::CertificateError
                    } else { connection_security::State::LoadError };
                    show_security(&self.nav, security);
                }
                smoke_event(&format!("main_frame_error; code={code:?}"));
                eprintln!("ChroMinimum main frame load error: {code:?}");
            }
            // Chrome style renders the error page. Never bypass TLS failures.
        }
    }
}

wrap_task! {
    struct LoadAddress { nav: Nav, browser: Browser }
    impl Task {
        fn execute(&self) {
            let id = self.browser.identifier();
            let retry = {
                let mut state = self.nav.borrow_mut();
                if !matches!(state.http_fallback.get(&id), Some(HttpFallback::Queued(_))) { return; }
                state.http_fallback.remove(&id)
            };
            if let Some(HttpFallback::Queued(url)) = retry && let Some(frame) = self.browser.main_frame() {
                frame.load_url(Some(&CefString::from(url.as_str())));
            }
        }
    }
}

wrap_task! {
    struct SmokeClose { browser: Browser }
    impl Task {
        fn execute(&self) {
            if let Some(host) = self.browser.host() { host.close_browser(0); }
        }
    }
}

#[cfg(test)]
mod download_badge_tests {
    use super::download_badge;
    use std::collections::BTreeMap;
    #[test]
    fn percent_for_one_sized_download_else_count() {
        let mut a = BTreeMap::new();
        assert_eq!(download_badge(&a).0, "");
        a.insert(1, (250, 1000));
        assert_eq!(download_badge(&a).0, "25");
        a.insert(1, (1000, 1000));
        assert_eq!(
            download_badge(&a).0,
            "99",
            "100 only once complete (the badge then clears)"
        );
        a.insert(1, (5, -1));
        assert_eq!(download_badge(&a).0, "1", "unknown size shows the count");
        a.insert(2, (1, 10));
        a.insert(3, (1, 10));
        assert_eq!(download_badge(&a).0, "3");
    }

    #[test]
    fn reload_disabled_only_on_blank_urls() {
        assert!(!super::can_reload_url(""));
        assert!(!super::can_reload_url("about:blank"));
        assert!(super::can_reload_url("https://example.com/"));
        assert!(super::can_reload_url("chrome://settings/chrominimum"));
    }

    #[test]
    fn js_string_literal_escapes_quotes_and_newlines() {
        assert_eq!(
            super::js_string_literal("https://ex.test/\"a\"\\b\nc"),
            "\"https://ex.test/\\\"a\\\"\\\\b\\nc\""
        );
    }
}

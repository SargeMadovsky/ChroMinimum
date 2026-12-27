//! Settings API shared by the embedded page (D046) and the patched
//! chrome://settings section (D052). Only an authorized main frame may POST.
use cef::*;
use std::{
    cell::RefCell,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicI32, Ordering},
    },
};

pub const SCHEME: &str = "chrominimum";
pub const HOST: &str = "settings";
pub const URL: &str = "chrominimum://settings/";
/// The serialized origin of the page, as a request initiator.
const ORIGIN: &str = "chrominimum://settings";
/// The shell section inside the engine's settings (D052, patch 0019).
pub const SECTION_URL: &str = "chrome://settings/chrominimum";
/// The engine's settings page origin: the only other caller of the API.
const ENGINE_SETTINGS: &str = "chrome://settings";

const PAGE: &[u8] = include_bytes!("settings_page/index.html");
const STYLE: &[u8] = include_bytes!("settings_page/settings.css");
const SCRIPT: &[u8] = include_bytes!("settings_page/settings.js");
const PROTECTION: &str = include_str!("settings_page/protection.js");
const NOTICE_CSP: &str = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/// Engine settings linked from the page: (key, chrome:// address).
pub const ENGINE_PAGES: [(&str, &str); 9] = [
    ("passwords", "chrome://password-manager/passwords"),
    ("content", "chrome://settings/content"),
    ("clear", "chrome://settings/clearBrowserData"),
    ("privacy", "chrome://settings/privacy"),
    ("downloads", "chrome://settings/downloads"),
    ("languages", "chrome://settings/languages"),
    ("fonts", "chrome://settings/fonts"),
    ("appearance", "chrome://settings/appearance"),
    ("certificates", "chrome://certificate-manager/"),
];

#[derive(Debug, PartialEq)]
pub enum Route {
    Asset(&'static str, &'static [u8]),
    Api(Call),
    NotFound,
}

#[derive(Debug, PartialEq, Clone)]
pub enum Call {
    State,
    Prewarm(bool),
    ProtectionState,
    ProtectionConsent(bool),
    ProtectionUpdate,
    StartupMode(crate::startup::StartupMode),
    StartupUrls(String),
    SearchDefault(String),
    SearchAdd(String),
    SearchRemove(String),
    DefaultBrowserOpen,
    UiLocale(crate::i18n::LocalePref),
    NewTabPosition(crate::startup::NewTabPosition),
    ShellReset,
    Open(&'static str),
}

pub fn engine_page(key: &str) -> Option<&'static str> {
    ENGINE_PAGES
        .iter()
        .find(|(name, _)| *name == key)
        .map(|(_, url)| *url)
}

/// Exact paths only; anything else, including other query strings, is 404.
pub fn route(method: &str, url: &str) -> Route {
    let Some(rest) = url.strip_prefix(URL) else {
        return Route::NotFound;
    };
    let (path, query) = rest.split_once('?').unwrap_or((rest, ""));
    match (method, path, query) {
        ("GET", "", "") => Route::Asset("text/html", PAGE),
        ("GET", "settings.css", "") => Route::Asset("text/css", STYLE),
        ("GET", "settings.js", "") => Route::Asset("text/javascript", SCRIPT),
        ("GET", "protection.js", "") => Route::Asset("text/javascript", PROTECTION.as_bytes()),
        ("POST", "api/state", "") => Route::Api(Call::State),
        ("POST", "api/protection/state", "") => Route::Api(Call::ProtectionState),
        ("POST", "api/protection", "on=1") => Route::Api(Call::ProtectionConsent(true)),
        ("POST", "api/protection", "on=0") => Route::Api(Call::ProtectionConsent(false)),
        ("POST", "api/protection/update", "") => Route::Api(Call::ProtectionUpdate),
        ("POST", "api/prewarm", "on=1") => Route::Api(Call::Prewarm(true)),
        ("POST", "api/prewarm", "on=0") => Route::Api(Call::Prewarm(false)),
        ("POST", "api/startup", query) => query
            .strip_prefix("mode=")
            .and_then(crate::startup::StartupMode::parse)
            .map_or(Route::NotFound, |mode| Route::Api(Call::StartupMode(mode))),
        ("POST", "api/startup-urls", "") => Route::Api(Call::StartupUrls(String::new())),
        ("POST", "api/search-default", query) => query
            .strip_prefix("id=")
            .filter(|id| *id == "none" || crate::search::is_valid_id(id))
            .map_or(Route::NotFound, |id| {
                Route::Api(Call::SearchDefault(id.to_owned()))
            }),
        ("POST", "api/search-add", "") => Route::Api(Call::SearchAdd(String::new())),
        ("POST", "api/search-remove", query) => query
            .strip_prefix("id=")
            .filter(|id| crate::search::is_valid_id(id) && !crate::search::is_builtin_id(id))
            .map_or(Route::NotFound, |id| {
                Route::Api(Call::SearchRemove(id.to_owned()))
            }),
        ("POST", "api/default-browser/open", "") => Route::Api(Call::DefaultBrowserOpen),
        ("POST", "api/ui-locale", query) => query
            .strip_prefix("locale=")
            .and_then(crate::i18n::LocalePref::parse)
            .map_or(Route::NotFound, |pref| Route::Api(Call::UiLocale(pref))),
        ("POST", "api/new-tab-position", query) => query
            .strip_prefix("pos=")
            .and_then(crate::startup::NewTabPosition::parse)
            .map_or(Route::NotFound, |pos| Route::Api(Call::NewTabPosition(pos))),
        ("POST", "api/shell-reset", "") => Route::Api(Call::ShellReset),
        ("POST", "api/open", query) => query
            .strip_prefix("target=")
            .and_then(engine_page)
            .map_or(Route::NotFound, |url| Route::Api(Call::Open(url))),
        _ => Route::NotFound,
    }
}

/// Only the patched Windows engine has section 0019. Stock Unix CEF
/// needs the standalone settings window even on CEF 160.
pub fn engine_has_section(cef_version: &str) -> bool {
    cfg!(target_os = "windows")
        && cef_version
            .split('.')
            .next()
            .and_then(|m| m.parse::<u32>().ok())
            .is_some_and(|m| m >= 158)
}

/// Receiver-side check for API calls (AGENTS.md): the settings browser, its
/// main frame, and that frame currently showing this page.
/// The initiator, not the frame's URL: CefFrame::GetURL may still hold the
/// previous address while the new page's first requests arrive.
/// chrome://settings is the engine's own privileged page (it changes every
/// engine setting); web pages cannot claim its origin as initiator.
pub fn api_allowed(settings_browser: bool, main_frame: bool, initiator: &str) -> bool {
    main_frame && (initiator == ENGINE_SETTINGS || (settings_browser && initiator == ORIGIN))
}

/// Any address of this scheme. Only the settings window may load one.
pub fn is_internal(url: &str) -> bool {
    url.trim_start()
        .get(..SCHEME.len() + 1)
        .is_some_and(|start| start.eq_ignore_ascii_case("chrominimum:"))
}

/// An address the user typed that means "open the settings".
pub fn is_settings_address(text: &str) -> bool {
    let text = text.trim();
    let Some(start) = text.get(..URL.len() - 1) else {
        return false;
    };
    start.eq_ignore_ascii_case("chrominimum://settings")
        && matches!(text.as_bytes().get(URL.len() - 1), None | Some(b'/'))
}

#[derive(Debug, Default, Clone, PartialEq)]
pub struct State {
    pub prewarm_available: bool,
    pub prewarm_on: bool,
    pub version: String,
    pub engine: String,
    pub startup_mode: String,
    pub startup_urls: Vec<String>,
    pub search_default: String,
    pub search_prompt: bool,
    pub search_engines: Vec<crate::search::EngineView>,
    pub default_browser_status: String,
    pub default_browser_label: String,
    pub default_browser_hint: String,
    pub default_browser_can_open: bool,
    pub ui_locale_pref: String,
    pub ui_locale_active: String,
    pub ui_locale_available: Vec<String>,
    pub ui_locale_restart_required: bool,
    pub new_tab_position: String,
}

fn json_string(out: &mut String, value: &str) {
    out.push('"');
    for c in value.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '<' => out.push_str("\\u003c"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
}

pub fn state_json(state: &State) -> String {
    let mut out = String::from("{");
    for (i, (name, value)) in [
        ("prewarmAvailable", state.prewarm_available),
        ("prewarmOn", state.prewarm_on),
        ("searchPrompt", state.search_prompt),
        ("defaultBrowserCanOpen", state.default_browser_can_open),
        ("uiLocaleRestartRequired", state.ui_locale_restart_required),
    ]
    .into_iter()
    .enumerate()
    {
        if i > 0 {
            out.push(',');
        }
        out.push_str(&format!("\"{name}\":{value}"));
    }
    for (name, value) in [
        ("version", &state.version),
        ("engine", &state.engine),
        ("startupMode", &state.startup_mode),
        ("searchDefault", &state.search_default),
        ("defaultBrowserStatus", &state.default_browser_status),
        ("defaultBrowserLabel", &state.default_browser_label),
        ("defaultBrowserHint", &state.default_browser_hint),
        ("uiLocalePref", &state.ui_locale_pref),
        ("uiLocaleActive", &state.ui_locale_active),
        ("newTabPosition", &state.new_tab_position),
    ] {
        out.push_str(&format!(",\"{name}\":"));
        json_string(&mut out, value);
    }
    out.push_str(",\"startupUrls\":[");
    for (i, url) in state.startup_urls.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        json_string(&mut out, url);
    }
    out.push_str("],\"searchEngines\":[");
    for (i, engine) in state.search_engines.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"id\":");
        json_string(&mut out, &engine.id);
        out.push_str(",\"name\":");
        json_string(&mut out, &engine.name);
        out.push_str(",\"keyword\":");
        json_string(&mut out, &engine.keyword);
        out.push_str(",\"url\":");
        json_string(&mut out, &engine.url);
        out.push_str(&format!(",\"custom\":{}", engine.custom));
        out.push('}');
    }
    out.push_str("],\"uiLocaleAvailable\":[");
    for (i, code) in state.ui_locale_available.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        json_string(&mut out, code);
    }
    out.push_str("]}");
    out
}

fn protection_json(ok: bool, state: &crate::local_protection::Status) -> String {
    let mut out = format!(
        r#"{{"ok":{ok},"locale":"{}","googleChecksOff":{},"consent":{},"revocationFailed":{},"updating":{},"sources":["#,
        crate::i18n::active().cef_code(),
        crate::protection_privacy::ready(),
        state.consent,
        state.revocation_failed,
        state.updating,
    );
    for (i, source) in state.sources.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(r#"{"name":"#);
        json_string(&mut out, source.name);
        out.push_str(r#","host":"#);
        json_string(&mut out, source.host);
        out.push_str(&format!(
            r#","timestamp":{},"failed":{}}}"#,
            source.timestamp, source.failed
        ));
    }
    out.push_str("]}");
    out
}

// --- CEF glue -------------------------------------------------------------

/// Identifier of the settings browser; CEF identifiers start at 1.
static BROWSER_ID: AtomicI32 = AtomicI32::new(0);
static SEARCH_PROMPT: AtomicBool = AtomicBool::new(false);

pub fn request_search_prompt() {
    SEARCH_PROMPT.store(true, Ordering::Relaxed);
}

pub fn clear_search_prompt() {
    SEARCH_PROMPT.store(false, Ordering::Relaxed);
}

#[derive(Default)]
enum Slot {
    #[default]
    Closed,
    Opening,
    Open(Browser),
}

/// The browser that last asked the API from the engine's settings section,
/// for state change events (IO thread writes, UI thread reads).
static SECTION: Mutex<Option<Browser>> = Mutex::new(None);
// A different tab can be viewing the update progress.
static PRIVACY_SECTION: Mutex<Option<Browser>> = Mutex::new(None);

thread_local! { static WINDOW: RefCell<Slot> = const { RefCell::new(Slot::Closed) }; }

/// UI thread. Returns false while a settings window exists or is being made.
pub fn begin_open() -> bool {
    WINDOW.with_borrow_mut(|slot| match slot {
        Slot::Closed => {
            *slot = Slot::Opening;
            true
        }
        _ => false,
    })
}

pub fn open_failed() {
    WINDOW.with_borrow_mut(|slot| *slot = Slot::Closed);
}

pub fn opened(browser: &Browser) {
    BROWSER_ID.store(browser.identifier(), Ordering::Relaxed);
    WINDOW.with_borrow_mut(|slot| *slot = Slot::Open(browser.clone()));
}

pub fn closed() {
    BROWSER_ID.store(0, Ordering::Relaxed);
    WINDOW.with_borrow_mut(|slot| *slot = Slot::Closed);
}

pub fn browser() -> Option<Browser> {
    WINDOW.with_borrow(|slot| match slot {
        Slot::Open(browser) => Some(browser.clone()),
        _ => None,
    })
}

fn is_settings_browser(id: i32) -> bool {
    id != 0 && BROWSER_ID.load(Ordering::Relaxed) == id
}

/// UI thread: tell an open settings page that shell state changed. An event,
/// not polling; the page then asks for the state again.
pub fn notify_state() {
    let section = SECTION.lock().unwrap().clone();
    if let Some(frame) = section.and_then(|b| b.main_frame())
        && CefString::from(&frame.url())
            .to_string()
            .starts_with(SECTION_URL)
    {
        frame.execute_java_script(
            Some(&CefString::from(
                "document.dispatchEvent(new Event('chrominimum-state'))",
            )),
            Some(&CefString::from(SECTION_URL)),
            0,
        );
    }
    let Some(frame) = browser().and_then(|b| b.main_frame()) else {
        return;
    };
    if !CefString::from(&frame.url()).to_string().starts_with(URL) {
        return;
    }
    frame.execute_java_script(
        Some(&CefString::from(
            "document.dispatchEvent(new Event('chrominimum-state'))",
        )),
        Some(&CefString::from(URL)),
        0,
    );
}

const PRIVACY: &str = "chrome://settings/privacy";
const PERFORMANCE: &str = "chrome://settings/performance";

fn on_page(url: &str, page: &str) -> bool {
    let path = url.split(['?', '#']).next().unwrap_or_default();
    path == URL || matches!(path.strip_prefix(page), Some("" | "/"))
}

// Run once per settings document. The WebUI switches sections using history,
// without loading another document. Never interpolate data into this script.
pub fn attach_controls(frame: &Frame, url: &str) {
    if url.starts_with("chrome://settings/") {
        frame.execute_java_script(
            Some(&CefString::from(PROTECTION)),
            Some(&CefString::from(ENGINE_SETTINGS)),
            0,
        );
    }
}

// A history traversal can change location in the renderer before the IO
// thread sees the new frame URL. Read privileged state only after commit.
pub fn route_committed(frame: &Frame, url: &str) {
    if url.starts_with("chrome://settings/") {
        frame.execute_java_script(
            Some(&CefString::from(
                "document.dispatchEvent(new Event('chrominimum-route'))",
            )),
            Some(&CefString::from(ENGINE_SETTINGS)),
            0,
        );
    }
}

/// May be called by the list updater off the UI thread.
pub fn notify_protection() {
    let mut task = ProtectionChanged::new();
    post_task(ThreadId::UI, Some(&mut task));
}

wrap_task! {
    struct ProtectionChanged;
    impl Task {
        fn execute(&self) {
            let section = PRIVACY_SECTION.lock().unwrap().clone();
            for b in [section, browser()].into_iter().flatten() {
                if b.is_valid() != 0
                    && let Some(frame) = b.main_frame()
                    && on_page(&CefString::from(&frame.url()).to_string(), PRIVACY)
                {
                    frame.execute_java_script(
                        Some(&CefString::from(
                            "document.dispatchEvent(new Event('chrominimum-protection'))",
                        )),
                        Some(&CefString::from(&frame.url())), 0,
                    );
                }
            }
        }
    }
}

pub fn register_scheme(registrar: Option<&mut SchemeRegistrar>) {
    use sys::cef_scheme_options_t as o;
    let Some(registrar) = registrar else { return };
    // Standard and secure like chrome://; no CORS, so web pages cannot fetch
    // it, and display-isolated, so they cannot link or frame it either.
    let mut options = o::CEF_SCHEME_OPTION_STANDARD as i32
        | o::CEF_SCHEME_OPTION_SECURE as i32
        | o::CEF_SCHEME_OPTION_FETCH_ENABLED as i32;
    if engine_has_section(super::cef_version()) {
        // chrome://settings asks the API cross-origin (D052): Blink would
        // refuse a display-isolated scheme to it. Only that origin gets
        // through: api_allowed and Access-Control-Allow-Origin; navigation to
        // this scheme stays limited to the settings browser (on_before_browse)
        // and assets are served only to it.
        options |= o::CEF_SCHEME_OPTION_CORS_ENABLED as i32;
    } else {
        options |= o::CEF_SCHEME_OPTION_DISPLAY_ISOLATED as i32;
    }
    registrar.add_custom_scheme(Some(&CefString::from(SCHEME)), options);
}

/// Browser process, after CefInitialize.
pub fn register_handler() -> bool {
    let mut factory = SettingsScheme::new();
    [HOST, "blocked"].into_iter().all(|host| {
        register_scheme_handler_factory(
            Some(&CefString::from(SCHEME)),
            Some(&CefString::from(host)),
            Some(&mut factory),
        ) == 1
    })
}

fn current_state() -> State {
    let shell = crate::startup::load_settings();
    let search_engines = shell.search.engines();
    let search_default = shell.search.default_id.unwrap_or_default();
    let default_browser = crate::default_browser::current_view();
    let available_locales = crate::i18n::installed_locales();
    let install_locale = std::env::var("CHROMINIMUM_INSTALL_LOCALE").ok();
    let ui_locale_restart_required = crate::i18n::restart_required(
        shell.ui_locale,
        install_locale.as_deref(),
        &available_locales,
    );
    let state = State {
        version: env!("CARGO_PKG_VERSION").to_owned(),
        engine: super::cef_version().to_owned(),
        startup_mode: shell.mode.as_str().to_owned(),
        startup_urls: shell.urls,
        search_default,
        search_prompt: SEARCH_PROMPT.load(Ordering::Relaxed),
        search_engines,
        default_browser_status: default_browser.status.to_owned(),
        default_browser_label: default_browser.label.to_owned(),
        default_browser_hint: default_browser.hint.to_owned(),
        default_browser_can_open: default_browser.can_open_settings,
        ui_locale_pref: shell.ui_locale.as_str().to_owned(),
        ui_locale_active: crate::i18n::active().cef_code().to_owned(),
        ui_locale_available: available_locales.into_iter().map(str::to_owned).collect(),
        ui_locale_restart_required,
        new_tab_position: shell.new_tab_position.as_str().to_owned(),
        ..Default::default()
    };
    #[cfg(target_os = "windows")]
    let state = {
        let mut state = state;
        if let Some(launcher) = super::core_updates::launcher() {
            state.prewarm_available = true;
            state.prewarm_on =
                super::login_prewarm::enabled(launcher, super::SMOKE_LOG.get().is_some());
        }
        state
    };
    state
}

/// Runs off the UI and IO threads (CefResourceHandler::Open).
fn execute(call: Call) -> String {
    match call {
        Call::State => {}
        Call::ProtectionState | Call::ProtectionConsent(_) | Call::ProtectionUpdate => {
            use crate::local_protection as guard;
            let ok = match call {
                Call::ProtectionConsent(on) => guard::set_consent(on),
                Call::ProtectionUpdate => guard::update_now(),
                _ => true,
            };
            return protection_json(ok, &guard::status());
        }
        Call::Prewarm(on) => {
            #[cfg(target_os = "windows")]
            if let Some(launcher) = super::core_updates::launcher() {
                let test = super::SMOKE_LOG.get().is_some();
                let saved = super::login_prewarm::set(launcher, on, test);
                super::smoke_event(&format!(
                    "settings_api; call=prewarm; on={}; saved={saved}",
                    super::login_prewarm::enabled(launcher, test)
                ));
            }
            #[cfg(not(target_os = "windows"))]
            let _ = on;
        }
        Call::StartupMode(mode) => {
            let saved = crate::startup::set_mode(mode);
            super::smoke_event(&format!(
                "settings_api; call=startup; mode={}; saved={saved}",
                mode.as_str()
            ));
        }
        Call::StartupUrls(body) => {
            let (saved, accepted, rejected) = crate::startup::set_urls_from_lines(&body);
            super::smoke_event(&format!(
                "settings_api; call=startup_urls; accepted={accepted}; rejected={rejected}; saved={saved}"
            ));
        }
        Call::SearchDefault(id) => {
            let target = (id != "none").then_some(id.as_str());
            let saved = crate::startup::set_search_default(target);
            if saved {
                SEARCH_PROMPT.store(false, Ordering::Relaxed);
                let mut task = RefreshSearchSwitchers::new(crate::tabs::SearchChange::Updated);
                post_task(ThreadId::UI, Some(&mut task));
            }
            super::smoke_event(&format!(
                "settings_api; call=search_default; id={id}; saved={saved}"
            ));
        }
        Call::SearchAdd(body) => {
            let mut parts = body.split('\n').map(|s| s.trim_end_matches('\r'));
            let name = parts.next().unwrap_or_default();
            let keyword = parts.next().unwrap_or_default();
            let url = parts.next().unwrap_or_default();
            match crate::startup::add_custom_search_engine(name, keyword, url) {
                Ok(saved) => {
                    if saved {
                        let mut task =
                            RefreshSearchSwitchers::new(crate::tabs::SearchChange::Updated);
                        post_task(ThreadId::UI, Some(&mut task));
                    }
                    super::smoke_event(&format!(
                        "settings_api; call=search_add; ok={saved}; reason={}",
                        if saved { "ok" } else { "save_failed" }
                    ));
                }
                Err(err) => {
                    super::smoke_event(&format!(
                        "settings_api; call=search_add; ok=false; reason={}",
                        err.as_str()
                    ));
                }
            }
        }
        Call::SearchRemove(id) => {
            let removed = crate::startup::remove_custom_search_engine(&id);
            if removed {
                let mut task =
                    RefreshSearchSwitchers::new(crate::tabs::SearchChange::Removed(id.clone()));
                post_task(ThreadId::UI, Some(&mut task));
            }
            super::smoke_event(&format!(
                "settings_api; call=search_remove; id={id}; removed={removed}"
            ));
        }
        Call::DefaultBrowserOpen => {
            let smoke = super::SMOKE_LOG.get().is_some();
            let (opened, uri) = crate::default_browser::open_system_settings(smoke);
            super::smoke_event(&format!(
                "settings_api; call=default_browser_open; opened={opened}; dry_run={smoke}; uri={uri}"
            ));
        }
        Call::UiLocale(pref) => {
            let saved = crate::startup::set_ui_locale(pref);
            super::smoke_event(&format!(
                "settings_api; call=ui_locale; pref={}; saved={saved}",
                pref.as_str()
            ));
        }
        Call::NewTabPosition(pos) => {
            let saved = crate::startup::set_new_tab_position(pos);
            super::smoke_event(&format!(
                "settings_api; call=new_tab_position; pos={}; saved={saved}",
                pos.as_str()
            ));
        }
        Call::ShellReset => {
            let protection_ok = crate::local_protection::set_consent(false);
            notify_protection();
            let settings_ok = crate::startup::reset_all();
            let window_ok = super::reset_window_size();
            SEARCH_PROMPT.store(false, Ordering::Relaxed);
            let mut task = RefreshSearchSwitchers::new(crate::tabs::SearchChange::Reset);
            post_task(ThreadId::UI, Some(&mut task));
            #[cfg(target_os = "windows")]
            let prewarm_ok = match super::core_updates::launcher() {
                Some(launcher) => {
                    super::login_prewarm::set(launcher, false, super::SMOKE_LOG.get().is_some())
                }
                None => true,
            };
            #[cfg(not(target_os = "windows"))]
            let prewarm_ok = true;
            let ok = settings_ok && window_ok && prewarm_ok && protection_ok;
            super::smoke_event(&format!(
                "settings_api; call=shell_reset; settings={settings_ok}; window={window_ok}; prewarm={prewarm_ok}; ok={ok}"
            ));
        }
        Call::Open(_) => {
            let mut task = UiCall::new(call);
            post_task(ThreadId::UI, Some(&mut task));
        }
    }
    state_json(&current_state())
}

wrap_task! {
    struct RefreshSearchSwitchers { change: crate::tabs::SearchChange }
    impl Task {
        fn execute(&self) {
            crate::tabs::refresh_all_search_switchers(&self.change);
        }
    }
}

wrap_task! {
    struct UiCall { call: Call }
    impl Task {
        fn execute(&self) {
            if let Call::Open(url) = self.call {
                let Some(frame) = browser().and_then(|b| b.main_frame()) else { return };
                frame.load_url(Some(&CefString::from(url)));
                super::smoke_event(&format!("settings_api; call=open; url={url}"));
            }
        }
    }
}

#[derive(Default)]
struct Reply {
    status: i32,
    mime: &'static str,
    asset: bool,
    notice: bool,
    /// Access-Control-Allow-Origin for an allowed engine settings call.
    cors: bool,
    /// An allowed API call, run once in Open.
    pending: Option<Call>,
    body: Vec<u8>,
    offset: usize,
}

// Never execute a settings mutation with a truncated or lossy request body.
fn read_post_body(request: &Request, max_bytes: usize) -> Result<String, i32> {
    let Some(post_data) = request.post_data() else {
        // Removing the last startup URL sends an empty body.
        return Ok(String::new());
    };
    if post_data.has_excluded_elements() != 0 {
        return Err(400);
    }
    let count = post_data.element_count();
    if count > 64 {
        return Err(413);
    }
    let mut elements = vec![None; count];
    post_data.elements(Some(&mut elements));
    if elements.len() != count {
        return Err(400);
    }
    let mut bytes = Vec::new();
    for element in elements {
        let element = element.ok_or(400)?;
        if element.get_type() != PostdataelementType::BYTES {
            return Err(400);
        }
        let available = element.bytes_count();
        if available > max_bytes - bytes.len() {
            return Err(413);
        }
        if available == 0 {
            continue;
        }
        let start = bytes.len();
        bytes.resize(start + available, 0);
        if element.bytes(available, bytes[start..].as_mut_ptr()) != available {
            return Err(400);
        }
    }
    String::from_utf8(bytes).map_err(|_| 400)
}

/// Serves one chrominimum:// request. `initiator` comes from
/// CefRequestHandler::GetResourceRequestHandler; the scheme factory has none,
/// so API calls that reach it are refused.
fn handler(
    browser: Option<&mut Browser>,
    frame: Option<&mut Frame>,
    request: Option<&mut Request>,
    initiator: &str,
) -> Option<ResourceHandler> {
    let request = request?;
    let method = CefString::from(&request.method()).to_string();
    let url = CefString::from(&request.url()).to_string();
    let settings = browser
        .as_deref()
        .is_some_and(|b| is_settings_browser(b.identifier()));
    let mut reply = Reply {
        status: 404,
        mime: "text/plain",
        ..Default::default()
    };
    let main = frame.as_deref().is_some_and(|f| f.is_main() != 0);
    if main && method == "GET" && url == crate::local_protection::NOTICE {
        reply.status = 200;
        reply.mime = "text/html";
        reply.body = crate::local_protection::body().to_vec();
        reply.notice = true;
        return Some(SettingsResource::new(Arc::new(Mutex::new(reply))));
    }
    match route(&method, &url) {
        Route::Asset(mime, body) if settings => {
            reply = Reply {
                status: 200,
                mime,
                asset: true,
                body: body.to_vec(),
                ..Default::default()
            };
        }
        Route::Api(call) => {
            let required_page = match call {
                Call::ProtectionState | Call::ProtectionConsent(_) | Call::ProtectionUpdate => {
                    Some(PRIVACY)
                }
                Call::Prewarm(_) => Some(PERFORMANCE),
                _ => None,
            };
            if api_allowed(settings, main, initiator)
                && required_page.is_none_or(|page| {
                    frame
                        .as_deref()
                        .is_some_and(|f| on_page(&CefString::from(&f.url()).to_string(), page))
                })
            {
                let cors = initiator == ENGINE_SETTINGS;
                if cors && required_page == Some(PRIVACY) {
                    *PRIVACY_SECTION.lock().unwrap() = browser.cloned();
                } else if cors
                    && required_page.is_none()
                    && frame.as_deref().is_some_and(|f| {
                        on_page(&CefString::from(&f.url()).to_string(), SECTION_URL)
                    })
                {
                    *SECTION.lock().unwrap() = browser.cloned();
                }
                let pending = match call {
                    Call::StartupUrls(_) => {
                        read_post_body(request, crate::startup::MAX_STARTUP_BODY_BYTES)
                            .map(Call::StartupUrls)
                    }
                    Call::SearchAdd(_) => read_post_body(request, 8_192).map(Call::SearchAdd),
                    _ if required_page.is_some() => read_post_body(request, 0).map(|_| call),
                    other => Ok(other),
                };
                reply.cors = cors;
                match pending {
                    Ok(call) => {
                        reply.status = 200;
                        reply.mime = "application/json";
                        reply.pending = Some(call);
                    }
                    Err(status) => reply.status = status,
                }
            } else {
                reply.status = 403;
                super::smoke_event(&format!(
                    "settings_api_refused; status=403; settings_browser={settings}; main_frame={main}; initiator={initiator}"
                ));
            }
        }
        _ => {}
    }
    Some(SettingsResource::new(Arc::new(Mutex::new(reply))))
}

wrap_scheme_handler_factory! {
    struct SettingsScheme;
    impl SchemeHandlerFactory {
        fn create(&self, browser: Option<&mut Browser>, frame: Option<&mut Frame>, _scheme_name: Option<&CefString>, request: Option<&mut Request>) -> Option<ResourceHandler> {
            handler(browser, frame, request, "")
        }
    }
}

wrap_resource_request_handler! {
    struct SettingsRequest { initiator: String }
    impl ResourceRequestHandler {
        // The generated default is RV_CANCEL.
        fn on_before_resource_load(&self, _browser: Option<&mut Browser>, _frame: Option<&mut Frame>, _request: Option<&mut Request>, _callback: Option<&mut Callback>) -> ReturnValue {
            ReturnValue::CONTINUE
        }
        fn resource_handler(&self, browser: Option<&mut Browser>, frame: Option<&mut Frame>, request: Option<&mut Request>) -> Option<ResourceHandler> {
            handler(browser, frame, request, &self.initiator)
        }
    }
}

/// For CefRequestHandler::GetResourceRequestHandler on a chrominimum:// URL.
pub fn request_handler(initiator: Option<&CefString>) -> ResourceRequestHandler {
    SettingsRequest::new(initiator.map(CefString::to_string).unwrap_or_default())
}

wrap_resource_handler! {
    struct SettingsResource { reply: Arc<Mutex<Reply>> }
    impl ResourceHandler {
        fn open(&self, _request: Option<&mut Request>, handle_request: Option<&mut i32>, _callback: Option<&mut Callback>) -> i32 {
            let mut reply = self.reply.lock().unwrap();
            if let Some(call) = reply.pending.take() {
                reply.body = execute(call).into_bytes();
            }
            if let Some(handle) = handle_request { *handle = 1; }
            1
        }
        fn response_headers(&self, response: Option<&mut Response>, response_length: Option<&mut i64>, _redirect_url: Option<&mut CefString>) {
            let reply = self.reply.lock().unwrap();
            let Some(response) = response else { return };
            response.set_status(reply.status);
            response.set_mime_type(Some(&CefString::from(reply.mime)));
            response.set_charset(Some(&CefString::from("utf-8")));
            let mut headers = vec![("Cache-Control", "no-store"), ("X-Content-Type-Options", "nosniff")];
            if reply.asset { headers.push(("Content-Security-Policy", CSP)); }
            if reply.notice {
                headers.push(("Content-Security-Policy", NOTICE_CSP));
                headers.push(("Referrer-Policy", "no-referrer"));
            }
            if reply.cors { headers.push(("Access-Control-Allow-Origin", ENGINE_SETTINGS)); }
            for (name, value) in headers {
                response.set_header_by_name(Some(&CefString::from(name)), Some(&CefString::from(value)), 1);
            }
            if let Some(length) = response_length { *length = reply.body.len() as i64; }
        }
        #[allow(clippy::not_unsafe_ptr_arg_deref)]
        fn read(&self, data_out: *mut u8, bytes_to_read: i32, bytes_read: Option<&mut i32>, _callback: Option<&mut ResourceReadCallback>) -> i32 {
            let Some(bytes_read) = bytes_read else { return 0 };
            *bytes_read = 0;
            let mut reply = self.reply.lock().unwrap();
            let remaining = reply.body.len() - reply.offset;
            let count = remaining.min(usize::try_from(bytes_to_read).unwrap_or(0));
            if count == 0 || data_out.is_null() { return 0; }
            // CEF provides a writable buffer of at least bytes_to_read bytes.
            unsafe { std::ptr::copy_nonoverlapping(reply.body.as_ptr().add(reply.offset), data_out, count); }
            reply.offset += count;
            *bytes_read = count as i32;
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn routes_exact_paths() {
        assert!(matches!(route("GET", URL), Route::Asset("text/html", _)));
        assert!(matches!(
            route("GET", "chrominimum://settings/settings.js"),
            Route::Asset("text/javascript", _)
        ));
        assert_eq!(
            route("POST", "chrominimum://settings/api/state"),
            Route::Api(Call::State)
        );
        assert_eq!(
            route("POST", "chrominimum://settings/api/prewarm?on=1"),
            Route::Api(Call::Prewarm(true))
        );
        assert_eq!(
            route("POST", "chrominimum://settings/api/prewarm?on=0"),
            Route::Api(Call::Prewarm(false))
        );
        assert_eq!(
            route("POST", "chrominimum://settings/api/startup?mode=last"),
            Route::Api(Call::StartupMode(crate::startup::StartupMode::LastSession))
        );
        assert_eq!(
            route("POST", "chrominimum://settings/api/startup?mode=urls"),
            Route::Api(Call::StartupMode(crate::startup::StartupMode::Urls))
        );
        assert_eq!(
            route("POST", "chrominimum://settings/api/startup-urls"),
            Route::Api(Call::StartupUrls(String::new()))
        );
        assert_eq!(
            route("POST", "chrominimum://settings/api/search-default?id=none"),
            Route::Api(Call::SearchDefault("none".to_owned()))
        );
        assert_eq!(
            route(
                "POST",
                "chrominimum://settings/api/search-default?id=duckduckgo"
            ),
            Route::Api(Call::SearchDefault("duckduckgo".to_owned()))
        );
        assert_eq!(
            route("POST", "chrominimum://settings/api/search-add"),
            Route::Api(Call::SearchAdd(String::new()))
        );
        assert_eq!(
            route(
                "POST",
                "chrominimum://settings/api/search-remove?id=custom-1"
            ),
            Route::Api(Call::SearchRemove("custom-1".to_owned()))
        );
        assert_eq!(
            route("POST", "chrominimum://settings/api/default-browser/open"),
            Route::Api(Call::DefaultBrowserOpen)
        );
        assert_eq!(
            route("POST", "chrominimum://settings/api/ui-locale?locale=en-US"),
            Route::Api(Call::UiLocale(crate::i18n::LocalePref::EnUs))
        );
        assert_eq!(
            route("POST", "chrominimum://settings/api/ui-locale?locale=auto"),
            Route::Api(Call::UiLocale(crate::i18n::LocalePref::Auto))
        );
        assert_eq!(
            route(
                "POST",
                "chrominimum://settings/api/new-tab-position?pos=end"
            ),
            Route::Api(Call::NewTabPosition(crate::startup::NewTabPosition::End))
        );
        assert_eq!(
            route(
                "POST",
                "chrominimum://settings/api/new-tab-position?pos=after_active"
            ),
            Route::Api(Call::NewTabPosition(
                crate::startup::NewTabPosition::AfterActive
            ))
        );
        assert_eq!(
            route("POST", "chrominimum://settings/api/shell-reset"),
            Route::Api(Call::ShellReset)
        );
        assert_eq!(
            route("POST", "chrominimum://settings/api/open?target=clear"),
            Route::Api(Call::Open("chrome://settings/clearBrowserData"))
        );
    }

    #[test]
    fn refuses_other_methods_paths_and_targets() {
        for (method, url) in [
            ("GET", "chrominimum://settings/api/state"),
            ("POST", URL),
            ("POST", "chrominimum://settings/api/prewarm"),
            ("POST", "chrominimum://settings/api/prewarm?on=2"),
            ("POST", "chrominimum://settings/api/prewarm?on=1&x=1"),
            ("POST", "chrominimum://settings/api/startup"),
            ("POST", "chrominimum://settings/api/startup?mode=other"),
            ("GET", "chrominimum://settings/api/startup?mode=last"),
            ("POST", "chrominimum://settings/api/startup-urls?x=1"),
            ("POST", "chrominimum://settings/api/search-default"),
            ("POST", "chrominimum://settings/api/search-default?id=BAD!"),
            ("POST", "chrominimum://settings/api/search-add?x=1"),
            ("POST", "chrominimum://settings/api/search-remove?id=google"),
            ("GET", "chrominimum://settings/api/search-default?id=google"),
            ("GET", "chrominimum://settings/api/default-browser/open"),
            (
                "POST",
                "chrominimum://settings/api/default-browser/open?x=1",
            ),
            ("POST", "chrominimum://settings/api/ui-locale"),
            ("POST", "chrominimum://settings/api/ui-locale?locale=fr"),
            ("GET", "chrominimum://settings/api/ui-locale?locale=ru"),
            ("POST", "chrominimum://settings/api/new-tab-position"),
            (
                "POST",
                "chrominimum://settings/api/new-tab-position?pos=middle",
            ),
            ("GET", "chrominimum://settings/api/new-tab-position?pos=end"),
            ("GET", "chrominimum://settings/api/shell-reset"),
            ("POST", "chrominimum://settings/api/shell-reset?x=1"),
            ("POST", "chrominimum://settings/api/updates/check"),
            (
                "POST",
                "chrominimum://settings/api/open?target=chrome://flags/",
            ),
            ("POST", "chrominimum://settings/api/open?target=flags"),
            ("GET", "chrominimum://settings/../secret"),
            ("GET", "chrominimum://other/"),
            ("GET", "https://settings/"),
            ("GET", "chrominimum://settings/?x"),
        ] {
            assert_eq!(route(method, url), Route::NotFound, "{method} {url}");
        }
    }

    #[test]
    fn protection_uses_fixed_routes_and_exact_pages() {
        for (path, expected) in [
            ("/state", Call::ProtectionState),
            ("?on=1", Call::ProtectionConsent(true)),
            ("?on=0", Call::ProtectionConsent(false)),
            ("/update", Call::ProtectionUpdate),
        ] {
            let url = format!("{URL}api/protection{path}");
            assert_eq!(route("POST", &url), Route::Api(expected));
            assert_eq!(route("GET", &url), Route::NotFound);
        }
        for path in ["", "?on=2", "?on=1&on=0", "/update?url=https://example.org"] {
            let url = format!("{URL}api/protection{path}");
            assert_eq!(route("POST", &url), Route::NotFound);
        }
        for page in [PRIVACY, PERFORMANCE] {
            assert!(on_page(URL, page));
            assert!(on_page(page, page));
            assert!(on_page(&format!("{page}/?test#section"), page));
            assert!(on_page(&format!("{page}#section"), page));
            assert!(!on_page(&format!("{page}-other"), page));
            assert!(!on_page(&format!("{page}/child"), page));
            assert!(!on_page(SECTION_URL, page));
            assert!(!on_page("https://settings/privacy", page));
            assert!(!on_page(crate::local_protection::NOTICE, page));
        }
        assert!(!on_page(PERFORMANCE, PRIVACY));
        assert!(!on_page(PRIVACY, PERFORMANCE));
        assert!(!api_allowed(true, true, "chrominimum://blocked"));
    }

    #[test]
    fn protection_status_is_escaped_and_contains_only_list_metadata() {
        let state = crate::local_protection::Status {
            consent: true,
            revocation_failed: false,
            updating: false,
            sources: vec![crate::local_protection::SourceStatus {
                name: "<sample>",
                host: "example.org",
                timestamp: 1_700_000_000,
                failed: true,
            }],
        };
        let response = protection_json(false, &state);
        assert!(response.starts_with(r#"{"ok":false,"locale":""#));
        assert!(response.ends_with(
            r#""consent":true,"revocationFailed":false,"updating":false,"sources":[{"name":"\u003csample>","host":"example.org","timestamp":1700000000,"failed":true}]}"#
        ));
    }

    #[test]
    fn api_requires_settings_main_frame_on_this_page() {
        assert!(api_allowed(true, true, ORIGIN));
        assert!(!api_allowed(false, true, ORIGIN));
        assert!(!api_allowed(true, false, ORIGIN));
        // The engine settings section (D052): any browser, main frame only.
        assert!(api_allowed(false, true, "chrome://settings"));
        assert!(!api_allowed(false, false, "chrome://settings"));
        assert!(!api_allowed(false, true, "chrome://settings/"));
        assert!(!api_allowed(false, true, "chrome://downloads"));
        assert_eq!(
            engine_has_section("158.0.3+g8c29be2+chromium-158.0.8127.18"),
            cfg!(target_os = "windows")
        );
        assert_eq!(engine_has_section("160.1.0"), cfg!(target_os = "windows"));
        assert!(!engine_has_section("154.0.1+gabc"));
        assert!(!engine_has_section("unknown"));
        assert!(!api_allowed(true, true, "https://example.com"));
        assert!(!api_allowed(true, true, "chrominimum://settingsx"));
        assert!(!api_allowed(true, true, URL));
        assert!(!api_allowed(true, true, "null"));
        assert!(!api_allowed(true, true, ""));
    }

    #[test]
    fn recognises_internal_and_settings_addresses() {
        assert!(is_internal("chrominimum://settings/"));
        assert!(is_internal(" ChroMinimum:anything"));
        assert!(!is_internal("https://chrominimum.download/"));
        assert!(!is_internal("chrominimum"));
        assert!(is_settings_address("chrominimum://settings"));
        assert!(is_settings_address(" CHROMINIMUM://Settings/ "));
        assert!(!is_settings_address("chrominimum://settingsx"));
        assert!(!is_settings_address("chrominimum://other/"));
        assert!(!is_settings_address("settings"));
    }

    #[test]
    fn engine_pages_are_chrome_addresses() {
        for (key, url) in ENGINE_PAGES {
            assert!(url.starts_with("chrome://"), "{key}");
            assert_eq!(engine_page(key), Some(url));
        }
    }

    #[test]
    fn state_is_escaped_json() {
        let json = state_json(&State {
            prewarm_available: true,
            version: "0.0.1\"a\n".into(),
            startup_mode: "urls".into(),
            startup_urls: vec!["https://ex.test/\"a\"".into()],
            search_default: "google".into(),
            search_prompt: true,
            search_engines: vec![crate::search::EngineView {
                id: "google".into(),
                name: "Google".into(),
                keyword: "g".into(),
                url: "https://www.google.com/search?q={query}".into(),
                custom: false,
            }],
            default_browser_status: "not_default".into(),
            default_browser_label: "Статус".into(),
            default_browser_hint: "Подсказка".into(),
            default_browser_can_open: true,
            ui_locale_pref: "auto".into(),
            ui_locale_active: "ru".into(),
            ui_locale_available: vec!["en-US".into(), "ru".into()],
            ui_locale_restart_required: false,
            new_tab_position: "after_active".into(),
            ..Default::default()
        });
        assert_eq!(
            json,
            "{\"prewarmAvailable\":true,\"prewarmOn\":false,\"searchPrompt\":true,\"defaultBrowserCanOpen\":true,\"uiLocaleRestartRequired\":false,\"version\":\"0.0.1\\\"a\\u000a\",\"engine\":\"\",\"startupMode\":\"urls\",\"searchDefault\":\"google\",\"defaultBrowserStatus\":\"not_default\",\"defaultBrowserLabel\":\"Статус\",\"defaultBrowserHint\":\"Подсказка\",\"uiLocalePref\":\"auto\",\"uiLocaleActive\":\"ru\",\"newTabPosition\":\"after_active\",\"startupUrls\":[\"https://ex.test/\\\"a\\\"\"],\"searchEngines\":[{\"id\":\"google\",\"name\":\"Google\",\"keyword\":\"g\",\"url\":\"https://www.google.com/search?q={query}\",\"custom\":false}],\"uiLocaleAvailable\":[\"en-US\",\"ru\"]}"
        );
    }
}

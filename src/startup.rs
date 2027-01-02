//! Shell startup policy and lazy session persistence (D058).
//!
//! Stores user preferences (`shell-settings`) and the last session's tab list
//! (`last-session`) as plain line-based files in the data directory. Nothing
//! runs in the background; `last-session` is written only when a tracked
//! browser window closes and is deleted immediately if the mode leaves
//! `LastSession`.
use std::{
    path::{Path, PathBuf},
    sync::{
        Mutex, OnceLock,
        atomic::{AtomicU8, Ordering},
    },
};

const SETTINGS_FILE: &str = "shell-settings";
const SESSION_FILE: &str = "last-session";
// Transport guard for one settings request, independent of saved list size.
pub const MAX_STARTUP_BODY_BYTES: usize = 131_136;

static DATA_DIR: OnceLock<PathBuf> = OnceLock::new();
// A fallback blank window is not evidence that the previous session was empty.
// Keep the failure until an explicit clear, even if the file becomes readable.
#[derive(Default)]
struct SessionState {
    restore_failed: bool,
}

static IO_LOCK: Mutex<SessionState> = Mutex::new(SessionState {
    restore_failed: false,
});

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum StartupMode {
    #[default]
    Blank,
    LastSession,
    Urls,
}

impl StartupMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Blank => "blank",
            Self::LastSession => "last",
            Self::Urls => "urls",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value.trim() {
            "blank" => Some(Self::Blank),
            "last" => Some(Self::LastSession),
            "urls" => Some(Self::Urls),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum NewTabPosition {
    #[default]
    End,
    AfterActive,
}

impl NewTabPosition {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::End => "end",
            Self::AfterActive => "after_active",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value.trim() {
            "end" => Some(Self::End),
            "after_active" => Some(Self::AfterActive),
            _ => None,
        }
    }
}

static NEW_TAB_POSITION_CACHE: AtomicU8 = AtomicU8::new(0);

fn cache_new_tab_position(pos: NewTabPosition) {
    let encoded = match pos {
        NewTabPosition::End => 0,
        NewTabPosition::AfterActive => 1,
    };
    NEW_TAB_POSITION_CACHE.store(encoded, Ordering::Relaxed);
}

pub fn new_tab_position() -> NewTabPosition {
    match NEW_TAB_POSITION_CACHE.load(Ordering::Relaxed) {
        1 => NewTabPosition::AfterActive,
        _ => NewTabPosition::End,
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ShellSettings {
    pub mode: StartupMode,
    pub urls: Vec<String>,
    pub search: crate::search::SearchConfig,
    pub ui_locale: crate::i18n::LocalePref,
    pub new_tab_position: NewTabPosition,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SavedTab {
    pub url: String,
    pub title: String,
    pub pinned: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Session {
    pub active: usize,
    pub tabs: Vec<SavedTab>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LaunchPlan {
    pub active_url: String,
    /// Only an actual session restore has a page to present before first commit.
    pub restored_title: Option<String>,
    pub active_pinned: bool,
    pub before: Vec<SavedTab>,
    pub after: Vec<SavedTab>,
    pub tracks_session: bool,
}

pub fn configure(directory: PathBuf) {
    let _ = DATA_DIR.set(directory);
}

pub(crate) fn data_dir() -> Option<&'static PathBuf> {
    DATA_DIR.get()
}

fn has_scheme_prefix(url: &str, scheme: &str) -> bool {
    url.get(..scheme.len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(scheme))
}

pub fn is_restorable_url(url: &str) -> bool {
    let url = url.trim();
    if url.is_empty() || url.chars().any(|c| c.is_ascii_control()) {
        return false;
    }
    has_scheme_prefix(url, "http://")
        || has_scheme_prefix(url, "https://")
        || has_scheme_prefix(url, "file://")
}

pub fn normalize_startup_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_ascii_control()) {
        return None;
    }
    if let Some(scheme) = crate::external_protocol::scheme(trimmed)
        && scheme.len() > 1
        && !scheme.eq_ignore_ascii_case("http")
        && !scheme.eq_ignore_ascii_case("https")
        && !scheme.eq_ignore_ascii_case("file")
    {
        let rest = trimmed.split_once(':').map_or("", |(_, r)| r);
        let maybe_port = rest.split(['/', '?', '#']).next().unwrap_or_default();
        let is_port = !maybe_port.is_empty()
            && maybe_port.bytes().all(|b| b.is_ascii_digit())
            && maybe_port.parse::<u16>().is_ok();
        if !is_port {
            return None;
        }
    }
    let resolved = crate::address_input::resolve_url(trimmed, |_| false)?;
    if !has_scheme_prefix(&resolved.url, "file://")
        && !crate::address_input::has_web_host(&resolved.url)
    {
        return None;
    }
    is_restorable_url(&resolved.url).then_some(resolved.url)
}

pub fn sanitize_title(title: &str) -> String {
    let cleaned: String = title
        .chars()
        .map(|c| if c.is_ascii_control() { ' ' } else { c })
        .collect();
    cleaned.trim().to_owned()
}

pub fn fallback_title(url: &str) -> String {
    let trimmed = url.trim();
    let without_scheme = if let Some(rest) = trimmed
        .get(8..)
        .filter(|_| has_scheme_prefix(trimmed, "https://"))
    {
        rest
    } else if let Some(rest) = trimmed
        .get(7..)
        .filter(|_| has_scheme_prefix(trimmed, "http://"))
    {
        rest
    } else if let Some(rest) = trimmed
        .get(8..)
        .filter(|_| has_scheme_prefix(trimmed, "file:///"))
    {
        rest
    } else {
        trimmed
    };
    let clean = without_scheme.trim_end_matches('/');
    if clean.is_empty() {
        trimmed.to_owned()
    } else {
        clean.to_owned()
    }
}

fn parse_settings(text: &str) -> Option<ShellSettings> {
    let mut lines = text.lines();
    if lines.next().map(str::trim) != Some("version=1") {
        return None;
    }
    let mut settings = ShellSettings::default();
    for line in lines {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(mode) = line.strip_prefix("startup_mode=") {
            settings.mode = StartupMode::parse(mode)?;
        } else if let Some(url) = line.strip_prefix("startup_url=") {
            if is_restorable_url(url) {
                settings.urls.push(url.trim().to_owned());
            }
        } else if let Some(id) = line.strip_prefix("search_default=") {
            let id = id.trim();
            if crate::search::is_valid_id(id) {
                settings.search.default_id = Some(id.to_owned());
            }
        } else if let Some(raw_engine) = line.strip_prefix("search_engine=") {
            if let Some(engine) = crate::search::parse_custom_line(raw_engine)
                && !settings.search.has_engine(&engine.id)
                && !settings.search.has_keyword(&engine.keyword)
            {
                settings.search.custom.push(engine);
            }
        } else if let Some(raw_locale) = line.strip_prefix("ui_locale=") {
            settings.ui_locale = crate::i18n::LocalePref::parse(raw_locale)?;
        } else {
            let raw_pos = line.strip_prefix("new_tab_position=")?;
            settings.new_tab_position = NewTabPosition::parse(raw_pos)?;
        }
    }
    settings.search.sanitize_default();
    Some(settings)
}

pub fn format_settings(settings: &ShellSettings) -> String {
    let mut out = format!("version=1\nstartup_mode={}\n", settings.mode.as_str());
    for url in &settings.urls {
        if is_restorable_url(url) {
            out.push_str("startup_url=");
            out.push_str(url.trim());
            out.push('\n');
        }
    }
    if let Some(id) = &settings.search.default_id
        && settings.search.has_engine(id)
    {
        out.push_str("search_default=");
        out.push_str(id);
        out.push('\n');
    }
    for engine in &settings.search.custom {
        out.push_str("search_engine=");
        out.push_str(&crate::search::format_custom_line(engine));
        out.push('\n');
    }
    if settings.ui_locale != crate::i18n::LocalePref::Auto {
        out.push_str("ui_locale=");
        out.push_str(settings.ui_locale.as_str());
        out.push('\n');
    }
    if settings.new_tab_position != NewTabPosition::End {
        out.push_str("new_tab_position=");
        out.push_str(settings.new_tab_position.as_str());
        out.push('\n');
    }
    out
}

fn normalize_session_order(tabs: Vec<SavedTab>, active: usize) -> (Vec<SavedTab>, usize) {
    if tabs.is_empty() {
        return (tabs, 0);
    }
    let active = if active < tabs.len() { active } else { 0 };
    let mut pinned = Vec::new();
    let mut normal = Vec::new();
    let mut active_in_pinned = None;
    let mut active_in_normal = None;
    for (idx, tab) in tabs.into_iter().enumerate() {
        if tab.pinned {
            if idx == active {
                active_in_pinned = Some(pinned.len());
            }
            pinned.push(tab);
        } else {
            if idx == active {
                active_in_normal = Some(normal.len());
            }
            normal.push(tab);
        }
    }
    let active_slot = active_in_pinned
        .or_else(|| active_in_normal.map(|i| pinned.len() + i))
        .unwrap_or(0);
    pinned.extend(normal);
    (pinned, active_slot)
}

fn parse_session(text: &str) -> Option<Session> {
    let mut lines = text.lines();
    if lines.next().map(str::trim) != Some("version=1") {
        return None;
    }
    let mut active = 0usize;
    let mut tabs = Vec::new();
    // active= indexes the original tab and pin records. It can also appear
    // after them. A fully valid session needs no extra index allocation.
    let mut skipped = Vec::new();
    for line in lines {
        let line = line.trim_end_matches(['\r', '\n']);
        if line.trim().is_empty() {
            continue;
        }
        if let Some(raw_active) = line.strip_prefix("active=") {
            active = raw_active.trim().parse().ok()?;
        } else if let Some((pinned, rest)) = line
            .strip_prefix("pin=")
            .map(|r| (true, r))
            .or_else(|| line.strip_prefix("tab=").map(|r| (false, r)))
        {
            let (raw_url, raw_title) = rest.split_once('\t').unwrap_or((rest, ""));
            if is_restorable_url(raw_url) {
                tabs.push(SavedTab {
                    url: raw_url.trim().to_owned(),
                    title: sanitize_title(raw_title),
                    pinned,
                });
            } else {
                skipped.push(tabs.len() + skipped.len());
            }
        } else {
            return None;
        }
    }
    // Keep restoring valid records in mixed sessions. A file in which every
    // record was rejected must not be mistaken for an intentional empty list.
    if tabs.is_empty() && !skipped.is_empty() {
        return None;
    }
    let filtered_active = match skipped.binary_search(&active) {
        Ok(_) => 0, // The active URL itself was rejected, as in format_session.
        Err(before) => active - before,
    };
    let (tabs, active) = normalize_session_order(tabs, filtered_active);
    Some(Session { active, tabs })
}

pub fn format_session(session: &Session) -> String {
    let mut filtered = Vec::new();
    let mut mapped_active = None;
    for (idx, t) in session.tabs.iter().enumerate() {
        if !is_restorable_url(&t.url) {
            continue;
        }
        if idx == session.active {
            mapped_active = Some(filtered.len());
        }
        filtered.push(SavedTab {
            url: t.url.trim().to_owned(),
            title: sanitize_title(&t.title),
            pinned: t.pinned,
        });
    }
    let (filtered, active) = normalize_session_order(filtered, mapped_active.unwrap_or(0));
    let mut out = format!("version=1\nactive={active}\n");
    for tab in filtered {
        out.push_str(if tab.pinned { "pin=" } else { "tab=" });
        out.push_str(&tab.url);
        if !tab.title.is_empty() {
            out.push('\t');
            out.push_str(&tab.title);
        }
        out.push('\n');
    }
    out
}

fn write_atomic(path: &Path, content: &str) -> bool {
    write_stream(path, |file| {
        std::io::Write::write_all(file, content.as_bytes())
    })
}

pub(crate) fn write_stream(
    path: &Path,
    write: impl FnOnce(&mut std::fs::File) -> std::io::Result<()>,
) -> bool {
    let temporary = path.with_extension("tmp");
    if std::fs::File::create(&temporary)
        .and_then(|mut f| write(&mut f))
        .is_ok()
        && std::fs::rename(&temporary, path).is_ok()
    {
        return true;
    }
    let _ = std::fs::remove_file(temporary);
    false
}

// Missing files are normal on first launch. Other errors must not authorize
// overwriting settings or deleting a session based on synthetic defaults.
fn read_or_default<T: Default>(path: PathBuf, parse: fn(&str) -> Option<T>) -> Option<T> {
    match std::fs::read_to_string(path) {
        Ok(text) => parse(&text),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Some(T::default()),
        Err(_) => None,
    }
}

fn read_settings(dir: &Path) -> Option<ShellSettings> {
    read_or_default(dir.join(SETTINGS_FILE), parse_settings)
}

pub fn load_settings() -> ShellSettings {
    let _guard = IO_LOCK.lock().unwrap();
    let settings = data_dir()
        .and_then(|dir| read_settings(dir))
        .unwrap_or_default();
    cache_new_tab_position(settings.new_tab_position);
    settings
}

pub fn set_mode(mode: StartupMode) -> bool {
    let mut state = IO_LOCK.lock().unwrap();
    let Some(dir) = DATA_DIR.get() else {
        return false;
    };
    set_mode_in(dir, mode, &mut state)
}

fn set_mode_in(dir: &Path, mode: StartupMode, state: &mut SessionState) -> bool {
    let Some(mut settings) = read_settings(dir) else {
        return false;
    };
    settings.mode = mode;
    if !write_atomic(&dir.join(SETTINGS_FILE), &format_settings(&settings)) {
        return false;
    }
    if mode != StartupMode::LastSession {
        let cleared = crate::session_icons::clear(dir);
        if !clear_file(&dir.join(SESSION_FILE)) || !cleared {
            return false;
        }
        state.restore_failed = false;
    }
    true
}

pub fn set_urls_from_lines(body: &str) -> (bool, usize, usize) {
    let _guard = IO_LOCK.lock().unwrap();
    let Some(dir) = DATA_DIR.get() else {
        return (false, 0, 0);
    };
    let mut urls = Vec::new();
    let mut rejected = 0usize;
    for line in body.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        match normalize_startup_url(trimmed) {
            Some(url) => urls.push(url),
            None => rejected += 1,
        }
    }
    let accepted = urls.len();
    let Some(mut settings) = read_settings(dir) else {
        return (false, accepted, rejected);
    };
    settings.urls = urls;
    let saved = write_atomic(&dir.join(SETTINGS_FILE), &format_settings(&settings));
    (saved, accepted, rejected)
}

pub fn set_ui_locale(pref: crate::i18n::LocalePref) -> bool {
    let _guard = IO_LOCK.lock().unwrap();
    let Some(dir) = DATA_DIR.get() else {
        return false;
    };
    if let Some(code) = pref.cef_code() {
        let avail = crate::i18n::installed_locales();
        if !avail.is_empty() && !avail.contains(&code) {
            return false;
        }
    }
    let Some(mut settings) = read_settings(dir) else {
        return false;
    };
    settings.ui_locale = pref;
    write_atomic(&dir.join(SETTINGS_FILE), &format_settings(&settings))
}

pub fn set_new_tab_position(pos: NewTabPosition) -> bool {
    let _guard = IO_LOCK.lock().unwrap();
    let Some(dir) = DATA_DIR.get() else {
        return false;
    };
    let Some(mut settings) = read_settings(dir) else {
        return false;
    };
    settings.new_tab_position = pos;
    let saved = write_atomic(&dir.join(SETTINGS_FILE), &format_settings(&settings));
    if saved {
        cache_new_tab_position(pos);
    }
    saved
}

pub fn set_search_default(id: Option<&str>) -> bool {
    let _guard = IO_LOCK.lock().unwrap();
    let Some(dir) = DATA_DIR.get() else {
        return false;
    };
    let Some(mut settings) = read_settings(dir) else {
        return false;
    };
    settings.search.default_id = match id.map(str::trim) {
        None | Some("") | Some("none") => None,
        Some(valid) if settings.search.has_engine(valid) => Some(valid.to_owned()),
        Some(_) => return false,
    };
    write_atomic(&dir.join(SETTINGS_FILE), &format_settings(&settings))
}

pub fn add_custom_search_engine(
    name: &str,
    keyword: &str,
    url: &str,
) -> Result<bool, crate::search::AddError> {
    let _guard = IO_LOCK.lock().unwrap();
    let Some(dir) = DATA_DIR.get() else {
        return Ok(false);
    };
    let Some(mut settings) = read_settings(dir) else {
        return Ok(false);
    };
    settings.search.add_custom(name, keyword, url)?;
    Ok(write_atomic(
        &dir.join(SETTINGS_FILE),
        &format_settings(&settings),
    ))
}

pub fn remove_custom_search_engine(id: &str) -> bool {
    let _guard = IO_LOCK.lock().unwrap();
    let Some(dir) = DATA_DIR.get() else {
        return false;
    };
    let Some(mut settings) = read_settings(dir) else {
        return false;
    };
    if !settings.search.remove_custom(id) {
        return false;
    }
    write_atomic(&dir.join(SETTINGS_FILE), &format_settings(&settings))
}

pub fn save_session(session: &Session, icons: &crate::session_icons::Cache) {
    let state = IO_LOCK.lock().unwrap();
    if let Some(dir) = DATA_DIR.get() {
        save_session_in(dir, session, &state, icons);
    }
}

fn save_session_in(
    dir: &Path,
    session: &Session,
    state: &SessionState,
    icons: &crate::session_icons::Cache,
) {
    if state.restore_failed || read_settings(dir).is_none_or(|s| s.mode != StartupMode::LastSession)
    {
        return;
    }
    let path = dir.join(SESSION_FILE);
    let formatted = format_session(session);
    if !formatted.contains("\ntab=") && !formatted.contains("\npin=") {
        clear_file(&path);
        crate::session_icons::clear(dir);
        return;
    }
    if write_atomic(&path, &formatted) {
        icons.save(dir);
    }
}

fn remove_if_exists(path: &Path) -> bool {
    match std::fs::remove_file(path) {
        Ok(()) => true,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => true,
        Err(_) => false,
    }
}

pub(crate) fn clear_file(path: &Path) -> bool {
    let removed = remove_if_exists(path);
    remove_if_exists(&path.with_extension("tmp")) && removed
}

fn reset_all_in(dir: &Path) -> bool {
    let ok_settings = clear_file(&dir.join(SETTINGS_FILE));
    let ok_icons = crate::session_icons::clear(dir);
    let ok_session = clear_file(&dir.join(SESSION_FILE)) && ok_icons;
    cache_new_tab_position(NewTabPosition::End);
    ok_settings && ok_session
}

pub fn reset_all() -> bool {
    let mut state = IO_LOCK.lock().unwrap();
    let Some(dir) = DATA_DIR.get() else {
        cache_new_tab_position(NewTabPosition::End);
        return false;
    };
    let cleared = reset_all_in(dir);
    if cleared {
        state.restore_failed = false;
    }
    cleared
}

pub fn resolve_launch_from(
    cli_url: &str,
    settings: &ShellSettings,
    session: &Session,
) -> LaunchPlan {
    let single = |url: &str, tracks_session| LaunchPlan {
        active_url: url.to_owned(),
        restored_title: None,
        active_pinned: false,
        before: Vec::new(),
        after: Vec::new(),
        tracks_session,
    };
    if !cli_url.trim().is_empty() {
        return single(cli_url, false);
    }
    match settings.mode {
        StartupMode::LastSession if !session.tabs.is_empty() => {
            let idx = session.active.min(session.tabs.len() - 1);
            let active = &session.tabs[idx];
            let title =
                if active.title.is_empty() || active.title.eq_ignore_ascii_case("about:blank") {
                    fallback_title(&active.url)
                } else {
                    active.title.clone()
                };
            LaunchPlan {
                active_url: active.url.clone(),
                restored_title: Some(title),
                active_pinned: active.pinned,
                before: session.tabs[..idx].to_vec(),
                after: session.tabs[idx + 1..].to_vec(),
                tracks_session: true,
            }
        }
        StartupMode::Urls if !settings.urls.is_empty() => LaunchPlan {
            after: settings.urls[1..]
                .iter()
                .map(|url| SavedTab {
                    url: url.clone(),
                    title: fallback_title(url),
                    pinned: false,
                })
                .collect(),
            ..single(&settings.urls[0], true)
        },
        _ => single("about:blank", true),
    }
}

pub fn resolve_launch(cli_url: &str) -> LaunchPlan {
    let mut state = IO_LOCK.lock().unwrap();
    if let Some(dir) = DATA_DIR.get() {
        return resolve_launch_in(dir, cli_url, &mut state);
    }
    resolve_launch_from(cli_url, &ShellSettings::default(), &Session::default())
}

fn resolve_launch_in(dir: &Path, cli_url: &str, state: &mut SessionState) -> LaunchPlan {
    let settings = read_settings(dir);
    state.restore_failed = settings.is_none();
    let settings = settings.unwrap_or_default();
    cache_new_tab_position(settings.new_tab_position);
    let session = if cli_url.trim().is_empty() && settings.mode == StartupMode::LastSession {
        let loaded = read_or_default(dir.join(SESSION_FILE), parse_session);
        state.restore_failed = loaded.is_none();
        loaded.unwrap_or_default()
    } else {
        Session::default()
    };
    resolve_launch_from(cli_url, &settings, &session)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restorable_url_filters_internal_and_control_chars() {
        assert!(is_restorable_url("https://example.com/"));
        assert!(is_restorable_url("HTTP://127.0.0.1:8080/a"));
        assert!(is_restorable_url("file:///C:/test.html"));
        assert!(!is_restorable_url(""));
        assert!(!is_restorable_url("about:blank"));
        assert!(!is_restorable_url("chrome://settings/chrominimum"));
        assert!(!is_restorable_url("chrominimum://settings/"));
        assert!(!is_restorable_url("javascript:alert(1)"));
        assert!(!is_restorable_url("data:text/html,hi"));
        assert!(!is_restorable_url("https://example.com/\nbad"));
        let overlong = format!("https://example.com/{}", "a".repeat(8192));
        assert!(is_restorable_url(&overlong));
    }

    #[test]
    fn normalize_startup_url_accepts_domains_and_rejects_schemes() {
        assert_eq!(
            normalize_startup_url("example.com"),
            Some("https://example.com".to_owned())
        );
        assert_eq!(
            normalize_startup_url("  http://localhost:3000/app  "),
            Some("http://localhost:3000/app".to_owned())
        );
        assert_eq!(
            normalize_startup_url("C:\\docs\\readme.html"),
            Some("file:///C:/docs/readme.html".to_owned())
        );
        for invalid in [
            "https://",
            "http://?q=x",
            "https://:8080/",
            "https://user@/",
        ] {
            assert_eq!(normalize_startup_url(invalid), None);
        }
        for valid in ["https://router", "http://[::1]:80/", "file:///C:/a.pdf"] {
            assert_eq!(normalize_startup_url(valid).as_deref(), Some(valid));
        }
        assert_eq!(normalize_startup_url("chrome://settings"), None);
        assert_eq!(normalize_startup_url("about:blank"), None);
        assert_eq!(normalize_startup_url("javascript:alert(1)"), None);
        assert_eq!(
            normalize_startup_url("https://a.test\nhttps://b.test"),
            None
        );
    }

    #[test]
    fn settings_roundtrip_and_corrupt_fallback() {
        let mut search = crate::search::SearchConfig::default();
        let custom = search
            .add_custom("Local", "loc", "http://127.0.0.1:8080/search?q={query}")
            .unwrap();
        search.default_id = Some(custom.id);
        let settings = ShellSettings {
            mode: StartupMode::Urls,
            urls: vec![
                "https://example.com/".to_owned(),
                "http://127.0.0.1:8080/".to_owned(),
            ],
            search,
            ui_locale: crate::i18n::LocalePref::EnUs,
            new_tab_position: NewTabPosition::AfterActive,
        };
        let encoded = format_settings(&settings);
        assert!(encoded.contains("new_tab_position=after_active\n"));
        assert_eq!(parse_settings(&encoded), Some(settings));
        let default_encoded = format_settings(&ShellSettings::default());
        assert!(!default_encoded.contains("new_tab_position="));
        for invalid in [
            "",
            "version=99\nstartup_mode=last\n",
            "version=1\nstartup_mode=bogus\n",
            "version=1\nui_locale=fr\n",
            "version=1\nnew_tab_position=middle\n",
            "version=1\nunknown=1\n",
        ] {
            assert_eq!(parse_settings(invalid), None);
        }
        let missing_default = parse_settings("version=1\nsearch_default=custom-99\n").unwrap();
        assert_eq!(missing_default.search.default_id, None);
    }

    #[test]
    fn large_sessions_keep_the_last_active_tab_and_load_only_that_tab() {
        use std::fmt::Write as _;

        let settings = ShellSettings {
            mode: StartupMode::LastSession,
            ..Default::default()
        };
        for count in [1usize, 63, 64, 65, 9000, 9001, 12000] {
            let last = count - 1;
            let mut text = format!("version=1\nactive={last}\n");
            for i in 0..count {
                let kind = if i < 2 { "pin" } else { "tab" };
                writeln!(text, "{kind}=https://example.test/{i}\tТест {i}").unwrap();
            }
            let session = parse_session(&text).unwrap();
            assert_eq!(session.tabs.len(), count);
            assert_eq!(session.active, last);
            assert_eq!(format_session(&session), text);

            let plan = resolve_launch_from("", &settings, &session);
            assert_eq!(plan.active_url, format!("https://example.test/{last}"));
            assert_eq!(plan.active_pinned, last < 2);
            assert_eq!(plan.before, session.tabs[..last]);
            assert!(plan.after.is_empty());
        }
    }

    #[test]
    fn long_session_and_large_settings_roundtrip() {
        let url = format!("https://example.test/{}", "a".repeat(9000));
        let title = "abc".repeat(300);
        let session = parse_session(&format!("version=1\nactive=0\ntab={url}\t{title}\n")).unwrap();
        assert_eq!(session.tabs[0].title, title);
        assert_eq!(session.tabs[0].url, url);
        assert_eq!(parse_session(&format_session(&session)), Some(session));
        let mut settings = ShellSettings::default();
        for i in 0..48 {
            settings.urls.push(format!("{url}/{i}"));
            settings
                .search
                .add_custom(
                    &title,
                    &format!("longkeywordlongkeyword{i}"),
                    &format!("https://example.test/{}?q=%s", "a".repeat(3000)),
                )
                .unwrap();
        }
        let saved = format_settings(&settings);
        let restored = parse_settings(&saved).unwrap();
        assert_eq!(restored.urls, settings.urls);
        assert_eq!(restored.search.custom.len(), 48);
        assert_eq!(format_settings(&restored), saved);
    }

    #[test]
    fn active_record_survives_filtering_then_pinned_reordering() {
        let records = format!(
            "tab=https://first.test/\npin=javascript:bad\ntab=data:text/plain,{}\n\
             tab=https://active.test/\npin=https://pinned.test/\ntab=https://last.test/\n",
            "a".repeat(8192)
        );
        for (active, expected) in [(3, 2), (4, 0), (5, 3), (1, 1), (2, 1), (99, 1)] {
            let session = parse_session(&format!("version=1\n{records}active={active}\n")).unwrap();
            assert_eq!(session.tabs.len(), 4);
            assert_eq!(session.active, expected);
            assert_eq!(session.tabs[2].url, "https://active.test/");
            assert_eq!(parse_session(&format_session(&session)), Some(session));
        }
    }

    #[test]
    fn session_roundtrip_clamps_active_and_sanitizes_titles() {
        let session = Session {
            active: 1,
            tabs: vec![
                SavedTab {
                    url: "https://a.test/".to_owned(),
                    title: "Tab A\twith\ncontrols".to_owned(),
                    pinned: false,
                },
                SavedTab {
                    url: "http://b.test/".to_owned(),
                    title: "Tab B".to_owned(),
                    pinned: false,
                },
            ],
        };
        let parsed = parse_session(&format_session(&session)).unwrap();
        assert_eq!(parsed.active, 1);
        assert_eq!(parsed.tabs[0].title, "Tab A with controls");
        assert_eq!(parsed.tabs[1].url, "http://b.test/");

        let out_of_range = parse_session("version=1\nactive=9\ntab=https://a.test/\tA\n").unwrap();
        assert_eq!(out_of_range.active, 0);
        assert_eq!(out_of_range.tabs.len(), 1);
        assert!(!out_of_range.tabs[0].pinned);
    }

    #[test]
    fn session_roundtrip_preserves_pinned_and_normalizes_order() {
        let session = Session {
            active: 2,
            tabs: vec![
                SavedTab {
                    url: "https://normal-1.test/".to_owned(),
                    title: "Normal 1".to_owned(),
                    pinned: false,
                },
                SavedTab {
                    url: "https://pin-1.test/".to_owned(),
                    title: "Pin 1".to_owned(),
                    pinned: true,
                },
                SavedTab {
                    url: "https://normal-2.test/".to_owned(),
                    title: "Normal 2".to_owned(),
                    pinned: false,
                },
                SavedTab {
                    url: "https://pin-2.test/".to_owned(),
                    title: "Pin 2".to_owned(),
                    pinned: true,
                },
            ],
        };
        let encoded = format_session(&session);
        assert!(encoded.contains("\npin=https://pin-1.test/\tPin 1\n"));
        assert!(encoded.contains("\ntab=https://normal-2.test/\tNormal 2\n"));
        let decoded = parse_session(&encoded).unwrap();
        assert_eq!(decoded.active, 3);
        assert_eq!(
            decoded
                .tabs
                .iter()
                .map(|t| (t.url.as_str(), t.pinned))
                .collect::<Vec<_>>(),
            vec![
                ("https://pin-1.test/", true),
                ("https://pin-2.test/", true),
                ("https://normal-1.test/", false),
                ("https://normal-2.test/", false),
            ]
        );

        // Pinned-only session keeps pin= lines and active=0.
        let pinned_only = Session {
            active: 0,
            tabs: vec![SavedTab {
                url: "https://only-pin.test/".to_owned(),
                title: "Only Pin".to_owned(),
                pinned: true,
            }],
        };
        let encoded_only = format_session(&pinned_only);
        assert!(encoded_only.contains("\npin="));
        assert!(!encoded_only.contains("\ntab="));
        assert_eq!(parse_session(&encoded_only), Some(pinned_only));
    }

    #[test]
    fn resolve_launch_handles_cli_blank_last_and_urls() {
        let settings_last = ShellSettings {
            mode: StartupMode::LastSession,
            urls: vec!["https://u.test/".to_owned()],
            ..Default::default()
        };
        let session = Session {
            active: 1,
            tabs: vec![
                SavedTab {
                    url: "https://a.test/".to_owned(),
                    title: "A".to_owned(),
                    pinned: true,
                },
                SavedTab {
                    url: "https://b.test/".to_owned(),
                    title: "B".to_owned(),
                    pinned: true,
                },
                SavedTab {
                    url: "https://c.test/".to_owned(),
                    title: "C".to_owned(),
                    pinned: false,
                },
            ],
        };
        let cli = resolve_launch_from("https://cli.test/", &settings_last, &session);
        assert_eq!(cli.active_url, "https://cli.test/");
        assert_eq!(cli.restored_title, None);
        assert!(!cli.active_pinned);
        assert!(!cli.tracks_session);
        assert!(cli.before.is_empty() && cli.after.is_empty());

        let last = resolve_launch_from("", &settings_last, &session);
        assert!(last.tracks_session);
        assert_eq!(last.active_url, "https://b.test/");
        assert_eq!(last.restored_title.as_deref(), Some("B"));
        assert!(last.active_pinned);
        assert_eq!(last.before.len(), 1);
        assert_eq!(last.after.len(), 1);
        assert!(last.before[0].pinned);
        assert!(!last.after[0].pinned);
        assert_eq!(last.before[0].url, "https://a.test/");
        assert_eq!(last.after[0].url, "https://c.test/");

        let empty_last = resolve_launch_from("", &settings_last, &Session::default());
        assert_eq!(empty_last.active_url, "about:blank");
        assert_eq!(empty_last.restored_title, None);
        assert!(!empty_last.active_pinned);
        assert!(empty_last.tracks_session);

        let settings_urls = ShellSettings {
            mode: StartupMode::Urls,
            urls: vec!["https://u1.test/".to_owned(), "https://u2.test/".to_owned()],
            ..Default::default()
        };
        let urls = resolve_launch_from("", &settings_urls, &session);
        assert!(urls.tracks_session);
        assert_eq!(urls.active_url, "https://u1.test/");
        assert_eq!(urls.restored_title, None);
        assert!(!urls.active_pinned);
        assert!(urls.before.is_empty());
        assert_eq!(urls.after.len(), 1);
        assert!(!urls.after[0].pinned);
        assert_eq!(urls.after[0].url, "https://u2.test/");
        assert_eq!(urls.after[0].title, "u2.test");

        let blank = resolve_launch_from("", &ShellSettings::default(), &session);
        assert!(blank.tracks_session);
        assert!(!blank.active_pinned);
        assert_eq!(blank.active_url, "about:blank");
        assert_eq!(blank.restored_title, None);

        for title in ["", "about:blank"] {
            let mut untitled = session.clone();
            untitled.tabs[1].title = title.to_owned();
            let plan = resolve_launch_from("", &settings_last, &untitled);
            assert_eq!(plan.restored_title.as_deref(), Some("b.test"));
        }
    }

    fn test_directory(name: &str) -> PathBuf {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("chrominimum-{name}-test-{unique}"));
        std::fs::create_dir(&dir).unwrap();
        dir
    }

    #[test]
    fn failed_restore_preserves_files_even_after_a_transient_read_error() {
        let dir = test_directory("restore");
        let settings = dir.join(SETTINGS_FILE);
        let session = dir.join(SESSION_FILE);
        let last = "version=1\nstartup_mode=last\n";
        let original = "version=1\nactive=0\npin=https://saved.test/\n";
        let other = parse_session("version=1\nactive=0\ntab=https://other.test/\n").unwrap();
        let mut state = SessionState::default();
        for (prefs, tabs) in [
            ("version=2\nstartup_mode=last\n", original),
            (last, "version=1\nactive=?\ntab=https://saved.test/\n"),
            (last, "version=1\nactive=0\ntab=javascript:bad\n"),
            (last, ""),
        ] {
            std::fs::write(&settings, prefs).unwrap();
            std::fs::write(&session, tabs).unwrap();
            let plan = resolve_launch_in(&dir, "", &mut state);
            assert_eq!(plan.active_url, "about:blank");
            assert!(state.restore_failed);
            save_session_in(&dir, &Session::default(), &state, &Default::default());
            assert_eq!(std::fs::read_to_string(&settings).unwrap(), prefs);
            assert_eq!(std::fs::read_to_string(&session).unwrap(), tabs);
            std::fs::write(&settings, last).unwrap();
            std::fs::write(&session, original).unwrap();
            save_session_in(&dir, &other, &state, &Default::default());
            assert_eq!(std::fs::read_to_string(&session).unwrap(), original);
        }
        // An explicit clear releases protection for a fresh opt-in.
        assert!(set_mode_in(&dir, StartupMode::Blank, &mut state));
        assert!(!session.exists());
        assert!(set_mode_in(&dir, StartupMode::LastSession, &mut state));
        save_session_in(&dir, &other, &state, &Default::default());
        assert_eq!(
            std::fs::read_to_string(&session).unwrap(),
            format_session(&other)
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn session_deletion_requires_valid_settings_and_reports_io_errors() {
        let dir = test_directory("clear");
        let settings = dir.join(SETTINGS_FILE);
        let session = dir.join(SESSION_FILE);
        let mut state = SessionState::default();
        assert!(set_mode_in(&dir, StartupMode::LastSession, &mut state));
        let plan = resolve_launch_in(&dir, "", &mut state);
        assert_eq!(plan.active_url, "about:blank");
        assert!(!state.restore_failed);
        let empty = Session::default();
        std::fs::write(&session, format_session(&empty)).unwrap();
        std::fs::write(&settings, [0xff]).unwrap();
        save_session_in(&dir, &empty, &state, &Default::default());
        assert!(session.is_file());
        assert!(!set_mode_in(&dir, StartupMode::Blank, &mut state));
        assert_eq!(std::fs::read(&settings).unwrap(), [0xff]);
        std::fs::write(&settings, "version=1\nstartup_mode=last\n").unwrap();
        save_session_in(&dir, &empty, &state, &Default::default());
        assert!(!session.exists());

        // A directory is never a readable session or a deletable session file.
        std::fs::create_dir(&session).unwrap();
        resolve_launch_in(&dir, "", &mut state);
        assert!(state.restore_failed);
        assert!(!set_mode_in(&dir, StartupMode::Blank, &mut state));
        assert!(session.is_dir());
        std::fs::remove_dir(&session).unwrap();
        std::fs::create_dir(session.with_extension("tmp")).unwrap();
        assert!(!set_mode_in(&dir, StartupMode::Blank, &mut state));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn reset_all_in_removes_settings_and_session_and_resets_cache() {
        let dir = test_directory("reset");
        let settings_path = dir.join(SETTINGS_FILE);
        let session_path = dir.join(SESSION_FILE);
        std::fs::write(
            &settings_path,
            "version=1\nstartup_mode=urls\nnew_tab_position=after_active\n",
        )
        .unwrap();
        std::fs::write(&settings_path.with_extension("tmp"), "stale").unwrap();
        std::fs::write(
            &session_path,
            "version=1\nactive=0\ntab=https://example.com/\tEx\n",
        )
        .unwrap();
        std::fs::write(&session_path.with_extension("tmp"), "stale").unwrap();

        cache_new_tab_position(NewTabPosition::AfterActive);
        assert_eq!(new_tab_position(), NewTabPosition::AfterActive);

        assert!(reset_all_in(&dir));
        assert!(!settings_path.exists());
        assert!(!settings_path.with_extension("tmp").exists());
        assert!(!session_path.exists());
        assert!(!session_path.with_extension("tmp").exists());
        assert_eq!(new_tab_position(), NewTabPosition::End);
        // Idempotent when files are already missing.
        assert!(reset_all_in(&dir));

        let _ = std::fs::remove_dir_all(&dir);
    }
}

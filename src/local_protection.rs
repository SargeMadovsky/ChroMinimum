//! Local protection is always present. Only the independent refresh is opt-in.
mod rules;
mod update;

use cef::*;
use rules::{FEEDS, version};
use std::cell::RefCell;
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};
use url::Url;

pub const NOTICE: &str = "chrominimum://blocked/";
pub fn body() -> &'static [u8] {
    macro_rules! page {
        ($title:literal, $message:literal) => {
            concat!(r#"<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><title>"#,$title,r#"</title>
<style>
:root{color-scheme:light dark}body{margin:0;display:grid;min-height:100vh;place-items:center;font:16px/1.55 system-ui}
main{max-width:32rem;padding:2rem}h1{font-size:1.8rem;line-height:1.18;letter-spacing:-.025em}p{opacity:.8}
b{display:inline-grid;place-items:center;background:#b43528;color:white;height:3rem;width:3rem;border-radius:50%;font-size:1.7rem}
small{font-weight:600;letter-spacing:.04em;opacity:.7;display:block;margin-top:3rem}
</style><main><b aria-hidden="true">!</b><h1>"#,$title,"</h1><p>",$message,"</p><small>ChroMinimum</small></main>").as_bytes()
        }
    }
    match (crate::protection_privacy::ready(), crate::i18n::is_en()) {
        (true, false) => page!(
            "Переход заблокирован",
            "Адрес есть в локальном списке угроз. На сайте могут похитить ваши данные или предложить опасный файл. Вернитесь назад или закройте вкладку."
        ),
        (true, true) => page!(
            "Navigation blocked",
            "This address matches a local threat list. The site may steal your information or offer an unsafe download. Go back or close this tab."
        ),
        (false, false) => page!(
            "Проверка приватности не пройдена",
            "Не удалось отключить сетевые проверки Google. Проверьте политики браузера и настройки расширений, затем повторите переход."
        ),
        (false, true) => page!(
            "Privacy check failed",
            "Google network checks could not be disabled. Review your browser policies and extensions before trying again."
        ),
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
fn directory() -> Option<PathBuf> {
    crate::startup::data_dir().map(|dir| dir.join("local-protection"))
}
const CONSENT: &[u8] = b"lists-v1:cert,urlhaus,phishing,badware,tif\n";
fn write(path: &Path, bytes: &[u8]) -> bool {
    let tmp = path.with_extension("new");
    std::fs::write(&tmp, bytes).is_ok() && std::fs::rename(&tmp, path).is_ok()
}
fn read(path: &Path, max: usize) -> Option<Vec<u8>> {
    let f = std::fs::File::open(path).ok()?;
    if f.metadata().ok()?.len() > max as u64 {
        return None;
    }
    let mut bytes = Vec::new();
    f.take(max as u64 + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() <= max).then_some(bytes)
}

#[derive(Default)]
struct State {
    consent: bool,
    revocation_failed: bool,
    updating: bool,
    fixtures: Vec<u8>,
    epoch: u64,
    files: [Option<Vec<u8>>; FEEDS.len()],
    failed: [bool; FEEDS.len()],
}
impl State {
    fn file(&self, i: usize) -> &[u8] {
        self.files[i].as_deref().unwrap_or(FEEDS[i].seed)
    }
    fn load(&mut self, dir: &Path) {
        self.consent = read(&dir.join("consent"), CONSENT.len()).as_deref() == Some(CONSENT);
        for (i, feed) in FEEDS.iter().enumerate() {
            let path = dir.join(feed.file);
            if let Some(bytes) = read(&path, feed.cache_limit()) {
                if feed.valid_cache(&bytes, now()) {
                    self.files[i] = Some(bytes);
                } else {
                    self.failed[i] = true;
                }
            } else if path.exists() {
                self.failed[i] = true;
            }
        }
    }
}
static STATE: LazyLock<RwLock<State>> = LazyLock::new(|| RwLock::new(State::default()));

pub struct SourceStatus {
    pub name: &'static str,
    pub host: &'static str,
    pub timestamp: u64,
    pub failed: bool,
}
pub struct Status {
    pub consent: bool,
    pub revocation_failed: bool,
    pub updating: bool,
    pub sources: Vec<SourceStatus>,
}
pub fn status() -> Status {
    let s = STATE.read().unwrap();
    Status {
        consent: s.consent,
        revocation_failed: s.revocation_failed,
        updating: s.updating,
        sources: FEEDS
            .iter()
            .enumerate()
            .map(|(i, f)| SourceStatus {
                name: f.name,
                host: f.url.split('/').nth(2).unwrap(),
                timestamp: version(s.file(i)),
                failed: s.failed[i],
            })
            .collect(),
    }
}

pub fn initialize() {
    let mut s = State {
        fixtures: crate::SMOKE_LOG
            .get()
            .and_then(|_| {
                std::env::args().find_map(|arg| {
                    arg.strip_prefix("--test-local-protection-port=")?
                        .parse::<u16>()
                        .ok()
                })
            })
            .map(rules::test_snapshot)
            .unwrap_or_default(),
        ..Default::default()
    };
    let mut delay = None;
    if let Some(dir) = directory() {
        s.load(&dir);
        if s.consent {
            let previous = read(&dir.join("checked"), 8)
                .and_then(|v| v.try_into().ok())
                .map(u64::from_le_bytes)
                .unwrap_or(0);
            delay = Some(if s.failed.contains(&true) {
                0
            } else {
                update::delay(previous, now())
            });
        }
    }
    *STATE.write().unwrap() = s;
    if let Some(seconds) = delay {
        update::schedule(0, seconds);
    }
    crate::smoke_event("local_protection_ready");
}

pub fn set_consent(on: bool) -> bool {
    let Some(dir) = directory() else { return !on };
    let mut s = STATE.write().unwrap();
    if on && s.consent {
        return true;
    }
    let path = dir.join("consent");
    let saved = if on {
        std::fs::create_dir_all(&dir).is_ok() && write(&path, CONSENT)
    } else {
        match std::fs::remove_file(&path) {
            Ok(()) => true,
            Err(e) => e.kind() == std::io::ErrorKind::NotFound,
        }
    };
    if !on && !s.consent && !s.revocation_failed {
        return saved;
    }
    if on && !saved {
        return false;
    }
    s.epoch += 1;
    s.consent = on;
    s.revocation_failed = !on && !saved;
    s.updating = false;
    let epoch = s.epoch;
    drop(s);
    update::cancel_before(epoch);
    if on {
        return update_now();
    }
    crate::settings_page::notify_protection();
    saved
}

pub fn update_now() -> bool {
    update::start(None)
}
pub fn shutdown() {
    update::shutdown()
}

pub fn deny(target: &str) -> bool {
    let Ok(url) = Url::parse(target) else {
        return false;
    };
    if !matches!(url.scheme(), "http" | "https") {
        return false;
    }
    let s = STATE.read().unwrap();
    rules::matches(&url, std::array::from_fn(|i| s.file(i)), &s.fixtures)
}

// A later navigation wins over a queued notice.
thread_local! {
    static PENDING: RefCell<HashMap<i32, u64>> = RefCell::new(HashMap::new());
    static NEXT: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

pub fn cancel(browser: &Browser) {
    PENDING.with_borrow_mut(|m| {
        m.remove(&browser.identifier());
    });
}

pub fn show(browser: &Browser) {
    let token = NEXT.with(|n| {
        n.set(n.get().wrapping_add(1));
        n.get()
    });
    let id = browser.identifier();
    PENDING.with_borrow_mut(|m| {
        m.insert(id, token);
    });
    let mut task = ShowNotice::new(browser.clone(), id, token);
    if post_task(ThreadId::UI, Some(&mut task)) == 0 {
        cancel(browser);
    }
}

wrap_task! {
    struct ShowNotice {
        browser: Browser,
        id: i32,
        token: u64,
    }
    impl Task {
        fn execute(&self) {
            let current = PENDING.with_borrow_mut(|m| {
                if m.get(&self.id) != Some(&self.token) {
                    return false;
                }
                m.remove(&self.id);
                true
            });
            if current
                && self.browser.is_valid() != 0
                && let Some(frame) = self.browser.main_frame()
            {
                frame.load_url(Some(&CefString::from(NOTICE)));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expired_check_is_due_but_restarting_does_not_poll() {
        assert_eq!(update::delay(0, 100000), 0);
        assert_eq!(update::delay(100000, 100010), 43190);
        assert_eq!(update::delay(100000, 143200), 0);
        assert_eq!(update::delay(100000, 200000), 0);
        assert_eq!(update::delay(200000, 100000), 0);
    }

    #[test]
    fn corrupt_cache_and_unknown_consent_fail_closed() {
        let root = std::env::temp_dir().join(format!("cm-lists-{}-{}", std::process::id(), now()));
        std::fs::create_dir(&root).unwrap();
        let consent = root.join("consent");
        assert!(write(&consent, b"lists-v0:cert\n"));
        let mut damaged = FEEDS[0].seed.to_vec();
        damaged[50] ^= 1;
        assert!(write(&root.join(FEEDS[0].file), &damaged));
        let mut s = State::default();
        s.load(&root);
        assert!(!s.consent && s.failed[0]);
        assert_eq!(s.file(0), FEEDS[0].seed);
        assert!(write(&consent, CONSENT));
        let mut opted = State::default();
        opted.load(&root);
        assert!(opted.consent);
        std::fs::remove_file(consent).unwrap();
        std::fs::remove_file(root.join(FEEDS[0].file)).unwrap();
        std::fs::remove_dir(root).unwrap();
    }
}

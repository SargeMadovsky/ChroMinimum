//! All network operations use a fixed HTTPS URL on CEF's UI thread. The epoch
//! invalidates delayed tasks, callbacks and pending disk writes on revocation.
use super::*;
use cef::sys::cef_urlrequest_flags_t as Flags;
const INTERVAL: u64 = 12 * 3600;
const TIMEOUT: i64 = 40_000;
type Job = (u64, usize);
thread_local! {
    static ACTIVE:RefCell<Option<(Job, Urlrequest)>>=const {RefCell::new(None)};
}

pub(super) fn delay(previous: u64, current: u64) -> u64 {
    if previous > current {
        0
    } else {
        previous.saturating_add(INTERVAL).saturating_sub(current)
    }
}
fn current(epoch: u64) -> bool {
    let state = STATE.read().unwrap();
    state.consent && state.updating && state.epoch == epoch
}
fn abort() {
    if let Some((_, request)) = ACTIVE.take() {
        request.cancel();
    }
}
pub(super) fn shutdown() {
    {
        let mut s = STATE.write().unwrap();
        s.epoch += 1;
        s.updating = false;
    }
    abort();
}
pub(super) fn cancel_before(epoch: u64) {
    let mut task = Revoke::new(epoch);
    post_task(ThreadId::UI, Some(&mut task));
}
wrap_task! {
    struct Revoke {
        epoch: u64,
    }
    impl Task {
        fn execute(&self) {
            if ACTIVE.with_borrow(|req| {
                req.as_ref()
                    .is_some_and(|((generation, _), _)| *generation < self.epoch)
            }) {
                abort();
            }
        }
    }
}
pub(super) fn schedule(epoch: u64, seconds: u64) {
    let mut task = Wake::new(epoch);
    post_delayed_task(ThreadId::UI, Some(&mut task), (seconds * 1000) as i64);
}
wrap_task! {
    struct Wake {
        epoch: u64,
    }
    impl Task {
        fn execute(&self) {
            start(Some(self.epoch));
        }
    }
}
pub(super) fn start(expected: Option<u64>) -> bool {
    let mut s = STATE.write().unwrap();
    if s.updating || !s.consent || expected.is_some_and(|epoch| s.epoch != epoch) {
        return false;
    }
    s.updating = true;
    s.epoch += 1;
    let mut task = NextList::new((s.epoch, 0));
    if post_task(ThreadId::UI, Some(&mut task)) == 0 {
        s.updating = false;
        return false;
    }
    drop(s);
    crate::settings_page::notify_protection();
    true
}

fn finish((epoch, i): Job, failed: bool) {
    let mut s = STATE.write().unwrap();
    if !s.consent || !s.updating || s.epoch != epoch {
        return;
    }
    s.failed[i] = failed;
    if i + 1 < FEEDS.len() {
        let mut next = NextList::new((epoch, i + 1));
        if post_task(ThreadId::UI, Some(&mut next)) != 0 {
            return;
        }
    }
    s.updating = false;
    drop(s);
    // finish() can run on the UI thread for network errors. Never write a
    // timestamp on that thread or while blocking readers of the filter lists.
    let mut marker = Checked::new(epoch, now());
    post_task(ThreadId::FILE_BACKGROUND, Some(&mut marker));
    schedule(epoch, INTERVAL);
    crate::settings_page::notify_protection();
}

wrap_task! {
    struct Checked { epoch: u64, stamp: u64 }
    impl Task {
        fn execute(&self) {
            if let Some(dir) = directory() {
                save_checked(&dir, self.epoch, self.stamp, &STATE);
            }
        }
    }
}

fn save_checked(dir: &Path, epoch: u64, stamp: u64, lock: &std::sync::RwLock<State>) {
    let valid = |s: &State| s.consent && s.epoch == epoch && !s.updating;
    if !valid(&lock.read().unwrap()) {
        return;
    }
    let tmp = dir.join(format!("checked-{epoch}.new"));
    if std::fs::write(&tmp, stamp.to_le_bytes()).is_ok() {
        // Only the atomic commit must be ordered against revocation. A read
        // lock permits concurrent URL checks, unlike the former write lock.
        let state = lock.read().unwrap();
        if valid(&state) && std::fs::rename(&tmp, dir.join("checked")).is_ok() {
            return;
        }
    }
    let _ = std::fs::remove_file(tmp);
}

wrap_task! {
    struct NextList {
        job: Job,
    }
    impl Task {
        fn execute(&self) {
            if !current(self.job.0) {
                return;
            }
            abort();
            if let Some(request) = fetch(self.job) {
                ACTIVE.replace(Some((self.job, request)));
                let mut timeout = Timeout::new(self.job);
                post_delayed_task(ThreadId::UI, Some(&mut timeout), TIMEOUT);
            } else {
                finish(self.job, true)
            }
        }
    }
}
wrap_task! {
    struct Timeout {
        job: Job,
    }
    impl Task {
        fn execute(&self) {
            if ACTIVE.with_borrow(|req| req.as_ref().is_some_and(|(id, _)| *id == self.job)) {
                abort();
                finish(self.job, true);
            }
        }
    }
}

fn fetch(job: Job) -> Option<Urlrequest> {
    let feed = &FEEDS[job.1];
    let mut request = request_create()?;
    request.set_method(Some(&CefString::from("GET")));
    request.set_url(Some(&CefString::from(feed.url)));
    // No UR_FLAG_ALLOW_STORED_CREDENTIALS, user-derived headers, cookies,
    // referrer or redirects to other endpoints.
    let flags = Flags::UR_FLAG_SKIP_CACHE.0
        | Flags::UR_FLAG_DISABLE_CACHE.0
        | Flags::UR_FLAG_STOP_ON_REDIRECT.0;
    #[cfg(unix)]
    let flags = i32::try_from(flags).ok()?;
    request.set_flags(flags);
    let mut client = ListClient::new(job, RefCell::new(Vec::new()));
    if !current(job.0) {
        return None;
    }
    crate::smoke_event("local_protection_fetch");
    urlrequest_create(Some(&mut request), Some(&mut client), None)
}

wrap_urlrequest_client! {
    struct ListClient {
        job: Job,
        buffer: RefCell<Vec<u8>>,
    }
    impl UrlrequestClient {
        fn on_download_data(
            &self,
            request: Option<&mut Urlrequest>,
            data: *const u8,
            data_length: usize,
        ) {
            if data.is_null() || data_length == 0 {
                return;
            }
            if !current(self.job.0)
                || self.buffer.borrow().len().saturating_add(data_length) > FEEDS[self.job.1].limit
            {
                if let Some(r) = request {
                    r.cancel()
                }
                return;
            }
            // SAFETY: the CEF callback provides data_length readable bytes until it returns.
            self.buffer
                .borrow_mut()
                .extend_from_slice(unsafe { std::slice::from_raw_parts(data, data_length) });
        }
        fn on_request_complete(&self, request: Option<&mut Urlrequest>) {
            if !ACTIVE.with_borrow(|req| req.as_ref().is_some_and(|(id, _)| *id == self.job)) {
                return;
            }
            ACTIVE.take();
            if !current(self.job.0) {
                return;
            }
            if let Some(r) = request
                && r.request_status() == UrlrequestStatus::SUCCESS
                && let Some(response) = r.response()
                && response.status() == 200
                && CefString::from(&response.url()).to_string() == FEEDS[self.job.1].url
            {
                let last =
                    CefString::from(&response.header_by_name(Some(&CefString::from("Last-Modified"))))
                        .to_string();
                let mut task = Compile::new(self.job, last, RefCell::new(self.buffer.take()));
                if post_task(ThreadId::FILE_BACKGROUND, Some(&mut task)) != 0 {
                    return;
                }
            }
            finish(self.job, true);
        }
    }
}

wrap_task! {
    struct Compile {
        job: Job,
        last: String,
        buffer: RefCell<Vec<u8>>,
    }
    impl Task {
        fn execute(&self) {
            if !current(self.job.0) {
                return;
            }
            let feed = &FEEDS[self.job.1];
            let bytes = feed.compile(&self.buffer.take(), &self.last, now());
            let accepted = bytes.is_some_and(|file| save(self.job, file));
            finish(self.job, !accepted);
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Change {
    Unchanged,
    Reject,
    Newer,
}

fn replacement(old: &[u8], new: &[u8]) -> Change {
    if version(new) <= version(old) {
        // CERT replicas may differ by a second. Only accept identical rules
        // here, and never move the local publication date backwards.
        return if new[rules::HEAD..] == old[rules::HEAD..] {
            Change::Unchanged
        } else {
            Change::Reject
        };
    }
    if new.len() < old.len() / 2 {
        return Change::Reject;
    }
    Change::Newer
}

fn save((epoch, i): Job, file: Vec<u8>) -> bool {
    let Some(dir) = directory() else { return false };
    let path = dir.join(FEEDS[i].file);
    let tmp = path.with_extension("new");
    {
        let s = STATE.read().unwrap();
        if !s.consent || s.epoch != epoch || !s.updating {
            return false;
        }
        match replacement(s.file(i), &file) {
            Change::Unchanged => return true,
            Change::Reject => return false,
            Change::Newer => {}
        }
    }
    if std::fs::write(&tmp, &file).is_err() {
        return false;
    }
    let mut s = STATE.write().unwrap();
    if !s.consent || s.epoch != epoch || !s.updating || std::fs::rename(&tmp, path).is_err() {
        let _ = std::fs::remove_file(tmp);
        return false;
    }
    s.files[i] = Some(file);
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checked_marker_cannot_overwrite_a_newer_or_revoked_update() {
        let dir = std::env::temp_dir().join(format!("cm-marker-{}-{}", std::process::id(), now()));
        std::fs::create_dir(&dir).unwrap();
        let lock = std::sync::RwLock::new(State {
            epoch: 3,
            consent: true,
            ..State::default()
        });
        save_checked(&dir, 3, 100, &lock);
        save_checked(&dir, 2, 101, &lock);
        lock.write().unwrap().consent = false;
        save_checked(&dir, 3, 102, &lock);
        let file = dir.join("checked");
        assert_eq!(std::fs::read(&file).unwrap(), 100u64.to_le_bytes());
        std::fs::remove_file(file).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn a_replica_with_older_metadata_must_never_roll_back_rules() {
        let old = FEEDS[0].seed;
        let mut replica = old.to_vec();
        replica[32..40].copy_from_slice(&(version(old) - 1).to_le_bytes());
        assert_eq!(replacement(old, &replica), Change::Unchanged);
        replica[50] ^= 1;
        assert_eq!(replacement(old, &replica), Change::Reject);
        replica[32..40].copy_from_slice(&version(old).to_le_bytes());
        assert_eq!(replacement(old, &replica), Change::Reject);
        replica[32..40].copy_from_slice(&(version(old) + 1).to_le_bytes());
        assert_eq!(replacement(old, &replica), Change::Newer);
        assert_eq!(replacement(old, &replica[..100]), Change::Reject);
        assert_eq!(replacement(&[], old), Change::Newer);
    }
}

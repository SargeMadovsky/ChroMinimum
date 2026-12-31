//! On-demand release check in the About window (D065).
//!
//! No background timers, no automatic downloads, and no stored credentials:
//! performs a single CEF `Urlrequest` GET only when the user opens About.
use cef::*;
use std::cell::RefCell;

pub const RELEASES_API: &str =
    "https://api.github.com/repos/SargeMadovsky/ChroMinimum/releases?per_page=10";
pub const RELEASES_PAGE: &str = "https://github.com/SargeMadovsky/ChroMinimum/releases";
const ALLOWED_RELEASE_PREFIX: &str = "https://github.com/SargeMadovsky/ChroMinimum/releases/";
// Ten releases can include extensive asset metadata. Only the explicit
// About request allocates this buffer, and only for bytes actually received.
const MAX_RESPONSE_BYTES: usize = 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Release {
    pub version: String,
    pub url: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CheckResult {
    UpToDate,
    Available(Release),
    Failed,
}

pub struct ActiveCheck {
    request: Option<Urlrequest>,
}

impl ActiveCheck {
    pub fn cancel(&mut self) {
        if let Some(req) = self.request.take() {
            req.cancel();
        }
    }
}

fn endpoint_url() -> String {
    if super::SMOKE_LOG.get().is_some()
        && let Some(override_url) = std::env::args()
            .find_map(|arg| arg.strip_prefix("--test-release-api=").map(str::to_owned))
            .filter(|url| url.starts_with("http://127.0.0.1:"))
    {
        return override_url;
    }
    RELEASES_API.to_owned()
}

fn sanitize_release_url(raw: Option<&str>) -> String {
    let Some(candidate) = raw.map(str::trim) else {
        return RELEASES_PAGE.to_owned();
    };
    if candidate.starts_with(ALLOWED_RELEASE_PREFIX)
        && !candidate
            .chars()
            .any(|c| c.is_whitespace() || c.is_control())
    {
        candidate.to_owned()
    } else {
        RELEASES_PAGE.to_owned()
    }
}

struct JsonParser<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> JsonParser<'a> {
    fn new(input: &'a str) -> Self {
        Self {
            bytes: input.as_bytes(),
            pos: 0,
        }
    }

    fn skip_ws(&mut self) {
        while let Some(&b) = self.bytes.get(self.pos) {
            if matches!(b, b' ' | b'\t' | b'\r' | b'\n') {
                self.pos += 1;
            } else {
                break;
            }
        }
    }

    fn peek(&mut self) -> Option<u8> {
        self.skip_ws();
        self.bytes.get(self.pos).copied()
    }

    fn expect(&mut self, ch: u8) -> Result<(), ()> {
        if self.peek() == Some(ch) {
            self.pos += 1;
            Ok(())
        } else {
            Err(())
        }
    }

    fn parse_hex4(&mut self) -> Result<u16, ()> {
        let mut val = 0u16;
        for _ in 0..4 {
            let b = *self.bytes.get(self.pos).ok_or(())?;
            self.pos += 1;
            let digit = match b {
                b'0'..=b'9' => u16::from(b - b'0'),
                b'a'..=b'f' => u16::from(b - b'a' + 10),
                b'A'..=b'F' => u16::from(b - b'A' + 10),
                _ => return Err(()),
            };
            val = (val << 4) | digit;
        }
        Ok(val)
    }

    fn parse_string(&mut self) -> Result<String, ()> {
        self.expect(b'"')?;
        let mut out = String::new();
        loop {
            let start = self.pos;
            while let Some(&b) = self.bytes.get(self.pos) {
                if b == b'"' || b == b'\\' {
                    break;
                }
                if b < 0x20 {
                    return Err(());
                }
                self.pos += 1;
            }
            if self.pos > start {
                let slice = std::str::from_utf8(&self.bytes[start..self.pos]).map_err(|_| ())?;
                out.push_str(slice);
            }
            let b = *self.bytes.get(self.pos).ok_or(())?;
            self.pos += 1;
            if b == b'"' {
                return Ok(out);
            }
            // Escaped character
            let esc = *self.bytes.get(self.pos).ok_or(())?;
            self.pos += 1;
            match esc {
                b'"' => out.push('"'),
                b'\\' => out.push('\\'),
                b'/' => out.push('/'),
                b'b' => out.push('\u{0008}'),
                b'f' => out.push('\u{000C}'),
                b'n' => out.push('\n'),
                b'r' => out.push('\r'),
                b't' => out.push('\t'),
                b'u' => {
                    let first = self.parse_hex4()?;
                    if (0xD800..=0xDBFF).contains(&first) {
                        if self.bytes.get(self.pos..self.pos + 2) != Some(b"\\u") {
                            return Err(());
                        }
                        self.pos += 2;
                        let second = self.parse_hex4()?;
                        if !(0xDC00..=0xDFFF).contains(&second) {
                            return Err(());
                        }
                        let cp = 0x10000
                            + ((u32::from(first) - 0xD800) << 10)
                            + (u32::from(second) - 0xDC00);
                        out.push(char::from_u32(cp).ok_or(())?);
                    } else {
                        out.push(char::from_u32(u32::from(first)).ok_or(())?);
                    }
                }
                _ => return Err(()),
            }
        }
    }

    fn parse_bool(&mut self) -> Result<bool, ()> {
        self.skip_ws();
        if self.bytes.get(self.pos..self.pos + 4) == Some(b"true") {
            self.pos += 4;
            Ok(true)
        } else if self.bytes.get(self.pos..self.pos + 5) == Some(b"false") {
            self.pos += 5;
            Ok(false)
        } else {
            Err(())
        }
    }

    fn skip_number(&mut self) -> Result<(), ()> {
        self.skip_ws();
        let start = self.pos;
        if self.bytes.get(self.pos) == Some(&b'-') {
            self.pos += 1;
        }
        match self.bytes.get(self.pos).copied() {
            Some(b'0') => self.pos += 1,
            Some(b'1'..=b'9') => {
                while self.bytes.get(self.pos).is_some_and(|b| b.is_ascii_digit()) {
                    self.pos += 1;
                }
            }
            _ => return Err(()),
        }
        if self.bytes.get(self.pos) == Some(&b'.') {
            self.pos += 1;
            if !self.bytes.get(self.pos).is_some_and(|b| b.is_ascii_digit()) {
                return Err(());
            }
            while self.bytes.get(self.pos).is_some_and(|b| b.is_ascii_digit()) {
                self.pos += 1;
            }
        }
        if matches!(self.bytes.get(self.pos), Some(b'e' | b'E')) {
            self.pos += 1;
            if matches!(self.bytes.get(self.pos), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            if !self.bytes.get(self.pos).is_some_and(|b| b.is_ascii_digit()) {
                return Err(());
            }
            while self.bytes.get(self.pos).is_some_and(|b| b.is_ascii_digit()) {
                self.pos += 1;
            }
        }
        if self.pos > start { Ok(()) } else { Err(()) }
    }

    fn skip_value(&mut self, depth: usize) -> Result<(), ()> {
        if depth > 32 {
            return Err(());
        }
        match self.peek().ok_or(())? {
            b'"' => self.parse_string().map(|_| ()),
            b'{' => {
                self.pos += 1;
                if self.peek() == Some(b'}') {
                    self.pos += 1;
                    return Ok(());
                }
                loop {
                    let _ = self.parse_string()?;
                    self.expect(b':')?;
                    self.skip_value(depth + 1)?;
                    match self.peek().ok_or(())? {
                        b',' => self.pos += 1,
                        b'}' => {
                            self.pos += 1;
                            return Ok(());
                        }
                        _ => return Err(()),
                    }
                }
            }
            b'[' => {
                self.pos += 1;
                if self.peek() == Some(b']') {
                    self.pos += 1;
                    return Ok(());
                }
                loop {
                    self.skip_value(depth + 1)?;
                    match self.peek().ok_or(())? {
                        b',' => self.pos += 1,
                        b']' => {
                            self.pos += 1;
                            return Ok(());
                        }
                        _ => return Err(()),
                    }
                }
            }
            b't' | b'f' => self.parse_bool().map(|_| ()),
            b'n' => {
                if self.bytes.get(self.pos..self.pos + 4) == Some(b"null") {
                    self.pos += 4;
                    Ok(())
                } else {
                    Err(())
                }
            }
            b'-' | b'0'..=b'9' => self.skip_number(),
            _ => Err(()),
        }
    }

    fn parse_release_object(&mut self) -> Result<RawRelease, ()> {
        self.expect(b'{')?;
        let mut entry = RawRelease::default();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Ok(entry);
        }
        loop {
            let key = self.parse_string()?;
            self.expect(b':')?;
            match key.as_str() {
                "tag_name" => match self.peek() {
                    Some(b'"') => entry.tag_name = Some(self.parse_string()?),
                    _ => self.skip_value(1)?,
                },
                "html_url" => match self.peek() {
                    Some(b'"') => entry.html_url = Some(self.parse_string()?),
                    _ => self.skip_value(1)?,
                },
                "draft" => match self.peek() {
                    Some(b't' | b'f') => entry.draft = Some(self.parse_bool()?),
                    _ => self.skip_value(1)?,
                },
                _ => self.skip_value(1)?,
            }
            match self.peek().ok_or(())? {
                b',' => self.pos += 1,
                b'}' => {
                    self.pos += 1;
                    return Ok(entry);
                }
                _ => return Err(()),
            }
        }
    }
}

#[derive(Default)]
struct RawRelease {
    tag_name: Option<String>,
    html_url: Option<String>,
    draft: Option<bool>,
}

fn release_version(tag: &str) -> Option<semver::Version> {
    let tag = tag.trim();
    semver::Version::parse(tag.strip_prefix(['v', 'V']).unwrap_or(tag)).ok()
}

pub fn parse_latest_release(json: &str, current_version: &str) -> Result<CheckResult, ()> {
    let current = release_version(current_version).ok_or(())?;
    let mut parser = JsonParser::new(json);
    parser.expect(b'[')?;
    let mut best: Option<(semver::Version, Option<String>)> = None;
    if parser.peek() != Some(b']') {
        loop {
            let raw = parser.parse_release_object()?;
            if raw.draft == Some(false)
                && let Some(ver) = raw.tag_name.as_deref().and_then(release_version)
                && best
                    .as_ref()
                    .is_none_or(|(best_ver, _)| ver.cmp_precedence(best_ver).is_gt())
            {
                best = Some((ver, raw.html_url));
            }
            match parser.peek().ok_or(())? {
                b',' => parser.pos += 1,
                b']' => break,
                _ => return Err(()),
            }
        }
    }
    parser.expect(b']')?;
    parser.skip_ws();
    if parser.pos != parser.bytes.len() {
        return Err(());
    }
    // An empty or unusable response cannot confirm the installed version.
    let (version, url) = best.ok_or(())?;
    // SemVer build metadata does not indicate a newer release.
    if version.cmp_precedence(&current).is_gt() {
        Ok(CheckResult::Available(Release {
            version: version.to_string(),
            url: sanitize_release_url(url.as_deref()),
        }))
    } else {
        Ok(CheckResult::UpToDate)
    }
}

type DoneCallback = crate::UiRef<RefCell<Option<Box<dyn FnOnce(CheckResult)>>>>;

fn finish_check(on_done: &DoneCallback, outcome: CheckResult) {
    let Some(callback) = on_done.borrow_mut().take() else {
        return;
    };
    match &outcome {
        CheckResult::UpToDate => super::smoke_event("about_update_check; status=up_to_date"),
        CheckResult::Available(rel) => super::smoke_event(&format!(
            "about_update_check; status=available; version={}; url={}",
            rel.version, rel.url
        )),
        CheckResult::Failed => super::smoke_event("about_update_check; status=failed"),
    }
    callback(outcome);
}

wrap_urlrequest_client! {
    struct ReleaseClient {
        body: RefCell<Vec<u8>>,
        overflow: RefCell<bool>,
        on_done: DoneCallback,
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
            let mut body = self.body.borrow_mut();
            if body.len().saturating_add(data_length) > MAX_RESPONSE_BYTES {
                drop(body);
                *self.overflow.borrow_mut() = true;
                if let Some(req) = request {
                    req.cancel();
                }
                return;
            }
            // SAFETY: CEF passes a valid readable slice of `data_length` bytes for this callback.
            let slice = unsafe { std::slice::from_raw_parts(data, data_length) };
            body.extend_from_slice(slice);
        }

        fn on_request_complete(&self, request: Option<&mut Urlrequest>) {
            let outcome = match request {
                Some(req)
                    if !*self.overflow.borrow()
                        && req.request_status() == UrlrequestStatus::SUCCESS
                        && req.response().is_some_and(|resp| resp.status() == 200) =>
                {
                    let bytes = self.body.borrow();
                    std::str::from_utf8(&bytes)
                        .ok()
                        .and_then(|json| {
                            parse_latest_release(json, env!("CARGO_PKG_VERSION")).ok()
                        })
                        .unwrap_or(CheckResult::Failed)
                }
                _ => CheckResult::Failed,
            };
            finish_check(&self.on_done, outcome);
        }
    }
}

pub fn start_check(on_done: Box<dyn FnOnce(CheckResult)>) -> Option<ActiveCheck> {
    start_check_with(on_done, create_check)
}

fn start_check_with(
    on_done: Box<dyn FnOnce(CheckResult)>,
    create: impl FnOnce(DoneCallback) -> Option<ActiveCheck>,
) -> Option<ActiveCheck> {
    // CEF cannot notify the client if it fails to create the request.
    let callback = crate::UiRef::new(RefCell::new(Some(on_done)));
    let check = create(callback.clone());
    if check.is_none() {
        finish_check(&callback, CheckResult::Failed);
    }
    check
}

fn create_check(on_done: DoneCallback) -> Option<ActiveCheck> {
    let mut req = request_create()?;
    let url = endpoint_url();
    req.set_method(Some(&CefString::from("GET")));
    req.set_url(Some(&CefString::from(url.as_str())));
    // Keep credentials/cookies off this request; skip caches for a fresh check.
    let flags = sys::cef_urlrequest_flags_t::UR_FLAG_SKIP_CACHE.0
        | sys::cef_urlrequest_flags_t::UR_FLAG_DISABLE_CACHE.0;
    // The bindings use unsigned enum values on Unix, but CEF takes a C int.
    #[cfg(unix)]
    let flags = i32::try_from(flags).ok()?;
    req.set_flags(flags);
    req.set_header_by_name(
        Some(&CefString::from("Accept")),
        Some(&CefString::from("application/vnd.github+json")),
        1,
    );
    let ua = format!("ChroMinimum/{}", env!("CARGO_PKG_VERSION"));
    req.set_header_by_name(
        Some(&CefString::from("User-Agent")),
        Some(&CefString::from(ua.as_str())),
        1,
    );
    let mut client = ReleaseClient::new(RefCell::new(Vec::new()), RefCell::new(false), on_done);
    let created = urlrequest_create(Some(&mut req), Some(&mut client), None)?;
    Some(ActiveCheck {
        request: Some(created),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_failure_when_request_creation_fails() {
        let result = crate::UiRef::new(RefCell::new(None));
        let observed = result.clone();
        let check = start_check_with(
            Box::new(move |status| *observed.borrow_mut() = Some(status)),
            |_| None,
        );
        assert!(check.is_none());
        assert_eq!(result.take(), Some(CheckResult::Failed));
    }

    #[test]
    fn finds_newer_prerelease_and_stable_ignoring_drafts() {
        let json = r#"[
          {
            "tag_name": "v99.0.0",
            "draft": true,
            "html_url": "https://github.com/SargeMadovsky/ChroMinimum/releases/tag/v99.0.0",
            "author": { "html_url": "https://github.com/someone" }
          },
          {
            "tag_name": "v0.0.1-alpha.11",
            "draft": false,
            "prerelease": true,
            "assets": [{ "browser_download_url": "https://example.test/ignored" }],
            "html_url": "https://github.com/SargeMadovsky/ChroMinimum/releases/tag/v0.0.1-alpha.11"
          },
          {
            "tag_name": "v0.1.0-rc.1",
            "draft": false,
            "html_url": "https://github.com/SargeMadovsky/ChroMinimum/releases/tag/v0.1.0-rc.1"
          }
        ]"#;
        assert_eq!(
            parse_latest_release(json, "0.0.1-alpha.10"),
            Ok(CheckResult::Available(Release {
                version: "0.1.0-rc.1".to_owned(),
                url: "https://github.com/SargeMadovsky/ChroMinimum/releases/tag/v0.1.0-rc.1"
                    .to_owned(),
            }))
        );
    }

    #[test]
    fn reports_up_to_date_when_current_or_older() {
        let json = r#"[
          {
            "tag_name": "v0.0.1-alpha.10",
            "draft": false,
            "html_url": "https://github.com/SargeMadovsky/ChroMinimum/releases/tag/v0.0.1-alpha.10"
          },
          {
            "tag_name": "0.0.1-alpha.9",
            "draft": false,
            "html_url": "https://github.com/SargeMadovsky/ChroMinimum/releases/tag/0.0.1-alpha.9"
          }
        ]"#;
        assert_eq!(
            parse_latest_release(json, "0.0.1-alpha.10"),
            Ok(CheckResult::UpToDate)
        );
        assert_eq!(
            parse_latest_release(json, "0.0.1-alpha.11"),
            Ok(CheckResult::UpToDate)
        );
    }

    #[test]
    fn requires_a_published_version_to_confirm_update_status() {
        for json in [
            "",
            "[]",
            "[{}]",
            r#"[{"tag_name":"v9.0.0","draft":true}]"#,
            r#"[{"tag_name":"1.0.0"},{"tag_name":"1.0.0","draft":"false"}]"#,
            r#"[{"draft":false},{"tag_name":null,"draft":false}]"#,
            r#"[{"tag_name":"nightly","draft":false},{"tag_name":"vv1.0.0","draft":false}]"#,
        ] {
            assert_eq!(parse_latest_release(json, "1.0.0"), Err(()), "{json}");
        }
    }

    #[test]
    fn build_metadata_alone_is_not_an_update() {
        let json = r#"[{"tag_name":"v1.2.3-alpha.4+windows.2","draft":false}]"#;
        for current in ["1.2.3-alpha.4", "1.2.3-alpha.4+windows.1"] {
            assert_eq!(
                parse_latest_release(json, current),
                Ok(CheckResult::UpToDate)
            );
        }
        assert!(matches!(
            parse_latest_release(json, "1.2.3-alpha.3+windows.9"),
            Ok(CheckResult::Available(_))
        ));
    }

    #[test]
    fn sanitizes_untrusted_release_url_to_releases_page() {
        let json = r#"[
          {
            "tag_name": "v1.0.0",
            "draft": false,
            "html_url": "https://evil.example/payload.exe"
          }
        ]"#;
        assert_eq!(
            parse_latest_release(json, "0.0.1-alpha.10"),
            Ok(CheckResult::Available(Release {
                version: "1.0.0".to_owned(),
                url: RELEASES_PAGE.to_owned(),
            }))
        );
    }

    #[test]
    fn rejects_invalid_json_body() {
        assert_eq!(
            parse_latest_release("{not an array}", "0.0.1-alpha.10"),
            Err(())
        );
        assert_eq!(
            parse_latest_release("[{\"tag_name\":", "0.0.1-alpha.10"),
            Err(())
        );
    }
}

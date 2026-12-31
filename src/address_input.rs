//! Address bar input: what the user typed → the URL to load. Pure functions;
//! the shell owns navigation, focus and fallback state.
use std::net::IpAddr;

#[derive(Debug, PartialEq, Eq)]
pub struct Typed {
    pub url: String,
    /// Plain-HTTP retry for an address typed without a scheme. Only used after
    /// a connection-level failure, never after a certificate error.
    pub http_fallback: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Resolution {
    Navigate(Typed),
    SelectSearchEngine(String),
}

fn exact(url: String) -> Typed {
    Typed {
        url,
        http_fallback: None,
    }
}

enum AddressKind {
    File(&'static str),
    Extensions,
    Explicit,
    Host,
}

// Classification also runs while editing. Build a URL only on submission.
fn classify(text: &str, external: impl FnOnce(&str) -> bool) -> Option<AddressKind> {
    if let Some(prefix) = file_prefix(text) {
        return Some(AddressKind::File(prefix));
    }
    if text.chars().any(char::is_whitespace) {
        return None;
    }
    if text
        .strip_suffix('/')
        .unwrap_or(text)
        .eq_ignore_ascii_case("chrome:/extensions")
    {
        return Some(AddressKind::Extensions);
    }
    if crate::external_protocol::scheme(text)
        .is_some_and(|s| s.len() > 1 && text[s.len() + 1..].starts_with("//"))
        || text
            .get(..6)
            .is_some_and(|p| p.eq_ignore_ascii_case("about:"))
        || external(text)
    {
        return Some(AddressKind::Explicit);
    }
    looks_like_url(text).then_some(AddressKind::Host)
}

pub fn resolve_url(text: &str, external: impl FnOnce(&str) -> bool) -> Option<Typed> {
    let text = text.trim();
    if text.is_empty() {
        return None;
    }
    Some(match classify(text, external)? {
        AddressKind::File(prefix) => exact(file_url(text, prefix)),
        AddressKind::Extensions => exact(crate::EXTENSIONS_URL.to_owned()),
        AddressKind::Explicit => exact(text.to_owned()),
        // Routers, NAS and dev servers usually have no HTTPS listener.
        AddressKind::Host if is_local_host(&host_of(text).to_ascii_lowercase()) => {
            exact(format!("http://{text}"))
        }
        AddressKind::Host => Typed {
            url: format!("https://{text}"),
            http_fallback: Some(format!("http://{text}")),
        },
    })
}

fn search_resolution(query: &str, search: &crate::search::SearchConfig) -> Resolution {
    let query = query.trim();
    match search.default_query_url(query) {
        Some(url) => Resolution::Navigate(exact(url)),
        None => Resolution::SelectSearchEngine(query.to_owned()),
    }
}

pub fn resolve(
    text: &str,
    external: impl FnOnce(&str) -> bool,
    search: &crate::search::SearchConfig,
) -> Option<Resolution> {
    let text = text.trim();
    if text.is_empty() {
        return None;
    }
    if let Some(query) = text.strip_prefix('?') {
        let query = query.trim();
        if query.is_empty() {
            return None;
        }
        return Some(search_resolution(query, search));
    }
    if let Some(typed) = resolve_url(text, external) {
        return Some(Resolution::Navigate(typed));
    }
    if let Some(url) = search.alias_query_url(text) {
        return Some(Resolution::Navigate(exact(url)));
    }
    Some(search_resolution(text, search))
}

/// Connection-level failures after which a typed HTTPS guess is retried over
/// HTTP. Certificate errors (-200..=-299) stay on Chromium's error page.
pub fn falls_back_to_http(net_error: i32) -> bool {
    matches!(
        net_error,
        -7 // TIMED_OUT
            | -100 // CONNECTION_CLOSED
            | -101 // CONNECTION_RESET
            | -102 // CONNECTION_REFUSED
            | -104 // CONNECTION_FAILED
            | -107 // SSL_PROTOCOL_ERROR (plain HTTP answered the handshake)
            | -109 // ADDRESS_UNREACHABLE
            | -113 // SSL_VERSION_OR_CIPHER_MISMATCH
            | -118 // CONNECTION_TIMED_OUT
            | -324 // EMPTY_RESPONSE
    )
}

/// Text for the address field: an empty start page shows the placeholder.
pub fn display(url: &str) -> &str {
    if url == "about:blank" { "" } else { url }
}

/// Whether the address bar search engine switcher should be visible:
/// shown when a one-time search override is active, when the field is empty
/// (blank page or cleared URL), when forced with `?`, or when the typed text
/// is not an explicit URL, host, or local file path.
pub fn shows_search_switcher(text: &str, has_override: bool) -> bool {
    if has_override {
        return true;
    }
    let text = text.trim();
    if text.is_empty() || text.starts_with('?') {
        return true;
    }
    classify(text, |t| {
        crate::external_protocol::address_is_external(t, |_| false)
    })
    .is_none()
}

fn file_prefix(text: &str) -> Option<&'static str> {
    let b = text.as_bytes();
    let drive =
        b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && matches!(b[2], b'\\' | b'/');
    let unc = text.len() > 2 && text.starts_with("\\\\");
    let posix =
        cfg!(not(target_os = "windows")) && text.starts_with('/') && !text.starts_with("//");
    if drive {
        Some("file:///")
    } else if unc {
        Some("file:")
    } else if posix {
        Some("file://")
    } else {
        None
    }
}

fn file_url(text: &str, prefix: &str) -> String {
    let mut url = String::from(prefix);
    for ch in text.chars() {
        match ch {
            '\\' => url.push('/'),
            '%' => url.push_str("%25"),
            ' ' => url.push_str("%20"),
            '#' => url.push_str("%23"),
            '?' => url.push_str("%3F"),
            _ => url.push(ch),
        }
    }
    url
}

fn looks_like_url(text: &str) -> bool {
    let authority = text.split(['/', '?', '#', '\\']).next().unwrap_or_default();
    if authority.is_empty() {
        return false;
    }
    let host_port = authority
        .rsplit_once('@')
        .map_or(authority, |(_, host)| host);
    if let Some(after_bracket) = host_port.strip_prefix('[') {
        let Some((inside, rest)) = after_bracket.split_once(']') else {
            return false;
        };
        if inside.parse::<IpAddr>().is_err() {
            return false;
        }
        return rest.is_empty()
            || rest
                .strip_prefix(':')
                .is_some_and(|p| !p.is_empty() && p.parse::<u16>().is_ok());
    }
    let (host, has_valid_port) = match host_port.split_once(':') {
        Some((host, port)) => {
            if host.is_empty() || port.is_empty() || port.parse::<u16>().is_err() {
                return false;
            }
            (host, true)
        }
        None => (host_port, false),
    };
    let clean_host = host.trim_end_matches('.');
    if clean_host.is_empty() {
        return false;
    }
    let is_localhost = clean_host.eq_ignore_ascii_case("localhost");
    let has_dot =
        clean_host.contains('.') && !clean_host.starts_with('.') && !clean_host.contains("..");
    let has_slash = text.contains('/');
    is_localhost || has_valid_port || has_slash || has_dot
}

// Check the literal authority first: a URL parser can repair missing slashes
// and treat a path as a host. Also reject invalid ports and malformed IPv6.
// Keep the user's spelling and the parser for existing settings unchanged.
pub(crate) fn has_web_host(url: &str) -> bool {
    url.split_once("://")
        .is_some_and(|(_, rest)| !host_of(rest).is_empty())
        && url::Url::parse(url)
            .is_ok_and(|u| matches!(u.scheme(), "http" | "https") && u.has_host())
}

fn host_of(text: &str) -> &str {
    let authority = text.split(['/', '?', '#', '\\']).next().unwrap_or_default();
    let authority = authority
        .rsplit_once('@')
        .map_or(authority, |(_, host)| host);
    let host = match authority.strip_prefix('[') {
        Some(ipv6) => ipv6.split(']').next().unwrap_or_default(),
        None => authority.split(':').next().unwrap_or_default(),
    };
    host.trim_end_matches('.')
}

fn is_local_host(host: &str) -> bool {
    if host.is_empty() {
        return false;
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        return match ip {
            IpAddr::V4(ip) => {
                let [a, b, ..] = ip.octets();
                ip.is_loopback()
                    || ip.is_private()
                    || ip.is_link_local()
                    || ip.is_unspecified()
                    || (a == 100 && b & 0xc0 == 64) // carrier-grade NAT
            }
            IpAddr::V6(ip) => {
                ip.is_loopback()
                    || ip.is_unspecified()
                    || ip.is_unique_local()
                    || ip.is_unicast_link_local()
            }
        };
    }
    // Single-label intranet names and reserved non-public suffixes.
    !host.contains('.')
        || [
            "localhost",
            "local",
            "lan",
            "internal",
            "home.arpa",
            "localdomain",
            "test",
        ]
        .iter()
        .any(|suffix| {
            host.strip_suffix(suffix)
                .is_some_and(|rest| rest.ends_with('.'))
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(text: &str) -> (String, Option<String>) {
        let Resolution::Navigate(typed) = resolve(
            text,
            |t| crate::external_protocol::address_is_external(t, |_| false),
            &crate::search::SearchConfig::default(),
        )
        .unwrap() else {
            panic!("expected navigation for {text}");
        };
        (typed.url, typed.http_fallback)
    }

    #[test]
    fn public_names_try_https_then_http() {
        for (text, https, http) in [
            ("example.com", "https://example.com", "http://example.com"),
            (
                "example.com:8443/a?b#c",
                "https://example.com:8443/a?b#c",
                "http://example.com:8443/a?b#c",
            ),
            (
                "пример.рф/путь",
                "https://пример.рф/путь",
                "http://пример.рф/путь",
            ),
            ("8.8.8.8", "https://8.8.8.8", "http://8.8.8.8"),
            (
                "  example.com  ",
                "https://example.com",
                "http://example.com",
            ),
        ] {
            assert_eq!(
                url(text),
                (https.to_owned(), Some(http.to_owned())),
                "{text}"
            );
        }
    }

    #[test]
    fn local_hosts_use_plain_http() {
        for text in [
            "localhost",
            "localhost:3000/app",
            "app.localhost:8080",
            "127.0.0.1:8000",
            "192.168.1.1",
            "10.0.0.138/login",
            "172.16.4.2",
            "169.254.1.1",
            "100.64.0.1",
            "[::1]:8080/x",
            "[fd00::1]",
            "[fe80::1]",
            "router/",
            "nas:5000",
            "printer.local",
            "Router.LAN.",
            "box.home.arpa",
            "svc.internal",
            "site.test",
            "user@192.168.0.1",
        ] {
            let (resolved, fallback) = url(text);
            assert_eq!(resolved, format!("http://{}", text.trim()), "{text}");
            assert_eq!(fallback, None, "{text}");
        }
        for text in [
            "172.32.0.1",
            "100.128.0.1",
            "notlocal.com",
            "localhost.example.com",
            "mylan.com",
        ] {
            assert!(url(text).0.starts_with("https://"), "{text}");
        }
    }

    #[test]
    fn extensions_shortcut_is_local_and_exact() {
        for text in ["chrome:/extensions", " CHROME:/Extensions/ "] {
            assert_eq!(url(text), ("chrome://extensions/".to_owned(), None));
            assert!(!shows_search_switcher(text, false));
        }
        for text in ["chrome:/extensions.example", "chrome:/extensions/extra"] {
            assert!(resolve_url(text, |_| false).is_none());
        }
    }

    #[test]
    fn explicit_urls_are_kept() {
        for text in [
            "http://192.168.1.1",
            "https://example.com",
            "HTTP://example.com",
            "chrome://downloads/",
            "chrome://extensions",
            "chrome://extensions/?id=test",
            "file:///C:/x.pdf",
            "about:blank",
            "ABOUT:version",
            "tg://join?invite=x",
            "mailto:a@example.invalid",
        ] {
            assert_eq!(url(text), (text.to_owned(), None), "{text}");
        }
        // "://" in a query is not a scheme.
        assert_eq!(
            url("localhost:3000/?next=http://x").0,
            "http://localhost:3000/?next=http://x"
        );
        assert_eq!(
            resolve("   ", |_| false, &crate::search::SearchConfig::default()),
            None
        );
    }

    #[test]
    fn non_url_queries_respect_default_and_aliases() {
        let none_cfg = crate::search::SearchConfig::default();
        for (query, expected) in [
            ("router", "router"),
            ("погода", "погода"),
            ("c:", "c:"),
            ("std::vec", "std::vec"),
            ("rust lang", "rust lang"),
            ("? localhost", "localhost"),
        ] {
            assert_eq!(
                resolve(query, |_| false, &none_cfg),
                Some(Resolution::SelectSearchEngine(expected.to_owned())),
                "{query}"
            );
            assert_eq!(resolve_url(query, |_| false), None, "{query}");
        }
        assert_eq!(resolve("?", |_| false, &none_cfg), None);

        assert_eq!(
            resolve("g rust", |_| false, &none_cfg),
            Some(Resolution::Navigate(Typed {
                url: "https://www.google.com/search?q=rust".to_owned(),
                http_fallback: None,
            }))
        );
        assert_eq!(
            resolve("y погода", |_| false, &none_cfg),
            Some(Resolution::Navigate(Typed {
                url: "https://yandex.ru/search/?text=%D0%BF%D0%BE%D0%B3%D0%BE%D0%B4%D0%B0"
                    .to_owned(),
                http_fallback: None,
            }))
        );
        assert_eq!(
            resolve("ddg privacy", |_| false, &none_cfg),
            Some(Resolution::Navigate(Typed {
                url: "https://duckduckgo.com/?q=privacy".to_owned(),
                http_fallback: None,
            }))
        );
        assert_eq!(
            resolve("b news", |_| false, &none_cfg),
            Some(Resolution::Navigate(Typed {
                url: "https://www.bing.com/search?q=news".to_owned(),
                http_fallback: None,
            }))
        );

        let ddg_cfg = crate::search::SearchConfig {
            default_id: Some("duckduckgo".to_owned()),
            ..Default::default()
        };
        assert_eq!(
            resolve("погода", |_| false, &ddg_cfg),
            Some(Resolution::Navigate(Typed {
                url: "https://duckduckgo.com/?q=%D0%BF%D0%BE%D0%B3%D0%BE%D0%B4%D0%B0".to_owned(),
                http_fallback: None,
            }))
        );
        assert_eq!(
            resolve("? localhost", |_| false, &ddg_cfg),
            Some(Resolution::Navigate(Typed {
                url: "https://duckduckgo.com/?q=localhost".to_owned(),
                http_fallback: None,
            }))
        );
        assert_eq!(url("router/"), ("http://router/".to_owned(), None));
        assert_eq!(url("http://router"), ("http://router".to_owned(), None));
    }

    #[test]
    fn typed_paths_open_as_files() {
        for (text, expected) in [
            ("C:\\Docs\\file.pdf", "file:///C:/Docs/file.pdf"),
            (
                "d:/My Files/a#1?.html",
                "file:///d:/My%20Files/a%231%3F.html",
            ),
            ("C:\\100%\\отчёт.pdf", "file:///C:/100%25/отчёт.pdf"),
            (
                "\\\\server\\share\\a b.txt",
                "file://server/share/a%20b.txt",
            ),
        ] {
            assert_eq!(url(text), (expected.to_owned(), None), "{text}");
        }
        assert_eq!(
            resolve_url("c:", |_| false),
            None,
            "a bare drive letter is not a path"
        );
    }

    #[test]
    fn fallback_never_follows_certificate_errors() {
        assert!(falls_back_to_http(-102) && falls_back_to_http(-107) && falls_back_to_http(-118));
        for code in [-3, -105, -200, -202, -207, -299, -310, 0] {
            assert!(!falls_back_to_http(code), "{code}");
        }
    }

    #[test]
    fn blank_page_shows_placeholder() {
        assert_eq!(display("about:blank"), "");
        assert_eq!(display("https://example.com/"), "https://example.com/");
    }

    #[test]
    fn shows_search_switcher_hides_for_urls_and_shows_for_empty_or_search_text() {
        for (text, has_override) in [
            ("", false),
            ("   ", false),
            ("погода", false),
            ("rust lang", false),
            ("g коты", false),
            ("?", false),
            ("? example.com", false),
            ("https://example.com", true),
            ("example.com", true),
        ] {
            assert!(
                shows_search_switcher(text, has_override),
                "expected visible for ({text:?}, {has_override})"
            );
        }
        for (text, has_override) in [
            ("https://example.com", false),
            ("http://127.0.0.1:5970/", false),
            ("chrome://settings/chrominimum", false),
            ("about:blank", false),
            ("file:///C:/test.html", false),
            ("example.com", false),
            ("localhost", false),
            ("localhost:8080/a", false),
            ("192.168.1.1", false),
            ("C:\\temp\\a.html", false),
            ("mailto:a@b.com", false),
        ] {
            assert!(
                !shows_search_switcher(text, has_override),
                "expected hidden for ({text:?}, {has_override})"
            );
        }
    }
}

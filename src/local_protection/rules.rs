//! Rules are data only. A bad rule never expands into a less specific match.
//! File format: SHA-256 of body, little-endian publication time, sorted
//! 16-byte SHA-256 prefixes of ASCII hosts or "host[:port]/path[?query]".
use ring::digest::{SHA256, digest};
use time::{OffsetDateTime, format_description::well_known::Rfc2822};
use url::{Position, Url};

pub const HEAD: usize = 40;
const KEY: usize = 16;
const DAY: u64 = 86400;
type Key = [u8; KEY];

pub fn version(file: &[u8]) -> u64 {
    file.get(32..40)
        .map(|b| u64::from_le_bytes(b.try_into().unwrap()))
        .unwrap_or(0)
}

fn fingerprint(s: &str) -> Key {
    digest(&SHA256, s.as_bytes()).as_ref()[..KEY]
        .try_into()
        .unwrap()
}

fn contains(file: &[u8], key: &Key) -> bool {
    file.get(HEAD..)
        .is_some_and(|body| body.as_chunks::<KEY>().0.binary_search(key).is_ok())
}

const RESERVED: &[&str] = &[
    "example.com",
    "example.org",
    "localhost",
    "com.pl",
    "co.uk",
    "com.au",
    "com.br",
    "co.jp",
    "github.io",
    "github.com",
    "google.com",
    "microsoft.com",
    "cert.pl",
    "hole.cert.pl",
    "jsdelivr.net",
    "gitlab.io",
    "ublockorigin.github.io",
    "malware-filter.gitlab.io",
    "pages.dev",
    "blogspot.com",
    "cloudfront.net",
    "azurewebsites.net",
    "amazonaws.com",
    "wordpress.com",
    "githubusercontent.com",
    "netlify.app",
    "workers.dev",
];

fn valid_host(h: &str) -> bool {
    h.len() <= 253
        && h.contains('.')
        && h.split('.').all(|l| {
            !l.is_empty()
                && l.len() <= 63
                && !l.starts_with('-')
                && !l.ends_with('-')
                && l.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        })
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Cert,
    Domains,
    Tif,
    Badware,
    Phishing,
}
use Kind::*;

pub struct Feed {
    pub name: &'static str,
    pub file: &'static str,
    pub url: &'static str,
    pub seed: &'static [u8],
    pub limit: usize,
    kind: Kind,
    min: usize,
    max: usize,
    marker: &'static str,
}

pub static FEEDS: [Feed; 5] = [
    Feed {
        name: "CERT Polska",
        file: "cert",
        url: "https://hole.cert.pl/domains/v2/domains.txt",
        seed: include_bytes!("cert.bin"),
        kind: Cert,
        limit: 12 << 20,
        min: 50000,
        max: 450000,
        marker: "",
    },
    Feed {
        name: "URLhaus",
        file: "urlhaus",
        url: "https://malware-filter.gitlab.io/urlhaus-filter/urlhaus-filter-domains-online.txt",
        seed: include_bytes!("malware.bin"),
        kind: Domains,
        limit: 2 << 20,
        min: 500,
        max: 100000,
        marker: "# Title: Online Malicious Domains Blocklist",
    },
    Feed {
        name: "Phishing URL Blocklist",
        file: "phishing",
        url: "https://malware-filter.gitlab.io/phishing-filter/phishing-filter.txt",
        seed: &[],
        kind: Phishing,
        limit: 10 << 20,
        min: 5000,
        max: 200000,
        marker: "! Title: Phishing URL Blocklist",
    },
    Feed {
        name: "uBlock Badware risks",
        file: "badware",
        url: "https://ublockorigin.github.io/uAssets/filters/badware.txt",
        seed: &[],
        kind: Badware,
        limit: 2 << 20,
        min: 500,
        max: 30000,
        marker: "! Title: uBlock₀ filters – Badware risks",
    },
    Feed {
        name: "HaGeZi TIF Medium",
        file: "tif",
        url: "https://cdn.jsdelivr.net/gh/hagezi/dns-blocklists@latest/wildcard/tif.medium-onlydomains.txt",
        seed: &[],
        kind: Tif,
        limit: 20 << 20,
        min: 100000,
        max: 800000,
        marker: "# Title: HaGeZi's Threat Intelligence Feeds - medium version",
    },
];

fn published(kind: Kind, data: &str, last: &str) -> Option<u64> {
    let date;
    let raw = if kind == Tif {
        let stamp = data
            .lines()
            .take(16)
            .find_map(|l| l.strip_prefix("# Last modified: "))?;
        date = stamp.strip_suffix(" UTC")?.to_owned() + ":00 +0000";
        &date
    } else {
        last
    };
    OffsetDateTime::parse(raw, &Rfc2822)
        .ok()?
        .unix_timestamp()
        .try_into()
        .ok()
}

// Only plain hosts and unambiguous, anchored document rules. No scriptlets,
// wildcards, cosmetic rules, exception inversions or arbitrary regex engines.
fn rule(kind: Kind, line: &str) -> Option<Key> {
    let raw = if matches!(kind, Badware | Phishing) && line.starts_with("||") {
        let core = line.strip_prefix("||")?;
        let core = core
            .strip_suffix("$all")
            .or_else(|| core.strip_suffix("$doc"))
            .unwrap_or(core);
        core.strip_suffix('^')?
    } else if kind == Badware {
        return None;
    } else {
        line
    };
    if let Some((host, path)) = raw.split_once('/') {
        if !matches!(kind, Phishing | Badware)
            || !line.starts_with("||")
            || !valid_host(host)
            || path.contains(['*', '^', '$', '#', '\\'])
        {
            return None;
        }
        let url = Url::parse(&format!("https://{raw}")).ok()?;
        Some(fingerprint(
            &url[Position::BeforeHost..Position::AfterQuery],
        ))
    } else {
        valid_host(raw).then(|| fingerprint(&raw.to_ascii_lowercase()))
    }
}

impl Feed {
    pub fn cache_limit(&self) -> usize {
        HEAD + self.max * KEY
    }
    fn valid_entries(&self, b: &[u8]) -> bool {
        (HEAD + self.min * KEY..=self.cache_limit()).contains(&b.len())
            && (b.len() - HEAD).is_multiple_of(KEY)
            && RESERVED.iter().all(|s| !contains(b, &fingerprint(s)))
    }
    pub fn valid_cache(&self, b: &[u8], now: u64) -> bool {
        self.valid_entries(b)
            && version(b) >= version(self.seed)
            && version(b) > 0
            && version(b) <= now + 300
            && digest(&SHA256, &b[32..]).as_ref() == &b[..32]
            && b[HEAD..]
                .as_chunks::<KEY>()
                .0
                .windows(2)
                .all(|pair| pair[0] < pair[1])
    }
    pub fn compile(&self, bytes: &[u8], last: &str, now: u64) -> Option<Vec<u8>> {
        let data = std::str::from_utf8(bytes).ok()?;
        if bytes.len() > self.limit || !data.starts_with(self.marker) {
            return None;
        }
        let stamp = published(self.kind, data, last)?;
        if stamp > now + 300 || stamp + 7 * DAY < now {
            return None;
        }
        let mut keys = Vec::new();
        let mut ignored = 0usize;
        let mut conditional = 0u32;
        for line in data.lines().map(str::trim) {
            if self.kind == Badware {
                if line.starts_with("!#if ") {
                    conditional += 1;
                }
                if line == "!#endif" {
                    conditional = conditional.checked_sub(1)?;
                }
                if conditional != 0 {
                    continue;
                }
            }
            if line.is_empty() || (self.kind != Cert && line.starts_with(['#', '!'])) {
                continue;
            }
            match rule(self.kind, line) {
                Some(k) => keys.push(k),
                None if matches!(self.kind, Cert | Domains | Tif) => return None,
                None => ignored += 1,
            }
            if keys.len() > self.max {
                return None;
            }
        }
        if conditional != 0
            || ignored > keys.len() * 2
            || (self.kind == Phishing && ignored > keys.len() / 10)
        {
            return None;
        }
        keys.sort_unstable();
        keys.dedup();
        let mut out = Vec::with_capacity(HEAD + KEY * keys.len());
        out.extend_from_slice(&[0; 32]);
        out.extend_from_slice(&stamp.to_le_bytes());
        out.extend_from_slice(keys.as_flattened());
        if !self.valid_entries(&out) {
            return None;
        }
        let checksum = digest(&SHA256, &out[32..]);
        out[..32].copy_from_slice(checksum.as_ref());
        Some(out)
    }
}

// The smoke harness exercises the same sorted-key lookup as the real lists.
// It cannot supply arbitrary rules, contacts or production domains.
pub fn test_snapshot(port: u16) -> Vec<u8> {
    let mut keys = [
        fingerprint("blocked.localhost"),
        fingerprint("xn--bcher-kva.localhost"),
        fingerprint(&format!("blocked-path.localhost:{port}/bad")),
    ];
    keys.sort_unstable();
    let mut out = vec![0; HEAD];
    out.extend_from_slice(keys.as_flattened());
    out
}

pub fn matches(url: &Url, files: [&[u8]; FEEDS.len()], fixtures: &[u8]) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    let mut h = host.trim_end_matches('.');
    if h.len() > 253 {
        return false;
    }
    // A query must not bypass a listed path. Rules with a query remain
    // specific to that query, including the ordering of its parameters.
    let path = &url[Position::AfterHost..Position::AfterPath];
    let with_query = url
        .query()
        .map(|_| &url[Position::AfterHost..Position::AfterQuery]);
    let ip = url
        .host()
        .is_some_and(|n| !matches!(n, url::Host::Domain(_)));
    let has_path_rules = !fixtures.is_empty()
        || FEEDS
            .iter()
            .zip(files)
            .any(|(f, file)| !file.is_empty() && matches!(f.kind, Badware | Phishing));
    while let Some((label, rest)) = h.split_once('.') {
        if !label.is_empty() {
            let key = fingerprint(h);
            if files.iter().any(|file| contains(file, &key)) || contains(fixtures, &key) {
                return true;
            }
            if has_path_rules {
                for suffix in [Some(path), with_query]
                    .into_iter()
                    .flatten()
                    .filter(|s| s.len() <= 4096)
                {
                    let key = fingerprint(&format!("{h}{suffix}"));
                    if contains(fixtures, &key)
                        || FEEDS.iter().zip(files).any(|(f, file)| {
                            matches!(f.kind, Badware | Phishing) && contains(file, &key)
                        })
                    {
                        return true;
                    }
                }
            }
        }
        if ip {
            break;
        }
        h = rest;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Feed {
        Feed {
            min: 2,
            max: 8,
            seed: &[],
            ..FEEDS[0]
        }
    }
    const DATE: &str = "Sun, 27 Dec 2026 17:10:06 GMT";
    const NOW: u64 = 1798391643;

    #[test]
    fn seed_files_are_intact_and_sorted() {
        for f in &FEEDS[..2] {
            assert!(f.valid_cache(f.seed, version(f.seed)));
            assert!(version(f.seed) > 0);
        }
    }

    #[test]
    fn navigation_preserves_host_and_path_boundaries() {
        let mut f = sample();
        f.kind = Phishing;
        let file=f.compile(b"blocked.example\nxn--bcher-kva.example\n||shared.example/bad^$all\n||shared.example/a?b=1^$all",DATE,NOW).unwrap();
        let matches = |text: &str| {
            super::matches(&Url::parse(text).unwrap(), [&[], &[], &file, &[], &[]], &[])
        };
        for blocked in [
            "http://blocked.example:8080",
            "https://a.blocked.example./",
            "https://user:pass@BLOCKED.example/a",
            "https://bücher.example/",
            "https://shared.example/bad#fragment",
            "https://shared.example/bad?source=mail",
            &format!("https://shared.example/bad?t={}", "x".repeat(5000)),
            "https://shared.example/a?b=1",
        ] {
            assert!(matches(blocked), "{blocked}");
        }
        for ok in [
            "https://blocked.example@ok.example",
            "https://notblocked.example",
            "http://ok.example/blocked.example",
            "https://blocked.example.evil/",
            "https://shared.example/bad-news",
            "https://shared.example/a?b=2",
            "https://shared.example/",
            "https://blocked.localhost/",
        ] {
            assert!(!matches(ok), "{ok}");
        }
    }

    #[test]
    fn malformed_or_old_responses_cannot_replace_a_snapshot() {
        let f = sample();
        for bad in [
            "",
            "<html>server error</html>",
            "a.example\ncom",
            "a.example\nco.uk",
            "a.example\na.example",
            "ok.example\nfoo.example/$doc",
        ] {
            assert!(f.compile(bad.as_bytes(), DATE, NOW).is_none(), "{bad}");
        }
        let raw = b"one.example\ntwo.example";
        assert!(f.compile(raw, "", NOW).is_none());
        assert!(f.compile(raw, DATE, NOW - 3600).is_none());
        assert!(f.compile(raw, DATE, NOW + 86400 * 9).is_none());
        let mut file = f.compile(raw, DATE, NOW).unwrap();
        assert!(f.valid_cache(&file, NOW));
        for i in 0..file.len() {
            assert!(!f.valid_cache(&file[..i], NOW));
        }
        file[41] ^= 1;
        assert!(!f.valid_cache(&file, NOW));
        assert!(rule(Badware, "||bad.example^$doc").is_some());
        for invalid in [
            "@@||good.example^",
            "||good.example^$script",
            "||good.example/a*$doc",
            "||*.example^$doc",
            "example.org##.banner",
        ] {
            assert!(rule(Badware, invalid).is_none());
        }
        assert_eq!(
            published(Tif, "# Last modified: 27 Dec 2026 14:58 UTC", ""),
            Some(1798383480)
        );
    }
}

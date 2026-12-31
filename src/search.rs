//! Address bar search engines, aliases, and URL template formatting (D050, D059).
//!
//! Pure configuration and query-building logic without network requests,
//! suggestions, background threads, or extra dependencies.

pub const MAX_CUSTOM_ENGINES: usize = 32;
const MAX_ID_LEN: usize = 32;
const MAX_NAME_LEN: usize = 64;
const MAX_KEYWORD_LEN: usize = 16;
const MAX_TEMPLATE_LEN: usize = 2048;

pub const BUILTIN_ENGINES: [(&str, &str, &str, &str); 4] = [
    (
        "google",
        "Google",
        "g",
        "https://www.google.com/search?q={query}",
    ),
    (
        "yandex",
        "Yandex",
        "y",
        "https://yandex.ru/search/?text={query}",
    ),
    ("bing", "Bing", "b", "https://www.bing.com/search?q={query}"),
    (
        "duckduckgo",
        "DuckDuckGo",
        "ddg",
        "https://duckduckgo.com/?q={query}",
    ),
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CustomEngine {
    pub id: String,
    pub name: String,
    pub keyword: String,
    pub url: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EngineView<S = String> {
    pub id: S,
    pub name: S,
    pub keyword: S,
    pub url: S,
    pub custom: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SearchConfig {
    pub default_id: Option<String>,
    pub custom: Vec<CustomEngine>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AddError {
    InvalidName,
    InvalidKeyword,
    DuplicateKeyword,
    InvalidUrl,
    LimitReached,
}

impl AddError {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::InvalidName => "invalid_name",
            Self::InvalidKeyword => "invalid_keyword",
            Self::DuplicateKeyword => "duplicate_keyword",
            Self::InvalidUrl => "invalid_url",
            Self::LimitReached => "limit_reached",
        }
    }
}

pub fn is_valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_ID_LEN
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
}

pub fn is_builtin_id(id: &str) -> bool {
    BUILTIN_ENGINES.iter().any(|(bid, ..)| *bid == id)
}

pub fn normalize_name(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().any(|c| c.is_ascii_control())
        || trimmed.chars().count() > MAX_NAME_LEN
    {
        return None;
    }
    Some(trimmed.to_owned())
}

pub fn normalize_keyword(raw: &str) -> Option<String> {
    let normalized = raw.trim().to_ascii_lowercase();
    if normalized.is_empty() {
        return Some(String::new());
    }
    if normalized.len() > MAX_KEYWORD_LEN
        || !normalized
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
    {
        return None;
    }
    Some(normalized)
}

pub fn normalize_template(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_TEMPLATE_LEN
        || trimmed
            .chars()
            .any(|c| c.is_ascii_control() || c.is_whitespace())
    {
        return None;
    }
    let after_scheme = if trimmed
        .get(..8)
        .is_some_and(|p| p.eq_ignore_ascii_case("https://"))
    {
        &trimmed[8..]
    } else if trimmed
        .get(..7)
        .is_some_and(|p| p.eq_ignore_ascii_case("http://"))
    {
        &trimmed[7..]
    } else {
        return None;
    };
    let host = after_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default();
    if host.is_empty() || host.contains("{query}") || host.contains("%s") {
        return None;
    }
    if !trimmed.contains("{query}") && !trimmed.contains("%s") {
        return None;
    }
    // Validate the persisted form too. Expanding %s must not make a saved
    // engine fail validation when shell-settings is read back.
    let normalized = trimmed.replace("%s", "{query}");
    (normalized.len() <= MAX_TEMPLATE_LEN).then_some(normalized)
}

pub fn percent_encode(query: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(query.len() * 3);
    for &b in query.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(b as char);
            }
            _ => {
                out.push('%');
                out.push(HEX[(b >> 4) as usize] as char);
                out.push(HEX[(b & 0x0f) as usize] as char);
            }
        }
    }
    out
}

pub fn build_query_url(template: &str, query: &str) -> String {
    let encoded = percent_encode(query);
    if template.contains("{query}") {
        template.replace("{query}", &encoded)
    } else {
        template.replace("%s", &encoded)
    }
}

pub fn parse_custom_line(value: &str) -> Option<CustomEngine> {
    let mut parts = value.split('\t');
    let id = parts.next()?.trim();
    let name = parts.next()?;
    let keyword = parts.next()?;
    let url = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    if !is_valid_id(id) || is_builtin_id(id) {
        return None;
    }
    Some(CustomEngine {
        id: id.to_owned(),
        name: normalize_name(name)?,
        keyword: normalize_keyword(keyword)?,
        url: normalize_template(url)?,
    })
}

pub fn format_custom_line(engine: &CustomEngine) -> String {
    format!(
        "{}\t{}\t{}\t{}",
        engine.id, engine.name, engine.keyword, engine.url
    )
}

impl SearchConfig {
    // Lookups borrow the configuration. Only the menu and settings response
    // need an owned snapshot that outlives it.
    fn entries(&self) -> impl Iterator<Item = EngineView<&str>> {
        let presets = BUILTIN_ENGINES
            .into_iter()
            .map(|(id, name, keyword, url)| EngineView {
                id,
                name,
                keyword,
                url,
                custom: false,
            });
        presets.chain(self.custom.iter().map(|engine| EngineView {
            id: engine.id.as_str(),
            name: engine.name.as_str(),
            keyword: engine.keyword.as_str(),
            url: engine.url.as_str(),
            custom: true,
        }))
    }

    pub fn engines(&self) -> Vec<EngineView> {
        self.entries()
            .map(|e| EngineView {
                id: e.id.to_owned(),
                name: e.name.to_owned(),
                keyword: e.keyword.to_owned(),
                url: e.url.to_owned(),
                custom: e.custom,
            })
            .collect()
    }

    pub fn has_engine(&self, id: &str) -> bool {
        is_builtin_id(id) || self.custom.iter().any(|e| e.id == id)
    }

    pub fn sanitize_default(&mut self) {
        if let Some(id) = &self.default_id
            && !self.has_engine(id)
        {
            self.default_id = None;
        }
    }

    pub fn alias_query_url(&self, text: &str) -> Option<String> {
        let trimmed = text.trim();
        let split_at = trimmed.find([' ', '\t'])?;
        let (first, rest) = trimmed.split_at(split_at);
        let query = rest.trim();
        if first.is_empty() || query.is_empty() {
            return None;
        }
        let engine = self
            .entries()
            .find(|e| e.keyword.eq_ignore_ascii_case(first))?;
        Some(build_query_url(engine.url, query))
    }

    pub fn find_engine(&self, id: &str) -> Option<EngineView<&str>> {
        self.entries().find(|e| e.id == id)
    }

    pub fn query_url_for(&self, id: &str, query: &str) -> Option<String> {
        let engine = self.find_engine(id)?;
        Some(build_query_url(engine.url, query.trim()))
    }

    pub fn default_query_url(&self, query: &str) -> Option<String> {
        let id = self.default_id.as_deref()?;
        self.query_url_for(id, query)
    }

    pub fn has_keyword(&self, keyword: &str) -> bool {
        !keyword.is_empty()
            && self
                .entries()
                .any(|e| e.keyword.eq_ignore_ascii_case(keyword))
    }

    pub fn add_custom(
        &mut self,
        name: &str,
        keyword: &str,
        url: &str,
    ) -> Result<CustomEngine, AddError> {
        if self.custom.len() >= MAX_CUSTOM_ENGINES {
            return Err(AddError::LimitReached);
        }
        let name = normalize_name(name).ok_or(AddError::InvalidName)?;
        let keyword = normalize_keyword(keyword).ok_or(AddError::InvalidKeyword)?;
        if self.has_keyword(&keyword) {
            return Err(AddError::DuplicateKeyword);
        }
        let url = normalize_template(url)
            .filter(|url| crate::address_input::has_web_host(url))
            .ok_or(AddError::InvalidUrl)?;

        let mut index = 1usize;
        let id = loop {
            let candidate = format!("custom-{index}");
            if !self.has_engine(&candidate) {
                break candidate;
            }
            index += 1;
        };
        let engine = CustomEngine {
            id,
            name,
            keyword,
            url,
        };
        self.custom.push(engine.clone());
        Ok(engine)
    }

    pub fn remove_custom(&mut self, id: &str) -> bool {
        let before = self.custom.len();
        self.custom.retain(|e| e.id != id);
        let removed = self.custom.len() < before;
        if removed && self.default_id.as_deref() == Some(id) {
            self.default_id = None;
        }
        removed
    }
}

pub fn badge_glyph(engine: Option<&EngineView<&str>>) -> String {
    let Some(engine) = engine else {
        return "?".to_owned();
    };
    match engine.id {
        "google" => "G".to_owned(),
        "yandex" => "Я".to_owned(),
        "bing" => "B".to_owned(),
        "duckduckgo" => "D".to_owned(),
        _ => engine
            .name
            .chars()
            .find(|c| c.is_alphanumeric())
            .map(|c| c.to_uppercase().collect())
            .unwrap_or_else(|| "S".to_owned()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtins_cover_four_https_presets_with_no_default() {
        let cfg = SearchConfig::default();
        assert_eq!(cfg.default_id, None);
        let engines = cfg.engines();
        assert_eq!(engines.len(), 4);
        assert_eq!(
            engines
                .iter()
                .map(|e| (e.id.as_str(), e.keyword.as_str()))
                .collect::<Vec<_>>(),
            vec![
                ("google", "g"),
                ("yandex", "y"),
                ("bing", "b"),
                ("duckduckgo", "ddg"),
            ]
        );
        for engine in &engines {
            assert!(engine.url.starts_with("https://"), "{}", engine.id);
            assert!(engine.url.contains("{query}"), "{}", engine.id);
            assert!(!engine.custom);
        }
    }

    #[test]
    fn percent_encode_and_query_url_handle_utf8_and_reserved() {
        assert_eq!(
            build_query_url("https://duckduckgo.com/?q={query}", "a&b=c?d+e %"),
            "https://duckduckgo.com/?q=a%26b%3Dc%3Fd%2Be%20%25"
        );
        assert_eq!(
            build_query_url("https://yandex.ru/search/?text={query}", "погода москва"),
            "https://yandex.ru/search/?text=%D0%BF%D0%BE%D0%B3%D0%BE%D0%B4%D0%B0%20%D0%BC%D0%BE%D1%81%D0%BA%D0%B2%D0%B0"
        );
    }

    #[test]
    fn aliases_match_case_insensitively_and_require_query() {
        let cfg = SearchConfig::default();
        assert_eq!(
            cfg.alias_query_url("G rust lang"),
            Some("https://www.google.com/search?q=rust%20lang".to_owned())
        );
        assert_eq!(
            cfg.alias_query_url("  ddg   privacy  "),
            Some("https://duckduckgo.com/?q=privacy".to_owned())
        );
        assert_eq!(cfg.alias_query_url("g"), None);
        assert_eq!(cfg.alias_query_url("g   "), None);
        assert_eq!(cfg.alias_query_url("unknown query"), None);
    }

    #[test]
    fn custom_engines_validate_normalize_and_cleanup_default() {
        let mut cfg = SearchConfig::default();
        assert_eq!(
            cfg.add_custom("", "loc", "https://ex.test/?q={query}"),
            Err(AddError::InvalidName)
        );
        assert_eq!(
            cfg.add_custom("Local", "bad alias", "https://ex.test/?q={query}"),
            Err(AddError::InvalidKeyword)
        );
        assert_eq!(
            cfg.add_custom("Local", "G", "https://ex.test/?q={query}"),
            Err(AddError::DuplicateKeyword)
        );
        assert_eq!(
            cfg.add_custom("Bad", "bad", "javascript:{query}"),
            Err(AddError::InvalidUrl)
        );
        assert_eq!(
            cfg.add_custom("BadHost", "bh", "https://{query}/search"),
            Err(AddError::InvalidUrl)
        );

        let added = cfg
            .add_custom("Local", "LOC", "http://127.0.0.1:8080/search?q=%s")
            .unwrap();
        assert_eq!(added.id, "custom-1");
        assert_eq!(added.keyword, "loc");
        assert_eq!(added.url, "http://127.0.0.1:8080/search?q={query}");

        assert_eq!(
            cfg.add_custom("Another", "loc", "https://ex.test/?q={query}"),
            Err(AddError::DuplicateKeyword)
        );

        let roundtrip = parse_custom_line(&format_custom_line(&added)).unwrap();
        assert_eq!(roundtrip, added);

        cfg.default_id = Some(added.id.clone());
        assert_eq!(
            cfg.query_url_for("google", "rust"),
            Some("https://www.google.com/search?q=rust".to_owned())
        );
        assert_eq!(
            cfg.query_url_for("custom-1", "rust"),
            Some("http://127.0.0.1:8080/search?q=rust".to_owned())
        );
        assert_eq!(cfg.query_url_for("missing", "rust"), None);
        assert_eq!(
            cfg.default_query_url("привет"),
            Some("http://127.0.0.1:8080/search?q=%D0%BF%D1%80%D0%B8%D0%B2%D0%B5%D1%82".to_owned())
        );
        assert!(cfg.remove_custom("custom-1"));
        assert_eq!(cfg.default_id, None);
        assert!(!cfg.remove_custom("custom-1"));
    }

    #[test]
    fn new_templates_require_a_host_without_discarding_existing_settings() {
        let mut cfg = SearchConfig::default();
        for url in [
            "https://:8080/?q={query}",
            "https://user@/?q={query}",
            "https://localhost:65536/?q={query}",
            "http://[::1/?q={query}",
            "https://localhost:abc/?q={query}",
        ] {
            assert_eq!(
                cfg.add_custom("Test", "test", url),
                Err(AddError::InvalidUrl)
            );
        }
        assert!(
            cfg.add_custom("Test", "test", "http://[::1]:8080/?q=%s")
                .is_ok()
        );
        let old = "custom-2\tLegacy\told\thttps://:8080/?q={query}";
        assert_eq!(format_custom_line(&parse_custom_line(old).unwrap()), old);
    }

    #[test]
    fn template_limit_applies_after_expanding_placeholders() {
        let prefix = "https://example.test/?q=";
        let padding = "x".repeat(MAX_TEMPLATE_LEN - prefix.len() - "{query}".len());
        let accepted = normalize_template(&format!("{prefix}{padding}%s")).unwrap();
        assert_eq!(accepted.len(), MAX_TEMPLATE_LEN);
        assert_eq!(
            normalize_template(&accepted).as_deref(),
            Some(accepted.as_str())
        );
        assert_eq!(normalize_template(&format!("{prefix}{padding}x%s")), None);
    }

    #[test]
    fn find_engine_and_badge_glyph_cover_none_builtins_and_custom() {
        let mut cfg = SearchConfig::default();
        assert_eq!(badge_glyph(None), "?");
        assert_eq!(
            badge_glyph(cfg.find_engine("google").as_ref()),
            "G".to_owned()
        );
        assert_eq!(
            badge_glyph(cfg.find_engine("yandex").as_ref()),
            "Я".to_owned()
        );
        assert_eq!(
            badge_glyph(cfg.find_engine("bing").as_ref()),
            "B".to_owned()
        );
        assert_eq!(
            badge_glyph(cfg.find_engine("duckduckgo").as_ref()),
            "D".to_owned()
        );
        assert_eq!(cfg.find_engine("missing"), None);

        let custom = cfg
            .add_custom(" киберпоиск", "kp", "https://ex.test/?q={query}")
            .unwrap();
        assert_eq!(
            badge_glyph(cfg.find_engine(&custom.id).as_ref()),
            "К".to_owned()
        );
    }
}

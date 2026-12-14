//! Synchronized Rust shell and Chromium/CEF UI language selection (D062).
//!
//! Resolves the active locale once at startup before `cef::initialize` and
//! exposes static EN/RU string selection without background work or extra crates.
use std::{path::Path, sync::OnceLock};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum LocalePref {
    #[default]
    Auto,
    EnUs,
    Ru,
}

impl LocalePref {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::EnUs => "en-US",
            Self::Ru => "ru",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        let trimmed = value.trim();
        if trimmed.eq_ignore_ascii_case("auto") {
            Some(Self::Auto)
        } else if trimmed.eq_ignore_ascii_case("en-US") || trimmed.eq_ignore_ascii_case("en") {
            Some(Self::EnUs)
        } else if trimmed.eq_ignore_ascii_case("ru") {
            Some(Self::Ru)
        } else {
            None
        }
    }

    pub fn cef_code(self) -> Option<&'static str> {
        match self {
            Self::Auto => None,
            Self::EnUs => Some("en-US"),
            Self::Ru => Some("ru"),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Lang {
    En,
    Ru,
}

impl Lang {
    pub fn cef_code(self) -> &'static str {
        match self {
            Self::En => "en-US",
            Self::Ru => "ru",
        }
    }

    pub fn from_code(code: &str) -> Option<Self> {
        let trimmed = code.trim();
        if trimmed.eq_ignore_ascii_case("en-US") || trimmed.eq_ignore_ascii_case("en") {
            Some(Self::En)
        } else if trimmed.eq_ignore_ascii_case("ru") {
            Some(Self::Ru)
        } else {
            None
        }
    }
}

static ACTIVE: OnceLock<Lang> = OnceLock::new();

pub fn init(lang: Lang) {
    let _ = ACTIVE.set(lang);
}

pub fn active() -> Lang {
    ACTIVE.get().copied().unwrap_or(Lang::Ru)
}

pub fn is_en() -> bool {
    active() == Lang::En
}

pub fn pick(lang: Lang, ru: &'static str, en: &'static str) -> &'static str {
    match lang {
        Lang::Ru => ru,
        Lang::En => en,
    }
}

pub fn t(ru: &'static str, en: &'static str) -> &'static str {
    pick(active(), ru, en)
}

pub fn installed_locales_in(locales_dir: &Path) -> Vec<&'static str> {
    let mut out = Vec::new();
    for (code, file) in [("en-US", "en-US.pak"), ("ru", "ru.pak")] {
        if locales_dir.join(file).is_file() {
            out.push(code);
        }
    }
    out
}

pub fn installed_locales() -> Vec<&'static str> {
    let Some(dir) = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|p| p.join("locales")))
    else {
        return Vec::new();
    };
    installed_locales_in(&dir)
}

pub fn system_prefers_russian() -> bool {
    #[cfg(target_os = "windows")]
    {
        let lang_id = unsafe { windows_sys::Win32::Globalization::GetUserDefaultUILanguage() };
        (lang_id & 0x03ff) == 0x19
    }
    #[cfg(not(target_os = "windows"))]
    {
        ["LC_ALL", "LANG"]
            .into_iter()
            .filter_map(|name| std::env::var(name).ok())
            .any(|v| v.get(..2).is_some_and(|p| p.eq_ignore_ascii_case("ru")))
    }
}

fn is_available(code: &str, available: &[&str]) -> bool {
    available.is_empty() || available.contains(&code)
}

pub fn resolve_locale(
    component_locale: Option<&str>,
    test_locale: Option<&str>,
    pref: LocalePref,
    install_locale: Option<&str>,
    system_is_ru: bool,
    available: &[&str],
) -> Lang {
    if let Some(lang) = component_locale.and_then(Lang::from_code) {
        return lang;
    }
    if let Some(lang) = test_locale.and_then(Lang::from_code) {
        return lang;
    }
    if let Some(code) = pref.cef_code()
        && let Some(lang) = Lang::from_code(code)
        && is_available(code, available)
    {
        return lang;
    }
    if let Some(code) = install_locale
        && let Some(lang) = Lang::from_code(code)
        && is_available(lang.cef_code(), available)
    {
        return lang;
    }
    if system_is_ru && is_available("ru", available) {
        Lang::Ru
    } else {
        Lang::En
    }
}

pub fn restart_required(
    pref: LocalePref,
    install_locale: Option<&str>,
    available: &[&str],
) -> bool {
    resolve_locale(
        None,
        None,
        pref,
        install_locale,
        system_prefers_russian(),
        available,
    ) != active()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn locale_pref_roundtrips_and_rejects_unknown() {
        for pref in [LocalePref::Auto, LocalePref::EnUs, LocalePref::Ru] {
            assert_eq!(LocalePref::parse(pref.as_str()), Some(pref));
        }
        assert_eq!(LocalePref::parse("en"), Some(LocalePref::EnUs));
        assert_eq!(LocalePref::parse("RU"), Some(LocalePref::Ru));
        assert_eq!(LocalePref::parse("fr"), None);
    }

    #[test]
    fn resolve_locale_precedence_and_pak_fallback() {
        let both = ["en-US", "ru"];
        assert_eq!(
            resolve_locale(
                Some("en-US"),
                Some("ru"),
                LocalePref::Ru,
                Some("ru"),
                true,
                &both
            ),
            Lang::En
        );
        assert_eq!(
            resolve_locale(None, Some("en-US"), LocalePref::Ru, Some("ru"), true, &both),
            Lang::En
        );
        assert_eq!(
            resolve_locale(None, None, LocalePref::EnUs, Some("ru"), true, &both),
            Lang::En
        );
        assert_eq!(
            resolve_locale(None, None, LocalePref::Auto, Some("ru"), false, &both),
            Lang::Ru
        );
        assert_eq!(
            resolve_locale(None, None, LocalePref::Auto, None, true, &both),
            Lang::Ru
        );
        assert_eq!(
            resolve_locale(None, None, LocalePref::Auto, None, false, &both),
            Lang::En
        );

        let en_only = ["en-US"];
        assert_eq!(
            resolve_locale(None, None, LocalePref::Ru, Some("ru"), true, &en_only),
            Lang::En
        );
    }

    #[test]
    fn installed_locales_in_checks_expected_pak_files() {
        let dir = std::env::temp_dir().join(format!("cm-locales-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("en-US.pak"), b"en").unwrap();
        assert_eq!(installed_locales_in(&dir), vec!["en-US"]);

        std::fs::write(dir.join("ru.pak"), b"ru").unwrap();
        assert_eq!(installed_locales_in(&dir), vec!["en-US", "ru"]);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

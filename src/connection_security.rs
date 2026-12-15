//! CEF owns certificate verification. This module only presents its result.
use cef::*;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum State {
    #[default]
    Unknown,
    Secure,
    Http,
    Local,
    Warning,
    CertificateError,
    LoadError,
}

impl State {
    pub fn text(self) -> &'static str {
        match self {
            Self::Unknown => crate::i18n::t(
                "Состояние соединения ещё не подтверждено",
                "Connection status has not been confirmed yet",
            ),
            Self::Secure => crate::i18n::t(
                "Защищённое соединение: сертификат проверен Chromium. Это не гарантия безопасности сайта",
                "Secure connection: certificate verified by Chromium. This does not guarantee site safety",
            ),
            Self::Http => crate::i18n::t(
                "Незащищённое соединение HTTP",
                "Unencrypted HTTP connection",
            ),
            Self::Local => crate::i18n::t(
                "Локальная или внутренняя страница: сертификат сайта не применяется",
                "Local or internal page: site certificates do not apply",
            ),
            Self::Warning => crate::i18n::t(
                "Предупреждение: небезопасное содержимое или непроверенное TLS-соединение",
                "Warning: insecure content or unverified TLS connection",
            ),
            Self::CertificateError => crate::i18n::t(
                "Ошибка сертификата: защищённое соединение не подтверждено",
                "Certificate error: secure connection could not be verified",
            ),
            Self::LoadError => crate::i18n::t(
                "Ошибка загрузки: состояние соединения не подтверждено",
                "Load error: connection status could not be verified",
            ),
        }
    }
}

pub fn read(browser: Option<&Browser>) -> State {
    let Some(entry) = browser
        .and_then(|b| b.host())
        .and_then(|h| h.visible_navigation_entry())
    else {
        return State::Unknown;
    };
    let url = CefString::from(&entry.url()).to_string();
    let scheme = url.split(':').next().unwrap_or_default();
    if scheme.eq_ignore_ascii_case("http") {
        return State::Http;
    }
    if !scheme.eq_ignore_ascii_case("https") {
        return State::Local;
    }
    let Some(ssl) = entry.sslstatus() else {
        return State::Unknown;
    };
    classify(
        ssl.is_secure_connection() != 0,
        is_cert_status_error(ssl.cert_status()) != 0,
        ssl.x509_certificate().is_some(),
        ssl.content_status() != SslContentStatus::NORMAL_CONTENT,
    )
}

fn classify(secure: bool, cert_error: bool, certificate: bool, mixed: bool) -> State {
    if cert_error {
        State::CertificateError
    } else if !secure || !certificate || mixed {
        State::Warning
    } else {
        State::Secure
    }
}

macro_rules! lock {
    ($name:literal) => {
        (
            include_bytes!(concat!("../assets/icons/lock-", $name, ".png")).as_slice(),
            include_bytes!(concat!("../assets/icons/lock-", $name, "@2x.png")).as_slice(),
        )
    };
}

// Shape and colour both carry state. The locks are drawn as SVG
// (assets/icons/lock-*.svg) and rasterised at 1x/2x by
// scripts/render-svg-icons.cjs; internal pages show no lock.
pub fn has_icon(state: State) -> bool {
    !matches!(state, State::Unknown | State::Local)
}

pub fn paint(button: &LabelButton, state: State) {
    let view = View::from(button);
    let pal = crate::theme::palette_for_view(&view);
    view.set_background_color(pal.bg_field);
    let png = match state {
        State::Secure => Some(lock!("secure")),
        State::CertificateError | State::LoadError => Some(lock!("error")),
        State::Warning => Some(lock!("warning")),
        State::Http => Some(lock!("open")),
        State::Unknown | State::Local => None,
    };
    button.set_visible(png.is_some() as i32);
    if let Some((one, two)) = png
        && let Some(mut image) = image_create()
        && image.add_png(1.0, Some(one)) != 0
    {
        image.add_png(2.0, Some(two));
        button.set_image(ButtonState::NORMAL, Some(&mut image));
    }
    let text = CefString::from(state.text());
    button.set_tooltip_text(Some(&text));
    button.set_accessible_name(Some(&text));
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn never_green_without_verified_certificate_and_clean_content() {
        for secure in [false, true] {
            for error in [false, true] {
                for certificate in [false, true] {
                    for mixed in [false, true] {
                        assert_eq!(
                            classify(secure, error, certificate, mixed) == State::Secure,
                            secure && !error && certificate && !mixed
                        );
                    }
                }
            }
        }
    }
}

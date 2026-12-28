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
            include_bytes!(concat!("../assets/icons/lock-", $name, ".alpha")).as_slice(),
            include_bytes!(concat!("../assets/icons/lock-", $name, "@2x.alpha")).as_slice(),
        )
    };
}

// Keep CEF image handles on the UI thread and release them before CefShutdown.
type LockImageKey = (u8, crate::theme::Palette, usize);
thread_local! {
    static LOCK_IMAGES: std::cell::RefCell<Vec<(LockImageKey, Image)>> = const { std::cell::RefCell::new(Vec::new()) };
}

pub fn clear_images() {
    LOCK_IMAGES.with_borrow_mut(Vec::clear);
}

fn state_color(state: State, pal: &crate::theme::Palette, hovered: bool) -> u32 {
    match state {
        State::Secure => {
            if pal.is_dark {
                0xff3e_b55e
            } else {
                0xff0f_662c
            }
        }
        State::Warning => {
            if pal.is_dark {
                0xfff9_ab00
            } else {
                0xff91_4b00
            }
        }
        State::CertificateError | State::LoadError => {
            if pal.is_dark {
                0xfff2_8b82
            } else {
                0xffb3_1d1a
            }
        }
        State::Http => {
            if hovered {
                pal.fg_primary
            } else {
                pal.fg_secondary
            }
        }
        State::Unknown | State::Local => pal.fg_secondary,
    }
}

// Shape and colour both carry state. The locks are drawn as SVG
// (assets/icons/lock-*.svg) and rasterised as 16x16 / 32x32 alpha masks by
// scripts/render-svg-icons.cjs --alpha 16; internal pages show no lock.
pub fn has_icon(state: State) -> bool {
    !matches!(state, State::Unknown | State::Local)
}

pub fn paint(button: &LabelButton, state: State) {
    let view = View::from(button);
    let pal = crate::theme::palette_for_view(&view);
    view.set_background_color(pal.bg_field);
    let (kind, masks) = match state {
        State::Secure => (1u8, Some(lock!("secure"))),
        State::CertificateError | State::LoadError => (2u8, Some(lock!("error"))),
        State::Warning => (3u8, Some(lock!("warning"))),
        State::Http => (4u8, Some(lock!("open"))),
        State::Unknown | State::Local => (0u8, None),
    };
    button.set_visible(masks.is_some() as i32);
    if let Some((one, two)) = masks {
        const WIDTH: usize = crate::theme::ADDRESS_SLOT_WIDTH as usize;
        const HEIGHT: usize = crate::theme::FIELD_HEIGHT as usize;
        let normal_fg = state_color(state, &pal, false);
        let active_fg = state_color(state, &pal, true);
        let states = [
            (ButtonState::NORMAL, None, normal_fg),
            (ButtonState::HOVERED, Some(pal.bg_hover), active_fg),
            (ButtonState::PRESSED, Some(pal.bg_pressed), active_fg),
            (ButtonState::DISABLED, None, pal.fg_disabled),
        ];
        for (index, (btn_state, bg, fg)) in states.into_iter().enumerate() {
            let key = (kind, pal, index);
            let hit = LOCK_IMAGES.with_borrow(|cache| {
                cache
                    .iter()
                    .find(|(k, _)| k == &key)
                    .map(|(_, img)| img.clone())
            });
            if let Some(mut image) = hit {
                button.set_image(btn_state, Some(&mut image));
                continue;
            }
            let Some(mut image) = image_create() else {
                continue;
            };
            for (scale, factor, mask, glyph_size) in
                [(1.0f32, 1usize, one, 16usize), (2.0, 2, two, 32)]
            {
                let w = WIDTH * factor;
                let h = HEIGHT * factor;
                let pill_border = bg.map(|_| (pal.bevel_highlight, factor as f32));
                let bitmap = crate::theme::compose_button_bitmap(
                    w,
                    h,
                    crate::theme::SPACE_01 as f32 * factor as f32,
                    crate::theme::RADIUS_CONTROL * factor as f32,
                    bg,
                    pill_border,
                    mask,
                    glyph_size,
                    fg,
                );
                image.add_bitmap(
                    scale,
                    w as i32,
                    h as i32,
                    ColorType::RGBA_8888,
                    AlphaType::POSTMULTIPLIED,
                    Some(&bitmap),
                );
            }
            LOCK_IMAGES.with_borrow_mut(|cache| {
                if cache.len() >= 64 {
                    cache.clear();
                }
                cache.push((key, image.clone()));
            });
            button.set_image(btn_state, Some(&mut image));
        }
    }
    let text = CefString::from(state.text());
    button.set_tooltip_text(Some(&text));
    button.set_accessible_name(Some(&text));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::theme::{contrast_ratio, palette};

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

    #[test]
    fn state_colors_meet_wcag_aa_on_field_and_hover() {
        for base in [0xff27_2725, 0xfff6_f5f1] {
            let pal = palette(base);
            for state in [
                State::Secure,
                State::Warning,
                State::CertificateError,
                State::LoadError,
                State::Http,
            ] {
                for hovered in [false, true] {
                    let fg = state_color(state, &pal, hovered);
                    let on_field = contrast_ratio(fg, pal.bg_field);
                    let on_hover = contrast_ratio(fg, pal.bg_hover);
                    assert!(
                        on_field >= 4.5,
                        "dark={} {state:?} hovered={hovered} fg={fg:#x} on bg_field={:#x}: {on_field:.2}",
                        pal.is_dark,
                        pal.bg_field
                    );
                    assert!(
                        on_hover >= 4.5,
                        "dark={} {state:?} hovered={hovered} fg={fg:#x} on bg_hover={:#x}: {on_hover:.2}",
                        pal.is_dark,
                        pal.bg_hover
                    );
                }
            }
        }
    }

    #[test]
    fn alpha_masks_have_expected_dimensions_and_cutouts() {
        for (name, (one, two), cutout) in [
            ("secure", lock!("secure"), true),
            ("warning", lock!("warning"), true),
            ("error", lock!("error"), true),
            ("open", lock!("open"), false),
        ] {
            assert_eq!(one.len(), 256, "{name} 1x mask must be 16x16");
            assert_eq!(two.len(), 1024, "{name} 2x mask must be 32x32");
            if cutout {
                let body: Vec<u8> = (8..15)
                    .flat_map(|y| (3..13).map(move |x| one[y * 16 + x]))
                    .collect();
                assert!(
                    body.contains(&0) && body.contains(&255),
                    "{name} body must contain both opaque (255) and cutout (0) pixels"
                );
            }
        }
    }
}

//! Event-driven native button images using the current CEF theme palette.
use cef::*;

#[derive(Clone, Copy)]
pub enum Icon {
    Back,
    Forward,
    Reload,
    Stop,
    Download,
    /// Downloads in progress: the engine's ring (patch 0014) with the
    /// percent or file count as text in its centre, no glyph.
    DownloadHidden,
    Menu,
    /// Page audio muted (D049).
    Muted,
    /// Window caption buttons of the frameless window (D055).
    Minimize,
    Maximize,
    Restore,
    CloseWindow,
    /// A tab's close button.
    CloseTab,
}

/// Coverage masks rendered from assets/icons/*.svg by
/// `scripts/render-svg-icons.cjs --alpha 24`: 24x24 (1x) and 48x48 (2x).
type Masks = (&'static [u8], &'static [u8]);

macro_rules! masks {
    ($name:literal) => {
        (
            include_bytes!(concat!("../assets/icons/", $name, ".alpha")).as_slice(),
            include_bytes!(concat!("../assets/icons/", $name, "@2x.alpha")).as_slice(),
        )
    };
}

fn masks(icon: Icon) -> Option<Masks> {
    Some(match icon {
        Icon::Back => masks!("back"),
        Icon::Forward => masks!("forward"),
        Icon::Reload => masks!("reload"),
        Icon::Stop => masks!("stop"),
        Icon::Download => masks!("download"),
        Icon::DownloadHidden => return None,
        Icon::Menu => masks!("menu"),
        Icon::Muted => masks!("muted"),
        Icon::Minimize => masks!("win-minimize"),
        Icon::Maximize => masks!("win-maximize"),
        Icon::Restore => masks!("win-restore"),
        Icon::CloseWindow => masks!("win-close"),
        Icon::CloseTab => masks!("tab-close"),
    })
}

fn tinted(mask: &[u8], color: u32) -> Vec<u8> {
    let mut pixels = Vec::with_capacity(mask.len() * 4);
    for alpha in mask.iter().copied() {
        pixels.extend_from_slice(&[
            (color >> 16) as u8,
            (color >> 8) as u8,
            color as u8,
            (u32::from(alpha) * (color >> 24) / 255) as u8,
        ]);
    }
    pixels
}

pub fn configure(button: &LabelButton, icon: Icon) {
    button.set_focusable(1);
    button.set_ink_drop_enabled(1);
    apply(button, icon, false);
}

pub fn apply_view(view: Option<&mut View>, icon: Icon, focused: bool) {
    if let Some(button) = view
        .and_then(|v| v.as_button())
        .and_then(|b| b.as_label_button())
    {
        apply(&button, icon, focused);
    }
}

pub fn apply(button: &LabelButton, icon: Icon, focused: bool) {
    use sys::cef_color_id_t::*;
    let foreground = button.theme_color(CEF_ColorPrimaryForeground as i32);
    let disabled = button.theme_color(CEF_ColorDisabledForeground as i32);
    let accent =
        button.theme_color(CEF_ColorAccentWithGuaranteedContrastAtopPrimaryBackground as i32);
    for (state, color) in [
        (
            ButtonState::NORMAL,
            if focused { accent } else { foreground },
        ),
        (ButtonState::HOVERED, accent),
        (ButtonState::PRESSED, accent),
        (ButtonState::DISABLED, disabled),
    ] {
        // CEF owns the hover/press background and keyboard focus border.
        // The bitmap contains only the glyph, avoiding nested square outlines.
        // The badge text (download percent or count) uses the glyph's colour.
        button.set_text_color(state, color);
        let Some((one, two)) = masks(icon) else {
            button.set_image(state, None);
            continue;
        };
        let Some(mut image) = image_create() else {
            continue;
        };
        for (scale, size, mask) in [(1.0, 24, one), (2.0, 48, two)] {
            image.add_bitmap(
                scale,
                size,
                size,
                ColorType::RGBA_8888,
                AlphaType::POSTMULTIPLIED,
                Some(&tinted(mask, color)),
            );
        }
        button.set_image(state, Some(&mut image));
    }
}

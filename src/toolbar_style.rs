//! Event-driven native button images using the ChroMinimum design palette.
use crate::theme::{self, CAPTION_WIDTH, Palette, STRIP_HEIGHT, TOOLBAR_BUTTON};
use cef::*;

#[derive(Clone, Copy, PartialEq, Eq)]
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
    /// Open a new tab (`+`) in the tab strip.
    NewTab,
    /// Scroll the tab strip left or right.
    ScrollLeft,
    ScrollRight,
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
        Icon::NewTab => masks!("tab-add"),
        Icon::ScrollLeft => masks!("chevron-left"),
        Icon::ScrollRight => masks!("chevron-right"),
    })
}

struct Surface {
    width: usize,
    height: usize,
    inset: f32,
    radius: f32,
}

fn surface(icon: Icon) -> Surface {
    match icon {
        Icon::Minimize | Icon::Maximize | Icon::Restore | Icon::CloseWindow => Surface {
            width: CAPTION_WIDTH as usize,
            height: STRIP_HEIGHT as usize,
            inset: 0.0,
            radius: 0.0,
        },
        Icon::CloseTab => Surface {
            width: 24,
            height: 24,
            inset: theme::SPACE_01 as f32,
            radius: theme::RADIUS_CONTROL,
        },
        Icon::ScrollLeft | Icon::ScrollRight => Surface {
            width: 24,
            height: theme::INACTIVE_TAB_HEIGHT as usize,
            inset: theme::SPACE_01 as f32,
            radius: theme::RADIUS_CONTROL,
        },
        Icon::NewTab => Surface {
            width: 36,
            height: theme::INACTIVE_TAB_HEIGHT as usize,
            inset: theme::SPACE_01 as f32,
            radius: theme::RADIUS_CONTROL,
        },
        Icon::Muted => Surface {
            width: TOOLBAR_BUTTON as usize,
            height: theme::FIELD_HEIGHT as usize,
            inset: theme::SPACE_01 as f32,
            radius: theme::RADIUS_CONTROL,
        },
        _ => Surface {
            width: TOOLBAR_BUTTON as usize,
            height: TOOLBAR_BUTTON as usize,
            inset: theme::SPACE_01 as f32,
            radius: theme::RADIUS_CONTROL,
        },
    }
}

fn state_colors(icon: Icon, focused: bool, pal: &Palette) -> [(ButtonState, Option<u32>, u32); 4] {
    let normal_fg = match icon {
        Icon::CloseTab | Icon::NewTab | Icon::ScrollLeft | Icon::ScrollRight => {
            if focused {
                pal.accent
            } else {
                pal.fg_secondary
            }
        }
        _ => {
            if focused {
                pal.accent
            } else {
                pal.fg_primary
            }
        }
    };
    let (hover_bg, hover_fg, press_bg, press_fg) = match icon {
        Icon::CloseWindow => (
            pal.danger_hover,
            pal.danger_fg,
            pal.danger_pressed,
            pal.danger_fg,
        ),
        _ => (pal.bg_hover, pal.fg_primary, pal.bg_pressed, pal.fg_primary),
    };
    [
        (ButtonState::NORMAL, None, normal_fg),
        (ButtonState::HOVERED, Some(hover_bg), hover_fg),
        (ButtonState::PRESSED, Some(press_bg), press_fg),
        (ButtonState::DISABLED, None, pal.fg_disabled),
    ]
}

pub fn configure(button: &LabelButton, icon: Icon) {
    button.set_focusable(0);
    button.set_ink_drop_enabled(0);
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
    let pal = theme::palette_for_view(&View::from(button));
    apply_with_palette(button, icon, focused, &pal);
}

fn base_background(icon: Icon, pal: &Palette) -> Option<u32> {
    match icon {
        Icon::Back
        | Icon::Forward
        | Icon::Reload
        | Icon::Stop
        | Icon::Download
        | Icon::DownloadHidden
        | Icon::Menu => Some(pal.bg_toolbar),
        Icon::Muted => Some(pal.bg_field),
        Icon::Minimize
        | Icon::Maximize
        | Icon::Restore
        | Icon::CloseWindow
        | Icon::NewTab
        | Icon::ScrollLeft
        | Icon::ScrollRight => Some(pal.bg_strip),
        Icon::CloseTab => None,
    }
}

// Keep CEF references on the UI thread, and drop them before CefShutdown.
type ImageKey = (Icon, bool, Palette, usize);
thread_local! {
    static IMAGES: std::cell::RefCell<Vec<(ImageKey, Image)>> = const {std::cell::RefCell::new(Vec::new())};
}

pub fn clear_images() {
    IMAGES.with_borrow_mut(Vec::clear);
}

pub fn apply_with_palette(button: &LabelButton, icon: Icon, focused: bool, pal: &Palette) {
    if let Some(bg) = base_background(icon, pal) {
        View::from(button).set_background_color(bg);
    }
    let geom = surface(icon);
    for (index, (state, bg, fg)) in state_colors(icon, focused, pal).into_iter().enumerate() {
        // The bitmap owns both the rounded hover/press pill and the glyph;
        // CEF's square ink-drop and mouse FocusRing stay disabled.
        button.set_text_color(state, fg);
        let Some((one, two)) = masks(icon) else {
            button.set_image(state, None);
            continue;
        };
        let key = (icon, focused, *pal, index);
        let hit = IMAGES.with_borrow(|cache| {
            cache
                .iter()
                .find(|(k, _)| k == &key)
                .map(|(_, img)| img.clone())
        });
        if let Some(mut image) = hit {
            button.set_image(state, Some(&mut image));
            continue;
        }
        let Some(mut image) = image_create() else {
            continue;
        };
        for (scale, factor, mask, glyph_size) in [(1.0f32, 1usize, one, 24usize), (2.0, 2, two, 48)]
        {
            let w = geom.width * factor;
            let h = geom.height * factor;
            let pill_border = if bg.is_some() && geom.radius > 0.0 {
                Some((pal.bevel_highlight, factor as f32))
            } else {
                None
            };
            let bitmap = theme::compose_button_bitmap(
                w,
                h,
                geom.inset * factor as f32,
                geom.radius * factor as f32,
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
        IMAGES.with_borrow_mut(|cache| {
            if cache.len() >= 160 {
                cache.clear();
            }
            cache.push((key, image.clone()));
        });
        button.set_image(state, Some(&mut image));
    }
}

#[cfg(test)]
mod tests {
    use super::{Icon, base_background};
    use crate::theme::palette;

    #[test]
    fn base_background_matches_surrounding_surface() {
        for base in [0xff27_2725, 0xfff6_f5f1] {
            let pal = palette(base);
            for icon in [
                Icon::Back,
                Icon::Forward,
                Icon::Reload,
                Icon::Stop,
                Icon::Download,
                Icon::DownloadHidden,
                Icon::Menu,
            ] {
                assert_eq!(base_background(icon, &pal), Some(pal.bg_toolbar));
            }
            assert_eq!(base_background(Icon::Muted, &pal), Some(pal.bg_field));
            for icon in [
                Icon::Minimize,
                Icon::Maximize,
                Icon::Restore,
                Icon::CloseWindow,
                Icon::NewTab,
                Icon::ScrollLeft,
                Icon::ScrollRight,
            ] {
                assert_eq!(base_background(icon, &pal), Some(pal.bg_strip));
            }
            assert_eq!(base_background(Icon::CloseTab, &pal), None);
        }
    }
}

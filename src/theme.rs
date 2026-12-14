//! Single source of truth for ChroMinimum UI tokens, compact geometry, and
//! anti-aliased button surface composition.
use cef::*;

/// Compact ~77 px top chrome on a strict 4 px grid.
pub const STRIP_DRAG_GAP: i32 = 4;
pub const TAB_HEIGHT: i32 = 32;
pub const INACTIVE_TAB_HEIGHT: i32 = 28;
pub const STRIP_HEIGHT: i32 = STRIP_DRAG_GAP + TAB_HEIGHT;
pub const TOOLBAR_HEIGHT: i32 = 40;
pub const FIELD_HEIGHT: i32 = 29;
pub const TOOLBAR_BUTTON: i32 = 32;
pub const CAPTION_WIDTH: i32 = 46;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Palette {
    pub is_dark: bool,
    pub bg_strip: u32,
    pub bg_tab_inactive: u32,
    pub bg_toolbar: u32,
    pub bg_field: u32,
    pub bg_hover: u32,
    pub bg_pressed: u32,
    pub border_subtle: u32,
    pub bevel_highlight: u32,
    pub bevel_inset: u32,
    pub fg_primary: u32,
    pub fg_secondary: u32,
    pub fg_disabled: u32,
    pub accent: u32,
    pub danger_hover: u32,
    pub danger_pressed: u32,
    pub danger_fg: u32,
}

pub fn luma(argb: u32) -> u32 {
    let [_, r, g, b] = argb.to_be_bytes();
    (u32::from(r) * 299 + u32::from(g) * 587 + u32::from(b) * 114) / 1000
}

pub fn is_dark_color(argb: u32) -> bool {
    luma(argb) < 128
}

fn mix_argb(base: u32, target: u32, weight_255: u32) -> u32 {
    let [_, br, bg, bb] = base.to_be_bytes();
    let [_, tr, tg, tb] = target.to_be_bytes();
    let mix = |b: u8, t: u8| {
        ((u32::from(b) * (255 - weight_255) + u32::from(t) * weight_255) / 255) as u8
    };
    u32::from_be_bytes([0xff, mix(br, tr), mix(bg, tg), mix(bb, tb)])
}

/// Reads Windows' current personalization accent colour (HKCU\...\DWM\AccentColor).
pub fn windows_accent_color() -> Option<u32> {
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::Foundation::ERROR_SUCCESS;
        use windows_sys::Win32::System::Registry::{
            HKEY_CURRENT_USER, RRF_RT_REG_DWORD, RegGetValueW,
        };
        let subkey: Vec<u16> = "Software\\Microsoft\\Windows\\DWM\0"
            .encode_utf16()
            .collect();
        let value: Vec<u16> = "AccentColor\0".encode_utf16().collect();
        let mut raw = 0u32;
        let mut size = std::mem::size_of::<u32>() as u32;
        let status = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                subkey.as_ptr(),
                value.as_ptr(),
                RRF_RT_REG_DWORD,
                std::ptr::null_mut(),
                (&mut raw as *mut u32).cast(),
                &mut size,
            )
        };
        if status == ERROR_SUCCESS && size == 4 {
            // DWM stores 0xAABBGGRR; convert to opaque 0xAARRGGBB.
            let r = raw & 0xff;
            let g = (raw >> 8) & 0xff;
            let b = (raw >> 16) & 0xff;
            return Some(0xff00_0000 | (r << 16) | (g << 8) | b);
        }
        None
    }
    #[cfg(not(target_os = "windows"))]
    {
        None
    }
}

pub fn system_prefers_dark() -> bool {
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::Foundation::ERROR_SUCCESS;
        use windows_sys::Win32::System::Registry::{
            HKEY_CURRENT_USER, RRF_RT_REG_DWORD, RegGetValueW,
        };
        let subkey: Vec<u16> =
            "Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize\0"
                .encode_utf16()
                .collect();
        let value: Vec<u16> = "AppsUseLightTheme\0".encode_utf16().collect();
        let mut raw = 1u32;
        let mut size = std::mem::size_of::<u32>() as u32;
        let status = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                subkey.as_ptr(),
                value.as_ptr(),
                RRF_RT_REG_DWORD,
                std::ptr::null_mut(),
                (&mut raw as *mut u32).cast(),
                &mut size,
            )
        };
        status == ERROR_SUCCESS && size == 4 && raw == 0
    }
    #[cfg(not(target_os = "windows"))]
    {
        false
    }
}

pub fn preferred_dark() -> bool {
    if let Some(ctx) = request_context_get_global_context() {
        let mode = ctx.chrome_color_scheme_mode();
        if mode == ColorVariant::DARK {
            return true;
        }
        if mode == ColorVariant::LIGHT {
            return false;
        }
    }
    system_prefers_dark()
}

pub fn blank_canvas_color(is_dark: bool) -> u32 {
    if is_dark { 0xff27_2725 } else { 0xffff_ffff }
}

/// Keeps the user's system accent legible on dark toolbars and light fields.
pub fn tune_accent(raw_argb: u32, is_dark: bool) -> u32 {
    if is_dark && luma(raw_argb) < 145 {
        mix_argb(raw_argb, 0xffff_ffff, 96)
    } else if !is_dark && luma(raw_argb) > 165 {
        mix_argb(raw_argb, 0xff00_0000, 64)
    } else {
        0xff00_0000 | (raw_argb & 0x00ff_ffff)
    }
}

pub fn palette(base_argb: u32) -> Palette {
    let dark = is_dark_color(base_argb);
    let raw_accent = windows_accent_color().unwrap_or(if dark { 0xff3b_82f6 } else { 0xff00_63b1 });
    let accent = tune_accent(raw_accent, dark);
    if dark {
        Palette {
            is_dark: true,
            bg_strip: 0xff16_1514,
            bg_tab_inactive: 0xff20_1f1d,
            bg_toolbar: 0xff27_2725,
            bg_field: 0xff1a_1917,
            bg_hover: 0xff32_302d,
            bg_pressed: 0xff3d_3a36,
            border_subtle: 0xff36_3330,
            bevel_highlight: 0xff44_403b,
            bevel_inset: 0xff11_100f,
            fg_primary: 0xfff2_efe9,
            fg_secondary: 0xffa3_9d94,
            fg_disabled: 0xff60_5c56,
            accent,
            danger_hover: 0xffc4_2b1c,
            danger_pressed: 0xffa8_2417,
            danger_fg: 0xffff_ffff,
        }
    } else {
        Palette {
            is_dark: false,
            bg_strip: 0xffe3_e0d8,
            bg_tab_inactive: 0xffec_eae3,
            bg_toolbar: 0xfff6_f5f1,
            bg_field: 0xffff_fffd,
            bg_hover: 0xffe2_dfd7,
            bg_pressed: 0xffd4_d0c7,
            border_subtle: 0xffcc_c7bd,
            bevel_highlight: 0xffff_fffa,
            bevel_inset: 0xffd5_d0c6,
            fg_primary: 0xff1c_1a17,
            fg_secondary: 0xff5f_5b53,
            fg_disabled: 0xff9f_9a90,
            accent,
            danger_hover: 0xffc4_2b1c,
            danger_pressed: 0xffa8_2417,
            danger_fg: 0xffff_ffff,
        }
    }
}

pub fn palette_for_view(view: &View) -> Palette {
    let mut current = view.parent_view();
    let mut base = (view.background_color() >> 24 == 0xff).then_some(view.background_color());
    if base.is_none() {
        for _ in 0..5 {
            let Some(anc) = current else { break };
            let c = anc.background_color();
            if c >> 24 == 0xff {
                base = Some(c);
                break;
            }
            current = anc.parent_view();
        }
    }
    let resolved = base
        .or_else(|| {
            view.window()
                .map(|w| View::from(&w).background_color())
                .filter(|c| c >> 24 == 0xff)
        })
        .unwrap_or(0xff27_2725);
    palette(resolved)
}

fn rounded_box_sdf(
    px: f32,
    py: f32,
    width: f32,
    height: f32,
    inset: f32,
    radius: f32,
) -> Option<f32> {
    if width <= 2.0 * inset || height <= 2.0 * inset {
        return None;
    }
    let cx = width * 0.5;
    let cy = height * 0.5;
    let hx = (width * 0.5 - inset - radius).max(0.0);
    let hy = (height * 0.5 - inset - radius).max(0.0);
    let dx = (px - cx).abs() - hx;
    let dy = (py - cy).abs() - hy;
    let out = (dx.max(0.0).powi(2) + dy.max(0.0).powi(2)).sqrt();
    let inside = dx.max(dy).min(0.0);
    Some(out + inside - radius)
}

/// Composites an anti-aliased rounded hover/press pill (with optional 1 px
/// inner chamfer border) and a centered glyph mask into an `RGBA_8888`
/// `POSTMULTIPLIED` pixel buffer for `cef::Image::add_bitmap`.
#[allow(clippy::too_many_arguments)]
pub fn compose_button_bitmap(
    width: usize,
    height: usize,
    pill_inset: f32,
    pill_radius: f32,
    bg_argb: Option<u32>,
    pill_border: Option<(u32, f32)>,
    glyph_mask: &[u8],
    glyph_size: usize,
    glyph_argb: u32,
) -> Vec<u8> {
    let mut pixels = vec![0u8; width * height * 4];
    let ox = width.saturating_sub(glyph_size) / 2;
    let oy = height.saturating_sub(glyph_size) / 2;

    let (bg_r, bg_g, bg_b, bg_a) = match bg_argb {
        Some(c) => (
            ((c >> 16) & 0xff) as f32,
            ((c >> 8) & 0xff) as f32,
            (c & 0xff) as f32,
            ((c >> 24) & 0xff) as f32 / 255.0,
        ),
        None => (0.0, 0.0, 0.0, 0.0),
    };
    let (br_r, br_g, br_b, br_a, stroke_px) = match pill_border.filter(|_| pill_radius > 0.0) {
        Some((c, stroke)) if stroke > 0.0 => (
            ((c >> 16) & 0xff) as f32,
            ((c >> 8) & 0xff) as f32,
            (c & 0xff) as f32,
            ((c >> 24) & 0xff) as f32 / 255.0,
            stroke,
        ),
        _ => (0.0, 0.0, 0.0, 0.0, 0.0),
    };
    let fg_r = ((glyph_argb >> 16) & 0xff) as f32;
    let fg_g = ((glyph_argb >> 8) & 0xff) as f32;
    let fg_b = (glyph_argb & 0xff) as f32;
    let fg_base_a = ((glyph_argb >> 24) & 0xff) as f32 / 255.0;

    for y in 0..height {
        for x in 0..width {
            let (mut dst_pr, mut dst_pg, mut dst_pb, mut dst_a) = if bg_argb.is_some() {
                if pill_inset <= 0.0 && pill_radius <= 0.0 {
                    (bg_r * bg_a, bg_g * bg_a, bg_b * bg_a, bg_a)
                } else if let Some(dist) = rounded_box_sdf(
                    x as f32 + 0.5,
                    y as f32 + 0.5,
                    width as f32,
                    height as f32,
                    pill_inset,
                    pill_radius,
                ) {
                    let pill_cov = (0.5 - dist).clamp(0.0, 1.0);
                    let border_t = if stroke_px > 0.0 {
                        (dist + stroke_px + 0.5).clamp(0.0, 1.0)
                    } else {
                        0.0
                    };
                    let fill_a = bg_a * pill_cov * (1.0 - border_t);
                    let border_a = br_a * pill_cov * border_t;
                    (
                        bg_r * fill_a + br_r * border_a,
                        bg_g * fill_a + br_g * border_a,
                        bg_b * fill_a + br_b * border_a,
                        fill_a + border_a,
                    )
                } else {
                    (0.0, 0.0, 0.0, 0.0)
                }
            } else {
                (0.0, 0.0, 0.0, 0.0)
            };

            if x >= ox && x < ox + glyph_size && y >= oy && y < oy + glyph_size {
                let mask_idx = (y - oy) * glyph_size + (x - ox);
                if let Some(&alpha) = glyph_mask.get(mask_idx) {
                    let src_a = fg_base_a * (f32::from(alpha) / 255.0);
                    if src_a > 0.0 {
                        let inv = 1.0 - src_a;
                        dst_pr = fg_r * src_a + dst_pr * inv;
                        dst_pg = fg_g * src_a + dst_pg * inv;
                        dst_pb = fg_b * src_a + dst_pb * inv;
                        dst_a = src_a + dst_a * inv;
                    }
                }
            }

            let idx = (y * width + x) * 4;
            pixels[idx] = dst_pr.round().clamp(0.0, 255.0) as u8;
            pixels[idx + 1] = dst_pg.round().clamp(0.0, 255.0) as u8;
            pixels[idx + 2] = dst_pb.round().clamp(0.0, 255.0) as u8;
            pixels[idx + 3] = (dst_a * 255.0).round().clamp(0.0, 255.0) as u8;
        }
    }
    pixels
}

#[cfg(test)]
mod tests {
    use super::{compose_button_bitmap, is_dark_color, luma, palette, tune_accent};

    #[test]
    fn dark_and_light_palettes_have_distinct_surfaces_and_contrast() {
        let dark = palette(0xff27_2725);
        let light = palette(0xfff6_f5f1);
        assert!(dark.is_dark);
        assert!(!light.is_dark);
        assert!(luma(dark.bg_strip) < luma(dark.bg_tab_inactive));
        assert!(luma(dark.bg_tab_inactive) < luma(dark.bg_toolbar));
        assert!(luma(dark.bg_field) < luma(dark.bg_toolbar));
        assert!(luma(dark.bevel_highlight) > luma(dark.bg_tab_inactive));
        assert!(luma(dark.bevel_inset) < luma(dark.bg_field));
        assert!(luma(dark.fg_primary) > 200);
        assert!(luma(light.bg_strip) < luma(light.bg_tab_inactive));
        assert!(luma(light.bg_tab_inactive) < luma(light.bg_toolbar));
        assert!(luma(light.bg_field) > luma(light.bg_toolbar));
        assert!(luma(light.bevel_highlight) >= luma(light.bg_toolbar));
        assert!(luma(light.bevel_inset) < luma(light.bg_tab_inactive));
        assert!(luma(light.fg_primary) < 40);
    }

    #[test]
    fn tune_accent_lifts_dark_blue_for_dark_mode() {
        let dark_blue = 0xff00_63b1;
        let lifted = tune_accent(dark_blue, true);
        assert!(!is_dark_color(lifted) || luma(lifted) > luma(dark_blue) + 40);
        assert_eq!(tune_accent(0xff00_63b1, false), 0xff00_63b1);
    }

    #[test]
    fn compose_button_bitmap_draws_rounded_pill_bevel_and_glyph() {
        let mask = [255u8; 4];
        let pill = compose_button_bitmap(
            16,
            16,
            2.0,
            4.0,
            Some(0xff30_3030),
            Some((0xffff_8040, 1.0)),
            &mask,
            2,
            0xffff_ffff,
        );
        assert_eq!(pill[3], 0, "outer corner must stay transparent");
        let top_edge = (2 * 16 + 8) * 4;
        assert!(
            pill[top_edge] > 200 && pill[top_edge + 2] < 100,
            "top perimeter pixel should render bevel highlight: {:?}",
            &pill[top_edge..top_edge + 4]
        );
        let center = (8 * 16 + 8) * 4;
        assert_eq!(&pill[center..center + 4], &[255, 255, 255, 255]);

        let full = compose_button_bitmap(
            16,
            16,
            0.0,
            0.0,
            Some(0xffc4_2b1c),
            Some((0xffff_ffff, 1.0)),
            &mask,
            2,
            0xffff_ffff,
        );
        assert_eq!(full[3], 255, "caption button hover must be full-bleed");
    }

    #[test]
    fn blank_canvas_follows_theme_polarity() {
        assert_eq!(super::blank_canvas_color(true), 0xff27_2725);
        assert_eq!(super::blank_canvas_color(false), 0xffff_ffff);
    }
}

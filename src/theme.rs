//! Single source of truth for ChroMinimum UI tokens, compact geometry, and
//! anti-aliased button surface composition.
use cef::*;

/// Compact 77 px top chrome on the unified 4 px / 8 px spacing scale
/// (see DESIGN.md: Apple HIG primary + Fluent 2 / Carbon / Atlassian tokens).
pub const SPACE_01: i32 = 2; // Micro inset & active tab accent bar only.
pub const SPACE_02: i32 = 4; // Tight intra-component gap, toolbar vertical padding, tab gap.
pub const SPACE_03: i32 = 8; // Related control gap, toolbar horizontal padding, grid gutter.
#[cfg_attr(not(test), allow(dead_code))]
pub const SPACE_04: i32 = 12; // Compact vertical rhythm.
pub const SPACE_05: i32 = 16; // Section/card padding, divider height.
pub const SPACE_06: i32 = 24; // Dialog padding, Medium+ page margin.
pub const SPACE_07: i32 = 32; // Primary control height.
pub const SPACE_08: i32 = 40; // Toolbar height, address slot width, zoom min width.

/// Concentric radii (Apple HIG: inner = outer - SPACE_01 inset).
pub const RADIUS_CONTROL: f32 = 6.0;
pub const RADIUS_SURFACE: f32 = 8.0;

/// Native typography scale (Fluent 2 Segoe UI + Apple HIG Semibold titles).
pub const FONT_TITLE: &str = "Segoe UI, Semi-Bold 16px";
pub const FONT_BODY: &str = "Segoe UI, 14px";
pub const FONT_SUBBODY: &str = "Segoe UI, 13px";
pub const FONT_CAPTION: &str = "Segoe UI, 12px";
pub const FONT_CAPTION_STRONG: &str = "Segoe UI, Semi-Bold 12px";
pub const FONT_MICRO: &str = "Segoe UI, Bold 9px";

pub const STRIP_DRAG_GAP: i32 = SPACE_02;
pub const TAB_HEIGHT: i32 = SPACE_07;
pub const INACTIVE_TAB_HEIGHT: i32 = 28;
pub const STRIP_HEIGHT: i32 = STRIP_DRAG_GAP + TAB_HEIGHT;
pub const TOOLBAR_HEIGHT: i32 = SPACE_08;
/// Exact derivation: ADDRESS_HEIGHT (32) - 1 (top border) - 1 (bevel) - 1 (bottom border).
pub const FIELD_HEIGHT: i32 = 29;
pub const ADDRESS_HEIGHT: i32 = SPACE_07;
pub const ADDRESS_CAP_WIDTH: usize = SPACE_03 as usize;
pub const ADDRESS_SLOT_WIDTH: i32 = SPACE_08;
pub const TAB_CAP_WIDTH: usize = 6;
pub const TOOLBAR_BUTTON: i32 = SPACE_07;
/// Windows DWM standard titlebar caption button width.
pub const CAPTION_WIDTH: i32 = 46;
pub const ABOUT_WINDOW_WIDTH: i32 = 448;
pub const ABOUT_WINDOW_HEIGHT: i32 = 304;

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
    pub border_field: u32,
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

/// WCAG 2.1 relative luminance (0.0..=1.0) for an opaque sRGB ARGB colour.
pub fn relative_luminance(argb: u32) -> f64 {
    let [_, r, g, b] = argb.to_be_bytes();
    let linear = |v: u8| {
        let s = f64::from(v) / 255.0;
        if s <= 0.03928 {
            s / 12.92
        } else {
            ((s + 0.055) / 1.055).powf(2.4)
        }
    };
    0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
}

/// WCAG 2.1 contrast ratio (1.0..=21.0) between two opaque ARGB colours.
pub fn contrast_ratio(a: u32, b: u32) -> f64 {
    let la = relative_luminance(a);
    let lb = relative_luminance(b);
    (la.max(lb) + 0.05) / (la.min(lb) + 0.05)
}

fn chroma(argb: u32) -> u8 {
    let [_, r, g, b] = argb.to_be_bytes();
    r.max(g).max(b) - r.min(g).min(b)
}

/// Keeps the user's system accent legible on dark toolbars and light fields.
/// Falls back to a saturated default when the system accent is near-neutral
/// (e.g. Windows Graphite `#3A3A3A`) and enforces WCAG AA >= 4.5:1 against the
/// tightest button hover surface in each theme.
pub fn tune_accent(raw_argb: u32, is_dark: bool) -> u32 {
    let base = if chroma(raw_argb) < 28 {
        if is_dark { 0xff3b_82f6 } else { 0xff00_63b1 }
    } else {
        0xff00_0000 | (raw_argb & 0x00ff_ffff)
    };
    let ref_bg = if is_dark { 0xff32_302d } else { 0xffe2_dfd7 };
    if contrast_ratio(base, ref_bg) >= 4.5 {
        return base;
    }
    let target = if is_dark { 0xffff_ffff } else { 0xff00_0000 };
    for weight in 1..=255 {
        let candidate = mix_argb(base, target, weight);
        if contrast_ratio(candidate, ref_bg) >= 4.5 {
            return candidate;
        }
    }
    target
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
            border_field: 0xff57_524c,
            bevel_highlight: 0xff44_403b,
            bevel_inset: 0xff11_100f,
            fg_primary: 0xfff2_efe9,
            fg_secondary: 0xffa3_9d94,
            fg_disabled: 0xff73_6e67,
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
            border_field: 0xff8c_867c,
            bevel_highlight: 0xffff_fffa,
            bevel_inset: 0xffd5_d0c6,
            fg_primary: 0xff1c_1a17,
            fg_secondary: 0xff5f_5b53,
            fg_disabled: 0xff87_8177,
            accent,
            danger_hover: 0xffc4_2b1c,
            danger_pressed: 0xffa8_2417,
            danger_fg: 0xffff_ffff,
        }
    }
}

// CEF can notify children before their parent has repainted. The window
// already has the new theme, while a view can still have its previous fill.
pub fn palette_for_window(window: Option<&Window>) -> Palette {
    let base = window
        .map(|w| View::from(w).background_color())
        .filter(|c| c >> 24 == 0xff)
        .unwrap_or_else(|| blank_canvas_color(preferred_dark()));
    palette(base)
}

pub fn palette_for_view(view: &View) -> Palette {
    palette_for_window(view.window().as_ref())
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

fn blend_opaque(dst: u32, src: u32, src_cov: f32) -> (u8, u8, u8, u8) {
    let t = src_cov.clamp(0.0, 1.0);
    let inv = 1.0 - t;
    let [_, dr, dg, db] = dst.to_be_bytes();
    let [_, sr, sg, sb] = src.to_be_bytes();
    (
        (f32::from(dr) * inv + f32::from(sr) * t)
            .round()
            .clamp(0.0, 255.0) as u8,
        (f32::from(dg) * inv + f32::from(sg) * t)
            .round()
            .clamp(0.0, 255.0) as u8,
        (f32::from(db) * inv + f32::from(sb) * t)
            .round()
            .clamp(0.0, 255.0) as u8,
        255,
    )
}

/// Renders an anti-aliased rounded left or right end-cap for the address bar
/// (`RGBA_8888`, opaque over `outer_bg`) that meets the central 1 DIP border,
/// 1 DIP recessed top bevel, and `fill_color` row seamlessly at the inner edge.
#[allow(clippy::too_many_arguments)]
pub fn compose_address_cap_bitmap(
    width: usize,
    height: usize,
    radius: f32,
    right_side: bool,
    outer_bg: u32,
    border_color: u32,
    bevel_color: u32,
    fill_color: u32,
    scale: usize,
) -> Vec<u8> {
    let mut pixels = vec![0u8; width * height * 4];
    let s = scale.max(1) as f32;
    let r = radius.min(width as f32 - s).min(height as f32 * 0.5);
    let cy = height as f32 * 0.5;
    let hy = (cy - r).max(0.0);
    for y in 0..height {
        let py = y as f32 + 0.5;
        let dy = (py - cy).abs() - hy;
        for x in 0..width {
            let lx = if right_side {
                width as f32 - (x as f32 + 0.5)
            } else {
                x as f32 + 0.5
            };
            let dx = r - lx;
            let outside = (dx.max(0.0).powi(2) + dy.max(0.0).powi(2)).sqrt();
            let inside = dx.max(dy).min(0.0);
            let dist = outside + inside - r;
            let cov = (0.5 - dist).clamp(0.0, 1.0);
            let border_t = (dist + s + 0.5).clamp(0.0, 1.0);
            let interior = if py < 2.0 * s {
                bevel_color
            } else {
                fill_color
            };
            let (ir, ig, ib, _) = blend_opaque(interior, border_color, border_t);
            let inside_argb = u32::from_be_bytes([0xff, ir, ig, ib]);
            let (pr, pg, pb, pa) = blend_opaque(outer_bg, inside_argb, cov);
            let idx = (y * width + x) * 4;
            pixels[idx] = pr;
            pixels[idx + 1] = pg;
            pixels[idx + 2] = pb;
            pixels[idx + 3] = pa;
        }
    }
    pixels
}

/// Renders an anti-aliased top-rounded left or right cap for a tab
/// (`RGBA_8888`, opaque over `outer_bg`) with flat bottom edge, curved top
/// accent/bevel stroke, and optional 1 DIP bottom border matching the tab center.
#[allow(clippy::too_many_arguments)]
pub fn compose_tab_cap_bitmap(
    width: usize,
    height: usize,
    radius: f32,
    right_side: bool,
    outer_bg: u32,
    fill_color: u32,
    top_color: u32,
    top_height: usize,
    bottom_color: Option<u32>,
    scale: usize,
) -> Vec<u8> {
    let mut pixels = vec![0u8; width * height * 4];
    let r = radius
        .min(width as f32 - scale.max(1) as f32)
        .min(height as f32);
    let top_px = (top_height * scale.max(1)) as f32;
    let bottom_start = height.saturating_sub(scale.max(1));
    for y in 0..height {
        let py = y as f32 + 0.5;
        let dy = r - py;
        for x in 0..width {
            let lx = if right_side {
                width as f32 - (x as f32 + 0.5)
            } else {
                x as f32 + 0.5
            };
            let dx = r - lx;
            let outside = (dx.max(0.0).powi(2) + dy.max(0.0).powi(2)).sqrt();
            let inside = dx.max(dy).min(0.0);
            let dist = outside + inside - r;
            let cov = (0.5 - dist).clamp(0.0, 1.0);
            let inside_argb = if py < top_px || (py < r && dist >= -top_px) {
                top_color
            } else if y >= bottom_start
                && let Some(bc) = bottom_color
            {
                bc
            } else {
                fill_color
            };
            let (pr, pg, pb, pa) = blend_opaque(outer_bg, inside_argb, cov);
            let idx = (y * width + x) * 4;
            pixels[idx] = pr;
            pixels[idx + 1] = pg;
            pixels[idx + 2] = pb;
            pixels[idx + 3] = pa;
        }
    }
    pixels
}

#[cfg(test)]
mod tests {
    use super::{
        chroma, compose_address_cap_bitmap, compose_button_bitmap, compose_tab_cap_bitmap,
        contrast_ratio, luma, palette, tune_accent,
    };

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
    fn tune_accent_enforces_wcag_contrast_and_chroma() {
        let dark = palette(0xff27_2725);
        let light = palette(0xfff6_f5f1);
        for raw in [
            0xff3a_3a3a,
            0xff00_0000,
            0xffff_ffff,
            0xffff_b900,
            0xff00_cc6a,
            0xff00_63b1,
            0xffe8_1123,
            0xff88_1798,
        ] {
            let d = tune_accent(raw, true);
            assert!(
                contrast_ratio(d, dark.bg_hover) >= 4.5,
                "dark {raw:#x} -> {d:#x} hover contrast {}",
                contrast_ratio(d, dark.bg_hover)
            );
            assert!(contrast_ratio(d, dark.bg_toolbar) >= 4.5);
            let l = tune_accent(raw, false);
            assert!(
                contrast_ratio(l, light.bg_hover) >= 4.5,
                "light {raw:#x} -> {l:#x} hover contrast {}",
                contrast_ratio(l, light.bg_hover)
            );
            assert!(contrast_ratio(l, light.bg_toolbar) >= 4.5);
        }
        assert!(contrast_ratio(dark.border_field, dark.bg_toolbar) >= 1.9);
        assert!(contrast_ratio(light.border_field, light.bg_toolbar) >= 3.0);
        assert!(contrast_ratio(dark.fg_disabled, dark.bg_toolbar) >= 2.9);
        assert!(contrast_ratio(light.fg_disabled, light.bg_toolbar) >= 3.5);
        assert!(chroma(tune_accent(0xff3a_3a3a, true)) >= 28);
        assert!(chroma(tune_accent(0xff3a_3a3a, false)) >= 28);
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

    #[test]
    fn compose_cap_bitmaps_match_seam_and_outer_background() {
        let rgb = |buf: &[u8], w: usize, x: usize, y: usize| -> u32 {
            let i = (y * w + x) * 4;
            u32::from_be_bytes([0xff, buf[i], buf[i + 1], buf[i + 2]])
        };
        for scale in [1usize, 2] {
            let w = super::ADDRESS_CAP_WIDTH * scale;
            let h = super::ADDRESS_HEIGHT as usize * scale;
            let cap = compose_address_cap_bitmap(
                w,
                h,
                8.0 * scale as f32,
                false,
                0xff27_2725,
                0xff57_524c,
                0xff11_100f,
                0xff1a_1917,
                scale,
            );
            assert_eq!(rgb(&cap, w, 0, 0), 0xff27_2725);
            assert_eq!(rgb(&cap, w, w - 1, 0), 0xff57_524c);
            assert_eq!(rgb(&cap, w, w - 1, scale), 0xff11_100f);
            assert_eq!(rgb(&cap, w, w - 1, h / 2), 0xff1a_1917);
            assert_eq!(rgb(&cap, w, w - 1, h - 1), 0xff57_524c);

            let tw = super::TAB_CAP_WIDTH * scale;
            let th = super::INACTIVE_TAB_HEIGHT as usize * scale;
            let tab = compose_tab_cap_bitmap(
                tw,
                th,
                6.0 * scale as f32,
                true,
                0xff16_1514,
                0xff20_1f1d,
                0xff44_403b,
                1,
                Some(0xff36_3330),
                scale,
            );
            assert_eq!(rgb(&tab, tw, tw - 1, 0), 0xff16_1514);
            assert_eq!(rgb(&tab, tw, 0, 0), 0xff44_403b);
            assert_eq!(rgb(&tab, tw, 0, th / 2), 0xff20_1f1d);
            assert_eq!(rgb(&tab, tw, 0, th - 1), 0xff36_3330);
        }
    }

    #[test]
    fn spacing_and_radius_tokens_follow_unified_4px_scale() {
        assert_eq!(super::SPACE_01, 2);
        for token in [
            super::SPACE_02,
            super::SPACE_03,
            super::SPACE_04,
            super::SPACE_05,
            super::SPACE_06,
            super::SPACE_07,
            super::SPACE_08,
            super::STRIP_DRAG_GAP,
            super::TAB_HEIGHT,
            super::INACTIVE_TAB_HEIGHT,
            super::STRIP_HEIGHT,
            super::TOOLBAR_HEIGHT,
            super::ADDRESS_HEIGHT,
            super::ADDRESS_SLOT_WIDTH,
            super::TOOLBAR_BUTTON,
            super::ABOUT_WINDOW_WIDTH,
            super::ABOUT_WINDOW_HEIGHT,
        ] {
            assert_eq!(token % 4, 0, "token {token} must sit on the 4 px grid");
        }
        assert_eq!(super::FIELD_HEIGHT, super::ADDRESS_HEIGHT - 3);
        assert_eq!(
            super::RADIUS_SURFACE - super::SPACE_01 as f32,
            super::RADIUS_CONTROL,
            "control radius must stay concentric with surface radius inside SPACE_01 inset"
        );
    }
}

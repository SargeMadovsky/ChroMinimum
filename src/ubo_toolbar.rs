//! Empty Views anchors for the native CEF 160 extensions menu (0039).
//! The CEF host checks the actual profile before binding any controls.
use crate::{Nav, SMOKE_LOG, theme};
use cef::*;

const ANCHOR: i32 = 0x434d5501;
// Keep this range in sync with kCmFirstPin and kCmPinCount.
const PINS: std::ops::Range<i32> = 0x434d5510..0x434d5516;
const ATTACH: i32 = 0x434d5502;
pub const NEW_EXTENSION_WINDOW: i32 = 0x434d5504;
pub const SHOW_EXTENSIONS: i32 = 0x434d5505; // kCmShowExtensions in patch 0049.

pub fn create_window(browser: Option<&mut Browser>, disposition: WindowOpenDisposition) -> i32 {
    // The host enables this command only during a validated windows.create
    // in the same regular profile. No URL comes from the command.
    if disposition != WindowOpenDisposition::NEW_WINDOW
        || !browser
            .and_then(|b| b.host())
            .is_some_and(|host| host.can_execute_chrome_command(NEW_EXTENSION_WINDOW) != 0)
    {
        return 0;
    }
    let nav = crate::UiRef::new(std::cell::RefCell::new(crate::Navigation {
        extension_window: true,
        ..Default::default()
    }));
    crate::open_window_with_nav("about:blank", SMOKE_LOG.get().is_some(), None, false, nav);
    1
}

wrap_menu_button_delegate! {
    struct ExtensionAnchor {}
    impl ViewDelegate {
        fn on_theme_changed(&self, view: Option<&mut View>) {
            if let Some(view) = view {
                view.set_background_color(theme::palette_for_view(view).bg_toolbar);
            }
        }
    }
    impl ButtonDelegate {}
    impl MenuButtonDelegate {}
}

pub fn add_if_available(nav: &Nav, panel: &Panel) {
    if nav.borrow().settings
        || (SMOKE_LOG.get().is_some()
            && (std::env::var_os("CHROMINIMUM_MV2_LAB_ROOT").is_none()
                || std::env::args().any(|arg| arg == "--test-disable-extensions")))
    {
        return;
    }
    // Stock CEF and unrelated profiles have no native menu. Avoid creating
    // invisible buttons (including the pin slots) in those windows.
    let browser = nav.borrow().browser.clone();
    if !browser
        .and_then(|b| b.host())
        .is_some_and(|host| host.can_execute_chrome_command(ATTACH) != 0)
    {
        return;
    }
    for id in PINS.chain(std::iter::once(ANCHOR)) {
        add_anchor(panel, id);
    }
}

fn add_anchor(panel: &Panel, id: i32) {
    let mut delegate = ExtensionAnchor::new();
    let Some(button) = menu_button_create(Some(&mut delegate), Some(&CefString::from(""))) else {
        return;
    };
    button.set_id(id);
    button.set_visible(0);
    button.set_focusable(1);
    let label = LabelButton::from(&button);
    label.set_horizontal_alignment(HorizontalAlignment::CENTER);
    label.set_minimum_size(Some(&Size {
        width: theme::TOOLBAR_BUTTON,
        height: theme::TOOLBAR_BUTTON,
    }));
    let mut view = View::from(&button);
    view.set_background_color(theme::palette_for_view(&view).bg_toolbar);
    panel.add_child_view(Some(&mut view));
}

pub fn attach(nav: &Nav, window: &Window) {
    if window.view_for_id(ANCHOR).is_none() {
        return;
    }
    let browser = nav.borrow().browser.clone();
    if let Some(host) = browser.and_then(|b| b.host())
        && host.can_execute_chrome_command(ATTACH) != 0
    {
        host.execute_chrome_command(ATTACH, WindowOpenDisposition::CURRENT_TAB);
    }
}

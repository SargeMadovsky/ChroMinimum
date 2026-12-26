//! Experimental CEF 160 patch 0037 owns the action, image and popup.
//! The shell provides a hidden anchor only in the isolated MV2 lab.
use crate::{Nav, SMOKE_LOG, theme};
use cef::*;

const ANCHOR: i32 = 0x434d5501;
const ATTACH: i32 = 0x434d5502;

wrap_menu_button_delegate! {
    struct UboAnchor {}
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
    if SMOKE_LOG.get().is_none()
        || std::env::var_os("CHROMINIMUM_MV2_LAB_ROOT").is_none()
        || nav.borrow().settings
    {
        return;
    }
    let mut delegate = UboAnchor::new();
    let Some(button) = menu_button_create(Some(&mut delegate), Some(&CefString::from(""))) else {
        return;
    };
    button.set_id(ANCHOR);
    button.set_visible(0);
    button.set_focusable(1);
    button.set_accessible_name(Some(&CefString::from("uBlock Origin")));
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
    if SMOKE_LOG.get().is_none() || window.view_for_id(ANCHOR).is_none() {
        return;
    }
    let browser = nav.borrow().browser.clone();
    if let Some(host) = browser.and_then(|b| b.host())
        && host.can_execute_chrome_command(ATTACH) != 0
    {
        host.execute_chrome_command(ATTACH, WindowOpenDisposition::CURRENT_TAB);
    }
}

//! Windows lab only. Exercise Chromium's constrained modal layout on virtual
//! displays. No CRX, OS display changes or remote debugging in this probe.
use super::*;

pub(super) fn enabled() -> bool {
    std::env::args().any(|s| s == "--test-displays")
}

pub(super) fn configure(command: &CommandLine) {
    command.append_switch(Some(&CefString::from("headless")));
    command.append_switch_with_value(
        Some(&CefString::from("screen-info")),
        Some(&CefString::from(concat!(
            "{0,0 1920x1080 workAreaBottom=40}",
            "{-1920,0 1920x1200 devicePixelRatio=1.25 workAreaLeft=60}",
            "{1920,0 2560x1440 devicePixelRatio=1.5 workAreaBottom=40}",
            "{0,-2160 3840x2160 devicePixelRatio=2 workAreaTop=80}"
        ))),
    );
}

wrap_window_delegate! {
    struct ProbeDialog { owner: Window }
    impl ViewDelegate {
        fn preferred_size(&self, _view: Option<&mut View>) -> Size {
            Size { width: 462, height: 312 }
        }
    }
    impl PanelDelegate {}
    impl WindowDelegate {
        fn parent_window(&self, _window: Option<&mut Window>, _menu: Option<&mut i32>, _activate: Option<&mut i32>) -> Option<Window> {
            Some(self.owner.clone())
        }
        fn is_frameless(&self, _window: Option<&mut Window>) -> i32 { 1 }
        fn window_runtime_style(&self) -> RuntimeStyle { RuntimeStyle::CHROME }
    }
}

fn coords(r: Rect) -> String {
    format!("{},{},{},{}", r.x, r.y, r.width, r.height)
}

pub(super) fn start(owner: &Window, page: BrowserView) {
    let mut task = DisplayStep::new(owner.clone(), page, None, 0);
    // Let the initial navigation and native visibility notifications finish.
    post_delayed_task(ThreadId::UI, Some(&mut task), 1200);
}

wrap_task! {
    struct DisplayStep { owner: Window, page: BrowserView, dialog: Option<Window>, index: usize }
    impl Task {
        fn execute(&self) {
            if self.owner.is_closed() != 0 { return; }
            let mut displays = vec![None; display_get_count()];
            display_get_alls(Some(&mut displays));
            if displays.len() != 4 || displays.iter().any(Option::is_none) {
                smoke_event(&format!("unexpected_displays {}", displays.len()));
                self.owner.close();
                return;
            }
            let areas: Vec<_> = displays.into_iter().flatten().map(|d| {
                if self.index == 0 {
                    smoke_event(&format!("display {} {} {}", d.device_scale_factor(), coords(d.bounds()), coords(d.work_area())));
                }
                d.work_area()
            }).collect();
            let dialog = match self.dialog.as_ref() {
                None => {
                    smoke_event(&format!("display_owner visible={} active={} page_drawn={}",
                        self.owner.is_visible(), self.owner.is_active(), self.page.is_drawn()));
                    let mut delegate = ProbeDialog::new(self.owner.clone());
                    let Some(dialog) = window_create_top_level(Some(&mut delegate)) else {
                        smoke_event("no_dialog");
                        self.owner.close();
                        return;
                    };
                    let mut page = self.page.clone();
                    dialog.show_as_browser_modal_dialog(Some(&mut page));
                    dialog
                }
                Some(dialog) => {
                    if dialog.is_closed() != 0 { smoke_event("dialog_closed_early"); self.owner.close(); return; }
                    let Some(display) = self.owner.display() else { self.owner.close(); return; };
                    let scale = dialog.display().map(|d| d.device_scale_factor()).unwrap_or_default();
                    smoke_event(&format!("placement {} {} {} {} {} {} {}",
                        self.index-1, display.device_scale_factor(), scale, coords(display.work_area()),
                        coords(self.owner.bounds()), coords(dialog.bounds()), dialog.is_visible()));
                    dialog.clone()
                }
            };
            if self.index > 5*areas.len()+1 {
                dialog.close();
                smoke_event("display_probe_done");
                self.owner.close();
                return;
            }
            let target = self.index / 5 % areas.len();
            let area = &areas[target];
            let (x,y) = match if self.index >= 5*areas.len() { 0 } else { self.index % 5 } {
                0 => (area.x + 100, area.y + 100),
                1 => (area.x - 180, area.y + 40),
                2 => (area.x + area.width - 480, area.y + 40),
                // Keep most of the owner on this display even when it straddles
                // the seam. The modal must still be clamped at either edge.
                3 => (area.x + 200, area.y + area.height - 300),
                _ => (area.x + 100, area.y - 160),
            };
            // Crossing back from 200% to 100% can apply the previous
            // 640x360 minimum in pixels. Move first, then resize once on
            // the destination display. Inspect the open modal at both steps.
            let (width, height) = if self.index == 5*areas.len() { (1280,720) } else { (660,550) };
            self.owner.set_bounds(Some(&Rect { x, y, width, height }));
            let mut next = DisplayStep::new(self.owner.clone(), self.page.clone(), Some(dialog), self.index+1);
            post_delayed_task(ThreadId::UI, Some(&mut next), 350);
        }
    }
}

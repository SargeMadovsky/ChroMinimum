//! Single Windows HWND subclass hook for Back/Forward history menus and
//! tab-strip mouse interactions (drag-to-reorder, right-click menu, middle-click close).
#[cfg(target_os = "windows")]
mod imp {
    use crate::nav_history::{self, Direction};
    use crate::{Nav, tabs};
    use cef::*;
    use std::cell::RefCell;
    use std::collections::HashMap;
    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM};
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{ReleaseCapture, SetCapture, VK_ESCAPE};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CallWindowProcW, GWLP_WNDPROC, GetCursorPos, KillTimer, SetTimer, SetWindowLongPtrW,
        WM_CANCELMODE, WM_CAPTURECHANGED, WM_KEYDOWN, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MBUTTONDOWN,
        WM_MBUTTONUP, WM_MOUSEMOVE, WM_NCDESTROY, WM_RBUTTONDOWN, WM_RBUTTONUP, WM_TIMER, WNDPROC,
    };

    const HOLD_TIMER_ID: usize = 0x434d_4849;
    const HOLD_DELAY_MS: u32 = 400;
    const DRAG_SCROLL_TIMER_ID: usize = 0x434d_5444;
    const DRAG_SCROLL_MS: u32 = 200;
    const DRAG_THRESHOLD_DIP: i32 = 6;
    const MK_LBUTTON: usize = 0x0001;

    #[derive(Clone, Copy)]
    enum DragState {
        None,
        Pending {
            tab_id: i32,
            original_index: usize,
            start_x_dip: i32,
            start_y_dip: i32,
            grab_offset_x: i32,
        },
        Active {
            tab_id: i32,
            original_index: usize,
            grab_offset_x: i32,
            scroll_dir: i32,
        },
    }

    struct WindowHook {
        prev_proc: WNDPROC,
        nav: Nav,
        hold_dir: Option<Direction>,
        middle_tab_id: Option<i32>,
        drag: DragState,
    }

    thread_local! {
        static WINDOWS: RefCell<HashMap<isize, WindowHook>> = RefCell::new(HashMap::new());
    }

    wrap_task! {
        struct ShowHistoryMenu { nav: Nav, dir: Direction }
        impl Task {
            fn execute(&self) {
                nav_history::show_menu(&self.nav, self.dir);
            }
        }
    }

    wrap_task! {
        struct ShowTabContextMenu { nav: Nav, tab_id: i32, x: i32, y: i32 }
        impl Task {
            fn execute(&self) {
                tabs::show_context_menu(&self.nav, self.tab_id, Point { x: self.x, y: self.y });
            }
        }
    }

    wrap_task! {
        struct CloseTabTask { nav: Nav, tab_id: i32 }
        impl Task {
            fn execute(&self) {
                tabs::close_id(&self.nav, self.tab_id);
            }
        }
    }

    fn cursor_dip() -> Option<Point> {
        let mut cursor = POINT { x: 0, y: 0 };
        if unsafe { GetCursorPos(&mut cursor) } == 0 {
            return None;
        }
        Some(display_convert_screen_point_from_pixels(Some(&Point {
            x: cursor.x,
            y: cursor.y,
        })))
    }

    fn update_drag_scroll(hwnd: HWND, key: isize, nav: &Nav, dip: &Point) {
        let dir = tabs::drag_scroll_direction(nav, dip);
        let prev_dir = WINDOWS.with_borrow_mut(|map| {
            map.get_mut(&key).and_then(|hook| match &mut hook.drag {
                DragState::Active { scroll_dir, .. } => {
                    let old = *scroll_dir;
                    *scroll_dir = dir;
                    Some(old)
                }
                _ => None,
            })
        });
        match (prev_dir, dir) {
            (Some(0), d) if d != 0 => {
                unsafe { SetTimer(hwnd, DRAG_SCROLL_TIMER_ID, DRAG_SCROLL_MS, None) };
            }
            (Some(old), 0) if old != 0 => {
                unsafe { KillTimer(hwnd, DRAG_SCROLL_TIMER_ID) };
            }
            _ => {}
        }
    }

    unsafe extern "system" fn wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        let key = hwnd as isize;
        let (prev_proc, nav) = WINDOWS.with_borrow(|map| {
            map.get(&key)
                .map(|h| (h.prev_proc, h.nav.clone()))
                .unwrap_or((None, Nav::default()))
        });
        let Some(prev) = prev_proc else {
            return 0;
        };

        match msg {
            WM_RBUTTONDOWN => {
                if let Some(dip) = cursor_dip()
                    && (nav_history::hit_test_dip(&nav, &dip).is_some()
                        || tabs::hit_test_tab(&nav, &dip).is_some())
                {
                    return 0;
                }
            }
            WM_RBUTTONUP => {
                if let Some(dip) = cursor_dip() {
                    if let Some(dir) = nav_history::hit_test_dip(&nav, &dip) {
                        let mut task = ShowHistoryMenu::new(nav, dir);
                        post_task(ThreadId::UI, Some(&mut task));
                        return 0;
                    }
                    if let Some(hit) = tabs::hit_test_tab(&nav, &dip) {
                        let mut task = ShowTabContextMenu::new(nav, hit.id, dip.x, dip.y);
                        post_task(ThreadId::UI, Some(&mut task));
                        return 0;
                    }
                }
            }
            WM_MBUTTONDOWN => {
                if let Some(dip) = cursor_dip()
                    && let Some(hit) = tabs::hit_test_tab(&nav, &dip)
                {
                    WINDOWS.with_borrow_mut(|map| {
                        if let Some(hook) = map.get_mut(&key) {
                            hook.middle_tab_id = Some(hit.id);
                        }
                    });
                    return 0;
                }
            }
            WM_MBUTTONUP => {
                let middle_id = WINDOWS
                    .with_borrow_mut(|map| map.get_mut(&key).and_then(|h| h.middle_tab_id.take()));
                if let Some(expected_id) = middle_id {
                    if let Some(dip) = cursor_dip()
                        && tabs::hit_test_tab(&nav, &dip).is_some_and(|h| h.id == expected_id)
                    {
                        let mut task = CloseTabTask::new(nav, expected_id);
                        post_task(ThreadId::UI, Some(&mut task));
                    }
                    return 0;
                }
            }
            WM_LBUTTONDOWN => {
                nav.borrow_mut().suppress_nav_click = None;
                unsafe { KillTimer(hwnd, DRAG_SCROLL_TIMER_ID) };
                WINDOWS.with_borrow_mut(|map| {
                    if let Some(hook) = map.get_mut(&key) {
                        hook.drag = DragState::None;
                    }
                });
                if let Some(dip) = cursor_dip() {
                    if let Some(dir) = nav_history::hit_test_dip(&nav, &dip) {
                        WINDOWS.with_borrow_mut(|map| {
                            if let Some(hook) = map.get_mut(&key) {
                                hook.hold_dir = Some(dir);
                            }
                        });
                        unsafe { SetTimer(hwnd, HOLD_TIMER_ID, HOLD_DELAY_MS, None) };
                    } else if let Some(hit) = tabs::hit_test_tab(&nav, &dip)
                        && !hit.on_close
                        && tabs::can_drag_tab(&nav, hit.id)
                        && let Some(original_index) = tabs::index_of(&nav, hit.id)
                    {
                        let grab_offset_x =
                            (dip.x - hit.bounds.x).clamp(0, hit.bounds.width.max(1) - 1);
                        WINDOWS.with_borrow_mut(|map| {
                            if let Some(hook) = map.get_mut(&key) {
                                hook.drag = DragState::Pending {
                                    tab_id: hit.id,
                                    original_index,
                                    start_x_dip: dip.x,
                                    start_y_dip: dip.y,
                                    grab_offset_x,
                                };
                            }
                        });
                    }
                }
            }
            WM_MOUSEMOVE => {
                let active_hold = WINDOWS.with_borrow(|map| map.get(&key).and_then(|h| h.hold_dir));
                let dip = cursor_dip();
                if let Some(dir) = active_hold
                    && dip
                        .as_ref()
                        .and_then(|d| nav_history::hit_test_dip(&nav, d))
                        != Some(dir)
                {
                    WINDOWS.with_borrow_mut(|map| {
                        if let Some(hook) = map.get_mut(&key) {
                            hook.hold_dir = None;
                        }
                    });
                    unsafe { KillTimer(hwnd, HOLD_TIMER_ID) };
                }

                let drag_state = WINDOWS
                    .with_borrow(|map| map.get(&key).map(|h| h.drag))
                    .unwrap_or(DragState::None);
                let lbutton_down = (wparam & MK_LBUTTON) != 0;
                match (drag_state, dip) {
                    (DragState::Pending { .. }, _) if !lbutton_down => {
                        WINDOWS.with_borrow_mut(|map| {
                            if let Some(hook) = map.get_mut(&key) {
                                hook.drag = DragState::None;
                            }
                        });
                    }
                    (DragState::Active { .. }, _) if !lbutton_down => {
                        WINDOWS.with_borrow_mut(|map| {
                            if let Some(hook) = map.get_mut(&key) {
                                hook.drag = DragState::None;
                            }
                        });
                        unsafe { KillTimer(hwnd, DRAG_SCROLL_TIMER_ID) };
                        unsafe { ReleaseCapture() };
                        tabs::end_drag(&nav);
                        return 0;
                    }
                    (
                        DragState::Pending {
                            tab_id,
                            original_index,
                            start_x_dip,
                            start_y_dip,
                            grab_offset_x,
                        },
                        Some(dip),
                    ) => {
                        if (dip.x - start_x_dip).abs() >= DRAG_THRESHOLD_DIP
                            || (dip.y - start_y_dip).abs() >= DRAG_THRESHOLD_DIP
                        {
                            // Clear DragState before WM_CANCELMODE and begin_drag
                            // before SetCapture so any Views/focus transition cannot drop capture.
                            WINDOWS.with_borrow_mut(|map| {
                                if let Some(hook) = map.get_mut(&key) {
                                    hook.drag = DragState::None;
                                }
                            });
                            unsafe { CallWindowProcW(Some(prev), hwnd, WM_CANCELMODE, 0, 0) };
                            tabs::begin_drag(&nav, tab_id, grab_offset_x, dip.x);
                            unsafe { SetCapture(hwnd) };
                            WINDOWS.with_borrow_mut(|map| {
                                if let Some(hook) = map.get_mut(&key) {
                                    hook.drag = DragState::Active {
                                        tab_id,
                                        original_index,
                                        grab_offset_x,
                                        scroll_dir: 0,
                                    };
                                }
                            });
                            tabs::move_tab_by_cursor(&nav, tab_id, dip.x, grab_offset_x);
                            tabs::update_drag_overlay(&nav, tab_id, grab_offset_x, dip.x);
                            update_drag_scroll(hwnd, key, &nav, &dip);
                            return 0;
                        }
                    }
                    (
                        DragState::Active {
                            tab_id,
                            grab_offset_x,
                            ..
                        },
                        Some(dip),
                    ) => {
                        tabs::move_tab_by_cursor(&nav, tab_id, dip.x, grab_offset_x);
                        tabs::update_drag_overlay(&nav, tab_id, grab_offset_x, dip.x);
                        update_drag_scroll(hwnd, key, &nav, &dip);
                        return 0;
                    }
                    (DragState::Active { .. }, None) => return 0,
                    _ => {}
                }
            }
            WM_LBUTTONUP => {
                let (had_hold, drag_state) = WINDOWS
                    .with_borrow_mut(|map| {
                        map.get_mut(&key).map(|h| {
                            let hold = h.hold_dir.take().is_some();
                            let drag = std::mem::replace(&mut h.drag, DragState::None);
                            (hold, drag)
                        })
                    })
                    .unwrap_or((false, DragState::None));
                if had_hold {
                    unsafe { KillTimer(hwnd, HOLD_TIMER_ID) };
                }
                if matches!(drag_state, DragState::Active { .. }) {
                    unsafe { KillTimer(hwnd, DRAG_SCROLL_TIMER_ID) };
                    unsafe { ReleaseCapture() };
                    tabs::end_drag(&nav);
                    return 0;
                }
            }
            WM_KEYDOWN if wparam == VK_ESCAPE as WPARAM => {
                if cancel_drag_for_hwnd(hwnd, key, &nav) {
                    return 0;
                }
            }
            WM_CANCELMODE => {
                let (had_hold, drag_state) = WINDOWS
                    .with_borrow_mut(|map| {
                        map.get_mut(&key).map(|h| {
                            let hold = h.hold_dir.take().is_some();
                            let drag = std::mem::replace(&mut h.drag, DragState::None);
                            h.middle_tab_id = None;
                            (hold, drag)
                        })
                    })
                    .unwrap_or((false, DragState::None));
                if had_hold {
                    unsafe { KillTimer(hwnd, HOLD_TIMER_ID) };
                }
                if matches!(drag_state, DragState::Active { .. }) {
                    unsafe { KillTimer(hwnd, DRAG_SCROLL_TIMER_ID) };
                    tabs::end_drag(&nav);
                }
            }
            WM_CAPTURECHANGED => {
                let (had_hold, was_active) = WINDOWS
                    .with_borrow_mut(|map| {
                        map.get_mut(&key).map(|h| {
                            let hold = h.hold_dir.take().is_some();
                            // Keep DragState::Pending across Views capture transitions before drag starts.
                            let was_active = if matches!(h.drag, DragState::Active { .. }) {
                                h.drag = DragState::None;
                                true
                            } else {
                                false
                            };
                            (hold, was_active)
                        })
                    })
                    .unwrap_or((false, false));
                if had_hold {
                    unsafe { KillTimer(hwnd, HOLD_TIMER_ID) };
                }
                if was_active {
                    unsafe { KillTimer(hwnd, DRAG_SCROLL_TIMER_ID) };
                    tabs::end_drag(&nav);
                }
            }
            WM_TIMER if wparam == HOLD_TIMER_ID => {
                unsafe { KillTimer(hwnd, HOLD_TIMER_ID) };
                let hold_dir = WINDOWS
                    .with_borrow_mut(|map| map.get_mut(&key).and_then(|h| h.hold_dir.take()));
                if let Some(dir) = hold_dir
                    && cursor_dip().and_then(|d| nav_history::hit_test_dip(&nav, &d)) == Some(dir)
                {
                    nav.borrow_mut().suppress_nav_click = Some(dir);
                    unsafe { CallWindowProcW(Some(prev), hwnd, WM_CANCELMODE, 0, 0) };
                    let mut task = ShowHistoryMenu::new(nav, dir);
                    post_task(ThreadId::UI, Some(&mut task));
                }
                return 0;
            }
            WM_TIMER if wparam == DRAG_SCROLL_TIMER_ID => {
                let active_drag = WINDOWS.with_borrow(|map| {
                    map.get(&key).and_then(|h| match h.drag {
                        DragState::Active {
                            tab_id,
                            grab_offset_x,
                            scroll_dir,
                            ..
                        } if scroll_dir != 0 => Some((tab_id, grab_offset_x, scroll_dir)),
                        _ => None,
                    })
                });
                if let Some((tab_id, grab_offset_x, scroll_dir)) = active_drag {
                    tabs::scroll_step(&nav, scroll_dir);
                    if let Some(dip) = cursor_dip() {
                        tabs::move_tab_by_cursor(&nav, tab_id, dip.x, grab_offset_x);
                        tabs::update_drag_overlay(&nav, tab_id, grab_offset_x, dip.x);
                        update_drag_scroll(hwnd, key, &nav, &dip);
                    }
                } else {
                    unsafe { KillTimer(hwnd, DRAG_SCROLL_TIMER_ID) };
                }
                return 0;
            }
            WM_NCDESTROY => {
                unsafe { KillTimer(hwnd, HOLD_TIMER_ID) };
                unsafe { KillTimer(hwnd, DRAG_SCROLL_TIMER_ID) };
                WINDOWS.with_borrow_mut(|map| map.remove(&key));
                unsafe { SetWindowLongPtrW(hwnd, GWLP_WNDPROC, prev as usize as isize) };
                return unsafe { CallWindowProcW(Some(prev), hwnd, msg, wparam, lparam) };
            }
            _ => {}
        }

        unsafe { CallWindowProcW(Some(prev), hwnd, msg, wparam, lparam) }
    }

    fn cancel_drag_for_hwnd(hwnd: HWND, key: isize, nav: &Nav) -> bool {
        let active_drag = WINDOWS.with_borrow_mut(|map| {
            map.get_mut(&key).and_then(|h| match h.drag {
                DragState::Active {
                    tab_id,
                    original_index,
                    ..
                } => {
                    h.drag = DragState::None;
                    Some((tab_id, original_index))
                }
                _ => None,
            })
        });
        if let Some((tab_id, original_index)) = active_drag {
            unsafe { KillTimer(hwnd, DRAG_SCROLL_TIMER_ID) };
            unsafe { ReleaseCapture() };
            tabs::move_tab(nav, tab_id, original_index);
            tabs::end_drag(nav);
            return true;
        }
        false
    }

    pub fn cancel_active_drag(nav: &Nav) -> bool {
        let hwnd = {
            let state = nav.borrow();
            state
                .tab_strip
                .as_ref()
                .and_then(|s| s.window())
                .map(|w| w.window_handle().0 as HWND)
        };
        let Some(hwnd) = hwnd.filter(|h| !h.is_null()) else {
            return false;
        };
        cancel_drag_for_hwnd(hwnd, hwnd as isize, nav)
    }

    pub fn attach_window(window: &Window, nav: &Nav) {
        let hwnd = window.window_handle().0 as HWND;
        if hwnd.is_null() {
            return;
        }
        let key = hwnd as isize;
        let already = WINDOWS.with_borrow(|map| map.contains_key(&key));
        if already {
            return;
        }
        let prev = unsafe {
            SetWindowLongPtrW(hwnd, GWLP_WNDPROC, wnd_proc as *const () as usize as isize)
        };
        if prev == 0 {
            return;
        }
        let prev_proc: WNDPROC = unsafe { std::mem::transmute(prev as usize) };
        WINDOWS.with_borrow_mut(|map| {
            map.insert(
                key,
                WindowHook {
                    prev_proc,
                    nav: nav.clone(),
                    hold_dir: None,
                    middle_tab_id: None,
                    drag: DragState::None,
                },
            );
        });
    }

    pub fn detach_window(window: &Window) {
        let hwnd = window.window_handle().0 as HWND;
        if hwnd.is_null() {
            return;
        }
        let key = hwnd as isize;
        let hook = WINDOWS.with_borrow_mut(|map| map.remove(&key));
        if let Some(hook) = hook {
            unsafe { KillTimer(hwnd, HOLD_TIMER_ID) };
            unsafe { KillTimer(hwnd, DRAG_SCROLL_TIMER_ID) };
            if let Some(prev) = hook.prev_proc {
                unsafe { SetWindowLongPtrW(hwnd, GWLP_WNDPROC, prev as usize as isize) };
            }
        }
    }
}

#[cfg(target_os = "windows")]
pub use imp::{attach_window, cancel_active_drag, detach_window};

#[cfg(not(target_os = "windows"))]
pub fn attach_window(_window: &cef::Window, _nav: &crate::Nav) {}

#[cfg(not(target_os = "windows"))]
pub fn cancel_active_drag(_nav: &crate::Nav) -> bool {
    false
}

#[cfg(not(target_os = "windows"))]
pub fn detach_window(_window: &cef::Window) {}

//! Back/Forward dropdown session history menu triggered on right-click or
//! press-and-hold (400 ms) of the Back/Forward toolbar buttons.
use crate::{Nav, smoke_event};
use cef::*;
use std::cell::RefCell;
use std::rc::Rc as StdRc;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Direction {
    Back,
    Forward,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Entry {
    pub delta: i32,
    pub title: String,
    pub url: String,
}

const MAX_ITEMS: usize = 15;
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
const HISTORY_COMMAND_ID: i32 = 1000;

pub(crate) fn is_blank_entry(url: &str) -> bool {
    let trimmed = url.trim();
    trimmed.is_empty() || trimmed == "about:blank"
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn format_entry_label(title: &str, url: &str) -> String {
    let source = match title.trim() {
        "" => match url.trim() {
            "" => crate::i18n::t("Без названия", "Untitled"),
            u => u,
        },
        t => t,
    };
    let mut text: String = source.chars().take(64).collect();
    if source.chars().count() > 64 {
        text.push('…');
    }
    text
}

pub(crate) fn select_entries(
    all: &[(i32, String, String)],
    current_index: i32,
    dir: Direction,
) -> Vec<Entry> {
    let mut selected: Vec<Entry> = all
        .iter()
        .filter(|(index, _, url)| {
            !is_blank_entry(url)
                && match dir {
                    Direction::Back => *index < current_index,
                    Direction::Forward => *index > current_index,
                }
        })
        .map(|(index, title, url)| Entry {
            delta: index - current_index,
            title: title.clone(),
            url: url.clone(),
        })
        .collect();
    match dir {
        Direction::Back => selected.sort_by_key(|a| std::cmp::Reverse(a.delta)),
        Direction::Forward => selected.sort_by_key(|a| a.delta),
    }
    selected.truncate(MAX_ITEMS);
    selected
}

pub(crate) fn allows_js_history_jump(url: &str) -> bool {
    !url.is_empty()
        && url != "about:blank"
        && !url.starts_with("chrome://")
        && !url.starts_with("chrome-error://")
}

pub fn clear_pending_steps(nav: &Nav) {
    nav.borrow_mut().pending_history_steps = None;
}

fn step_once(nav: &Nav, browser: &Browser, remaining: i32) {
    if remaining == 0 {
        return;
    }
    let next = remaining - remaining.signum();
    nav.borrow_mut().pending_history_steps = (next != 0).then_some((browser.identifier(), next));
    if remaining < 0 {
        browser.go_back();
    } else {
        browser.go_forward();
    }
}

pub fn go_to_delta(nav: &Nav, delta: i32) {
    clear_pending_steps(nav);
    if delta == 0 {
        return;
    }
    let browser = nav.borrow().browser.clone();
    let Some(browser) = browser else { return };
    if let Some(host) = browser.host() {
        host.set_focus(1);
    }
    if delta == -1 {
        browser.go_back();
        return;
    }
    if delta == 1 {
        browser.go_forward();
        return;
    }
    let frame = browser.main_frame();
    let url = frame
        .as_ref()
        .map(|f| CefString::from(&f.url()).to_string())
        .unwrap_or_default();
    if let Some(frame) = frame
        && allows_js_history_jump(&url)
    {
        let script = format!("history.go({delta});");
        frame.execute_java_script(
            Some(&CefString::from(script.as_str())),
            Some(&CefString::from("")),
            0,
        );
    } else {
        step_once(nav, &browser, delta);
    }
}

pub fn continue_pending_steps(nav: &Nav, browser: Option<&Browser>, committed_url: &str) {
    let Some(browser) = browser else { return };
    let remaining = {
        let mut state = nav.borrow_mut();
        match state.pending_history_steps {
            Some((id, rem)) if id == browser.identifier() && rem != 0 => {
                state.pending_history_steps = None;
                rem
            }
            _ => return,
        }
    };
    if remaining.abs() > 1
        && allows_js_history_jump(committed_url)
        && let Some(frame) = browser.main_frame()
    {
        let script = format!("history.go({remaining});");
        frame.execute_java_script(
            Some(&CefString::from(script.as_str())),
            Some(&CefString::from("")),
            0,
        );
        return;
    }
    step_once(nav, browser, remaining);
}

#[derive(Default)]
struct CollectedEntries {
    all: Vec<(i32, String, String)>,
    current_index: i32,
}

wrap_navigation_entry_visitor! {
    struct EntryCollector {
        data: StdRc<RefCell<CollectedEntries>>,
    }
    impl NavigationEntryVisitor {
        fn visit(
            &self,
            entry: Option<&mut NavigationEntry>,
            current: ::std::os::raw::c_int,
            index: ::std::os::raw::c_int,
            _total: ::std::os::raw::c_int,
        ) -> ::std::os::raw::c_int {
            let Some(entry) = entry else { return 1 };
            if entry.is_valid() == 0 {
                return 1;
            }
            let title = CefString::from(&entry.title()).to_string();
            let url = entry_url(entry);
            let mut data = self.data.borrow_mut();
            if current != 0 {
                data.current_index = index;
            }
            data.all.push((index, title, url));
            1
        }
    }
}

wrap_menu_model_delegate! {
    struct HistoryMenuModel { nav: Nav, deltas: Vec<i32> }
    impl MenuModelDelegate {
        fn execute_command(
            &self,
            _menu_model: Option<&mut MenuModel>,
            command_id: i32,
            _event_flags: EventFlags,
        ) {
            if command_id == HISTORY_COMMAND_ID {
                clear_pending_steps(&self.nav);
                crate::navigate(&self.nav, "chrome://history/");
                smoke_event("nav_history_menu_all");
                return;
            }
            if command_id >= 1
                && let Some(&delta) = self.deltas.get((command_id - 1) as usize)
            {
                smoke_event(&format!("nav_history_menu_select; delta={delta}"));
                go_to_delta(&self.nav, delta);
            }
        }
    }
}

fn collect_entries(browser: &Browser, dir: Direction) -> Vec<Entry> {
    let Some(host) = browser.host() else {
        return Vec::new();
    };
    let collected = StdRc::new(RefCell::new(CollectedEntries::default()));
    let mut visitor = EntryCollector::new(collected.clone());
    host.navigation_entries(Some(&mut visitor), 0);
    let data = collected.borrow();
    select_entries(&data.all, data.current_index, dir)
}

fn entry_url(entry: &NavigationEntry) -> String {
    let display = CefString::from(&entry.display_url()).to_string();
    if display.is_empty() {
        CefString::from(&entry.url()).to_string()
    } else {
        display
    }
}

// CEF enumerates entries in index order. The toolbar only needs the last
// nonblank index before the current page and the first one after it.
#[derive(Clone, Copy, Default)]
struct Neighbours {
    current: Option<i32>,
    back: Option<i32>,
    forward: Option<i32>,
}

impl Neighbours {
    fn visit(
        &mut self,
        index: i32,
        current: bool,
        want_back: bool,
        want_forward: bool,
        nonblank: impl FnOnce() -> bool,
    ) -> bool {
        if current {
            self.current = Some(index);
            return want_forward;
        }
        if self.current.is_none() {
            if want_back && nonblank() {
                self.back = Some(index);
            }
        } else if want_forward && nonblank() {
            self.forward = Some(index);
            return false;
        }
        true
    }

    fn delta(self, dir: Direction) -> Option<i32> {
        let target = match dir {
            Direction::Back => self.back,
            Direction::Forward => self.forward,
        };
        Some(target? - self.current?)
    }
}

wrap_navigation_entry_visitor! {
    struct NeighbourVisitor {
        data: StdRc<RefCell<Neighbours>>,
        back: bool,
        forward: bool,
    }
    impl NavigationEntryVisitor {
        fn visit(&self, entry: Option<&mut NavigationEntry>, current: i32, index: i32, _total: i32) -> i32 {
            self.data.borrow_mut().visit(index, current != 0, self.back, self.forward, || {
                entry.is_some_and(|e| e.is_valid() != 0 && !is_blank_entry(&entry_url(e)))
            }).into()
        }
    }
}

fn neighbours(browser: Option<&Browser>, back: bool, forward: bool) -> Neighbours {
    if (back || forward)
        && let Some(host) = browser.and_then(|b| b.host())
    {
        let data = StdRc::new(RefCell::new(Neighbours::default()));
        let mut visitor = NeighbourVisitor::new(data.clone(), back, forward);
        host.navigation_entries(Some(&mut visitor), 0);
        return *data.borrow();
    }
    Neighbours::default()
}

pub fn available(browser: Option<&Browser>, back: bool, forward: bool) -> (bool, bool) {
    let n = neighbours(browser, back, forward);
    (
        n.delta(Direction::Back).is_some(),
        n.delta(Direction::Forward).is_some(),
    )
}

pub fn go_nearest(nav: &Nav, dir: Direction) {
    let browser = nav.borrow().browser.clone();
    if let Some(delta) = neighbours(
        browser.as_ref(),
        dir == Direction::Back,
        dir == Direction::Forward,
    )
    .delta(dir)
    {
        go_to_delta(nav, delta);
    }
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub fn show_menu(nav: &Nav, dir: Direction) {
    let (button, browser) = {
        let state = nav.borrow();
        let button = match dir {
            Direction::Back => state.back.clone(),
            Direction::Forward => state.forward.clone(),
        };
        (button, state.browser.clone())
    };
    let (Some(button), Some(browser)) = (button, browser) else {
        return;
    };
    if button.is_enabled() == 0 {
        return;
    }
    let Some(window) = View::from(&button).window() else {
        return;
    };
    let entries = collect_entries(&browser, dir);
    if entries.is_empty() {
        return;
    }

    let deltas: Vec<i32> = entries.iter().map(|e| e.delta).collect();
    let mut delegate = HistoryMenuModel::new(nav.clone(), deltas);
    let Some(mut model) = menu_model_create(Some(&mut delegate)) else {
        return;
    };
    for (idx, entry) in entries.iter().enumerate() {
        let label = format_entry_label(&entry.title, &entry.url);
        model.add_item((idx + 1) as i32, Some(&CefString::from(label.as_str())));
    }
    model.add_separator();
    model.add_item(
        HISTORY_COMMAND_ID,
        Some(&CefString::from(crate::i18n::t(
            "Показать всю историю",
            "Show full history",
        ))),
    );

    let bounds = button.bounds_in_screen();
    let anchor = Point {
        x: bounds.x,
        y: bounds.y + bounds.height,
    };
    smoke_event(match dir {
        Direction::Back => "nav_history_menu_open; dir=back",
        Direction::Forward => "nav_history_menu_open; dir=forward",
    });
    window.show_menu(Some(&mut model), Some(&anchor), MenuAnchorPosition::TOPLEFT);
}

#[cfg(target_os = "windows")]
fn contains(rect: &Rect, p: &Point) -> bool {
    rect.width > 0
        && rect.height > 0
        && p.x >= rect.x
        && p.x < rect.x + rect.width
        && p.y >= rect.y
        && p.y < rect.y + rect.height
}

#[cfg(target_os = "windows")]
pub(crate) fn hit_test_dip(nav: &Nav, dip: &Point) -> Option<Direction> {
    let (back, forward) = {
        let state = nav.borrow();
        (state.back.clone(), state.forward.clone())
    };
    for (button, dir) in [(back, Direction::Back), (forward, Direction::Forward)] {
        if let Some(button) = button
            && button.is_visible() != 0
            && button.is_drawn() != 0
            && button.is_enabled() != 0
            && contains(&button.bounds_in_screen(), dip)
        {
            return Some(dir);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::{Direction, Entry, allows_js_history_jump, format_entry_label, select_entries};

    #[test]
    fn neighbours_match_menu_through_blank_runs_in_both_directions() {
        for mask in 0..256 {
            let all: Vec<_> = (0..8)
                .map(|i| {
                    (
                        i,
                        String::new(),
                        if mask & (1 << i) == 0 {
                            "about:blank"
                        } else {
                            "https://a.test"
                        }
                        .to_owned(),
                    )
                })
                .collect();
            for position in 0..8 {
                for (back, forward) in [(true, true), (true, false), (false, true)] {
                    let mut n = super::Neighbours::default();
                    for (index, _, url) in &all {
                        if !n.visit(*index, *index == position, back, forward, || {
                            !super::is_blank_entry(url)
                        }) {
                            break;
                        }
                    }
                    for (dir, enabled) in [(Direction::Back, back), (Direction::Forward, forward)] {
                        let expected = if enabled {
                            select_entries(&all, position, dir).first().map(|e| e.delta)
                        } else {
                            None
                        };
                        assert_eq!(n.delta(dir), expected);
                    }
                }
            }
        }
    }

    #[test]
    fn selects_and_orders_back_and_forward_entries() {
        let all: Vec<(i32, String, String)> = (0..25)
            .map(|i| (i, format!("Page {i}"), format!("https://example.com/{i}")))
            .collect();
        let back = select_entries(&all, 20, Direction::Back);
        assert_eq!(back.len(), 15);
        assert_eq!(
            back[0],
            Entry {
                delta: -1,
                title: "Page 19".into(),
                url: "https://example.com/19".into()
            }
        );
        assert_eq!(back.last().unwrap().delta, -15);

        let forward = select_entries(&all, 20, Direction::Forward);
        assert_eq!(forward.len(), 4);
        assert_eq!(forward[0].delta, 1);
        assert_eq!(forward[3].delta, 4);
    }

    #[test]
    fn formats_labels_with_fallback_and_truncation() {
        assert_eq!(format_entry_label("  Title  ", "https://a.test"), "Title");
        assert_eq!(
            format_entry_label("   ", "https://a.test"),
            "https://a.test"
        );
        assert_eq!(format_entry_label("", ""), "Без названия");
        let long = "а".repeat(80);
        let formatted = format_entry_label(&long, "");
        assert_eq!(formatted.chars().count(), 65);
        assert!(formatted.ends_with('…'));
    }

    #[test]
    fn js_jump_allowed_only_on_non_internal_pages() {
        assert!(!allows_js_history_jump(""));
        assert!(!allows_js_history_jump("about:blank"));
        assert!(!allows_js_history_jump("chrome://settings/"));
        assert!(!allows_js_history_jump("chrome-error://chromewebdata/"));
        assert!(allows_js_history_jump("https://example.com/path"));
    }

    #[test]
    fn select_entries_skips_about_blank_and_keeps_delta() {
        let all = vec![
            (0, "Blank".into(), "about:blank".into()),
            (1, "Site A".into(), "https://a.example/".into()),
            (2, String::new(), "about:blank".into()),
            (3, "Site B".into(), "https://b.example/".into()),
            (4, "Site C".into(), "https://c.example/".into()),
        ];
        // From Site A (index 1), Back is empty because index 0 is about:blank.
        assert!(select_entries(&all, 1, Direction::Back).is_empty());

        // From Site B (index 3), Back skips index 2 (about:blank) and index 0, keeping delta -2 to Site A.
        let back = select_entries(&all, 3, Direction::Back);
        assert_eq!(back.len(), 1);
        assert_eq!(back[0].delta, -2);
        assert_eq!(back[0].title, "Site A");

        // From Site A (index 1), Forward skips index 2 (about:blank) and yields +2, +3.
        let fwd = select_entries(&all, 1, Direction::Forward);
        assert_eq!(fwd.iter().map(|e| e.delta).collect::<Vec<_>>(), vec![2, 3]);
    }
}

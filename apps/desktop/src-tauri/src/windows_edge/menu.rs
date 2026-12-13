use super::model::{Point, Surface};
use windows::{
    core::{w, Result},
    Win32::{Foundation::HWND, UI::WindowsAndMessaging::*},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Command {
    Open,
    Hide,
}

const OPEN: usize = 1;
const HIDE: usize = 2;

struct Menu(HMENU);

impl Drop for Menu {
    fn drop(&mut self) {
        unsafe {
            let _ = DestroyMenu(self.0);
        }
    }
}

impl Menu {
    fn new(english: bool) -> Result<Self> {
        let (open, hide) = if english {
            (w!("Open main panel"), w!("Hide edge bar for 30 minutes"))
        } else {
            (w!("打开主面板"), w!("隐藏浮条 30 分钟"))
        };
        unsafe {
            let menu = Self(CreatePopupMenu()?);
            AppendMenuW(menu.0, MF_STRING, OPEN, open)?;
            AppendMenuW(menu.0, MF_SEPARATOR, 0, None)?;
            AppendMenuW(menu.0, MF_STRING, HIDE, hide)?;
            Ok(menu)
        }
    }
}

fn command(id: usize) -> Option<Command> {
    match id {
        OPEN => Some(Command::Open),
        HIDE => Some(Command::Hide),
        _ => None,
    }
}

// TrackPopupMenu runs a nested message loop. Never hold the thread-local Edge
// borrow here: timer, focus, display and runtime events can all run in the menu.
pub(super) fn show(owner: HWND, point: Point, english: bool) -> Result<Option<Command>> {
    let menu = Menu::new(english)?;
    unsafe {
        let previous = GetForegroundWindow();
        // A non-activating popup needs a foreground owner for outside clicks and Esc.
        let _ = SetForegroundWindow(owner);
        let selected = command(
            TrackPopupMenu(
                menu.0,
                TPM_RETURNCMD | TPM_NONOTIFY | TPM_RIGHTBUTTON | TPM_WORKAREA,
                point.0,
                point.1,
                None,
                owner,
                None,
            )
            .0 as usize,
        );
        let _ = PostMessageW(Some(owner), WM_NULL, Default::default(), Default::default());
        if selected != Some(Command::Open)
            && GetForegroundWindow() == owner
            && !previous.is_invalid()
            && previous != owner
        {
            let _ = SetForegroundWindow(previous);
        }
        Ok(selected)
    }
}

pub(super) fn finish(surface: &mut Surface, point: Point, selected: Option<Command>, now: u64) {
    surface.end_menu(point);
    if selected == Some(Command::Hide) {
        surface.hide(now);
    }
}

#[cfg(test)]
mod tests {
    use super::super::model::{Mode, HIDE_MS};
    use super::*;

    #[test]
    fn native_items_are_localized_and_hide_is_an_explicit_choice() {
        for (english, labels) in [
            (false, ["打开主面板", "隐藏浮条 30 分钟"]),
            (true, ["Open main panel", "Hide edge bar for 30 minutes"]),
        ] {
            let menu = Menu::new(english).unwrap();
            unsafe {
                assert_eq!(GetMenuItemCount(Some(menu.0)), 3);
                for (position, action, label) in
                    [(0, Command::Open, labels[0]), (2, Command::Hide, labels[1])]
                {
                    assert_eq!(
                        command(GetMenuItemID(menu.0, position) as usize),
                        Some(action)
                    );
                    let mut text = [0u16; 64];
                    let length =
                        GetMenuStringW(menu.0, position as u32, Some(&mut text), MF_BYPOSITION);
                    assert_eq!(String::from_utf16_lossy(&text[..length as usize]), label);
                }
            }
        }
    }

    #[test]
    fn cancelling_the_menu_neither_hides_the_bar_nor_replays_the_hover() {
        let point = Point(20, 12);
        for id in [0, OPEN, usize::MAX] {
            let mut surface = Surface::default();
            surface.hover(100, point, true, 5);
            assert!(surface.begin_menu());
            assert!(!surface.begin_menu());
            surface.hover(500, point, true, 5);
            assert_eq!(surface.mode, Mode::Bar);
            finish(&mut surface, point, command(id), 600);
            assert!(!surface.menu_open && !surface.hidden(601));
            surface.hover(1000, point, true, 5);
            surface.hover(1400, point, true, 5);
            assert_eq!(surface.mode, Mode::Bar);
            surface.hover(1500, Point(32, 12), true, 5);
            surface.hover(1800, Point(32, 12), true, 5);
            assert_eq!(surface.mode, Mode::List);
        }
    }

    #[test]
    fn the_list_stays_put_until_a_menu_choice_and_the_editor_keeps_its_own_menu() {
        let mut surface = Surface::default();
        surface.expand(100);
        assert!(surface.begin_menu());
        surface.hover(150, Point(200, 300), false, 5);
        surface.hover(600, Point(200, 300), false, 5);
        assert_eq!(surface.mode, Mode::List);
        finish(&mut surface, Point(10, 10), command(HIDE), 700);
        assert!(surface.hidden(700 + HIDE_MS - 1));
        assert!(!surface.hidden(700 + HIDE_MS));
        surface.preview(800);
        assert!(!surface.hidden(800));
        surface.editing = true;
        assert!(!surface.begin_menu());
        assert!(surface.editing);
    }
}

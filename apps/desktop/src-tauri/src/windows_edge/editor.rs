use super::{
    dib::{Face, Font},
    model::{px, Bounds, FOOTER, SUBMIT_START, WIDTH},
    quick,
};
use windows::{
    core::{w, HSTRING},
    Win32::{
        Foundation::{COLORREF, HINSTANCE, HWND, LPARAM, LRESULT, WPARAM},
        Graphics::Gdi::{
            GetDC, GetStockObject, ReleaseDC, SetBkColor, SetDCBrushColor, SetTextColor, DC_BRUSH,
            HDC,
        },
        System::LibraryLoader::GetModuleHandleW,
        UI::{
            Controls::{EM_SETCUEBANNER, EM_SETLIMITTEXT, EM_SETSEL},
            Input::KeyboardAndMouse::{GetFocus, SetFocus, VK_ESCAPE, VK_RETURN, VK_TAB},
            Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
            WindowsAndMessaging::*,
        },
    },
};

pub(super) const SUBMIT: u32 = WM_APP + 41;
pub(super) const CANCEL: u32 = WM_APP + 42;
pub(super) const BLUR: u32 = WM_APP + 43;
pub(super) const TAB: u32 = WM_APP + 44;
pub(super) const CHANGE: u32 = WM_APP + 45;
const LIMIT: usize = 500;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Title,
    Clock,
    Minutes,
}

fn field_bounds(frame: Bounds, scale: f64, kind: Kind) -> Bounds {
    if kind != Kind::Minutes {
        let [x, y, right, bottom] = if kind == Kind::Clock {
            quick::CLOCK
        } else {
            quick::TITLE
        };
        return Bounds {
            left: frame.left + px(x, scale),
            top: frame.top + px(y, scale),
            width: px(right, scale) - px(x, scale),
            height: px(bottom, scale) - px(y, scale),
        };
    }
    let inset = px(21, scale);
    let height = px(22, scale);
    Bounds {
        left: frame.left + inset,
        top: frame.top + frame.height - (px(FOOTER, scale) + height) / 2,
        width: (frame.width - inset - px(WIDTH - SUBMIT_START, scale)).max(1),
        height,
    }
}

pub(super) struct Editor {
    host: HWND,
    field: HWND,
    font: Option<Font>,
    bounds: Bounds,
    kind: Kind,
}

impl Editor {
    pub fn new(owner: HWND, draft: &str, english: bool) -> windows::core::Result<Self> {
        Self::create(owner, draft, english, Kind::Title)
    }

    pub fn snooze(owner: HWND, english: bool) -> windows::core::Result<Self> {
        Self::create(owner, "", english, Kind::Minutes)
    }

    pub fn clock(owner: HWND, value: &str, english: bool) -> windows::core::Result<Self> {
        Self::create(owner, value, english, Kind::Clock)
    }

    fn create(owner: HWND, draft: &str, english: bool, kind: Kind) -> windows::core::Result<Self> {
        unsafe {
            let instance = HINSTANCE(GetModuleHandleW(None)?.0);
            let class = w!("TodoCue.NativeEdge.Input");
            RegisterClassW(&WNDCLASSW {
                hInstance: instance,
                hCursor: LoadCursorW(None, IDC_IBEAM).unwrap_or_default(),
                lpfnWndProc: Some(host_proc),
                lpszClassName: class,
                ..Default::default()
            });
            let host = CreateWindowExW(
                WS_EX_TOOLWINDOW | WS_EX_TOPMOST,
                class,
                w!(""),
                WS_POPUP | WS_CLIPCHILDREN,
                0,
                0,
                1,
                1,
                Some(owner),
                None,
                Some(instance),
                None,
            )?;
            let mut editor = Self {
                host,
                field: HWND::default(),
                font: None,
                bounds: Bounds::default(),
                kind,
            };
            let field = CreateWindowExW(
                WINDOW_EX_STYLE(0),
                w!("EDIT"),
                &HSTRING::from(draft),
                WS_CHILD
                    | WS_VISIBLE
                    | WINDOW_STYLE(ES_AUTOHSCROLL as u32)
                    | WINDOW_STYLE(if kind == Kind::Minutes {
                        ES_NUMBER as u32
                    } else {
                        0
                    }),
                0,
                0,
                1,
                1,
                Some(host),
                None,
                Some(instance),
                None,
            )?;
            editor.field = field;
            SetWindowSubclass(field, Some(edit_proc), 1, owner.0 as usize).ok()?;
            let limit = if kind == Kind::Clock { 24 } else { LIMIT };
            SendMessageW(field, EM_SETLIMITTEXT, Some(WPARAM(limit)), None);
            let cue = if kind == Kind::Clock {
                w!("YYYY-MM-DD HH:mm")
            } else if kind == Kind::Minutes && english {
                w!("Minutes from now (1–43200)")
            } else if kind == Kind::Minutes {
                w!("输入分钟数（1–43200）")
            } else if english {
                w!("Add a task for today")
            } else {
                w!("添加今天待办")
            };
            SendMessageW(
                field,
                EM_SETCUEBANNER,
                Some(WPARAM(1)),
                Some(LPARAM(cue.0 as isize)),
            );
            SendMessageW(
                field,
                EM_SETSEL,
                Some(WPARAM(LIMIT)),
                Some(LPARAM(LIMIT as isize)),
            );
            Ok(editor)
        }
    }

    pub fn place(&mut self, frame: Bounds, scale: f64, english: bool) -> windows::core::Result<()> {
        let bounds = field_bounds(frame, scale, self.kind);
        if self.bounds == bounds {
            return Ok(());
        }
        unsafe {
            if self.bounds.height != bounds.height {
                let dc = GetDC(Some(self.field));
                let font = match self.kind {
                    Kind::Clock => Font::load(dc, Face::Digits, false, px(13, scale)),
                    Kind::Title => Font::load(dc, Face::Text, !english, px(16, scale)),
                    Kind::Minutes => Font::load(dc, Face::Text, !english, px(15, scale)),
                };
                ReleaseDC(Some(self.field), dc);
                if let Some(font) = font {
                    SendMessageW(
                        self.field,
                        WM_SETFONT,
                        Some(WPARAM(font.handle.0 as usize)),
                        None,
                    );
                    self.font = Some(font);
                }
            }
            let flags = SWP_NOACTIVATE | SWP_NOZORDER;
            SetWindowPos(self.field, None, 0, 0, bounds.width, bounds.height, flags)?;
            SetWindowPos(
                self.host,
                None,
                bounds.left,
                bounds.top,
                bounds.width,
                bounds.height,
                flags,
            )?;
            if self.bounds == Bounds::default() {
                let _ = ShowWindow(self.host, SW_SHOW);
                self.focus();
                if GetFocus() != self.field {
                    return Err(windows::core::Error::from_win32());
                }
            }
        }
        self.bounds = bounds;
        Ok(())
    }

    pub fn matches(&self, field: usize) -> bool {
        self.field.0 as usize == field
    }

    pub fn is_minutes(&self) -> bool {
        self.kind == Kind::Minutes
    }

    pub fn has_focus(&self) -> bool {
        unsafe { GetFocus() == self.field }
    }

    pub fn focus(&self) {
        unsafe {
            let _ = SetForegroundWindow(self.host);
            let _ = SetFocus(Some(self.field));
            if self.kind == Kind::Clock {
                // With the date filled, typing HH:mm replaces just the time.
                let start = if self.text().encode_utf16().count() == 16 {
                    11
                } else {
                    0
                };
                SendMessageW(self.field, EM_SETSEL, Some(WPARAM(start)), Some(LPARAM(-1)));
            }
        }
    }

    pub fn replace_clock(&self, text: &str) -> windows::core::Result<()> {
        unsafe {
            SetWindowTextW(self.field, &HSTRING::from(text))?;
        }
        self.focus();
        Ok(())
    }

    pub fn text(&self) -> String {
        let mut buffer = [0u16; LIMIT + 1];
        let length = unsafe { GetWindowTextW(self.field, &mut buffer) } as usize;
        String::from_utf16_lossy(&buffer[..length])
    }
}

impl Drop for Editor {
    fn drop(&mut self) {
        unsafe {
            if !self.field.is_invalid() {
                let _ = RemoveWindowSubclass(self.field, Some(edit_proc), 1);
            }
            let _ = DestroyWindow(self.host);
        }
    }
}

unsafe extern "system" fn host_proc(
    hwnd: HWND,
    message: u32,
    word: WPARAM,
    param: LPARAM,
) -> LRESULT {
    unsafe {
        match message {
            WM_CTLCOLOREDIT => {
                let dc = HDC(word.0 as _);
                let black = COLORREF(0x00080605);
                SetTextColor(dc, COLORREF(0x00fbf9f8));
                SetBkColor(dc, black);
                SetDCBrushColor(dc, black);
                LRESULT(GetStockObject(DC_BRUSH).0 as isize)
            }
            WM_ERASEBKGND => LRESULT(1),
            WM_CLOSE => {
                let _ = SetFocus(None);
                LRESULT(0)
            }
            _ => DefWindowProcW(hwnd, message, word, param),
        }
    }
}

unsafe extern "system" fn edit_proc(
    field: HWND,
    message: u32,
    word: WPARAM,
    param: LPARAM,
    _: usize,
    owner: usize,
) -> LRESULT {
    unsafe {
        let post = |action| {
            let _ = PostMessageW(
                Some(HWND(owner as _)),
                action,
                WPARAM(field.0 as usize),
                LPARAM(0),
            );
        };
        match message {
            WM_IME_STARTCOMPOSITION | WM_IME_ENDCOMPOSITION => {
                SetWindowLongW(
                    field,
                    GWLP_USERDATA,
                    i32::from(message == WM_IME_STARTCOMPOSITION),
                );
            }
            WM_KILLFOCUS => post(BLUR),
            WM_PASTE | WM_CUT | WM_CLEAR | WM_UNDO => post(CHANGE),
            WM_KEYUP if word.0 as u16 != VK_RETURN.0 && word.0 as u16 != VK_ESCAPE.0 => {
                post(CHANGE)
            }
            WM_KEYDOWN | WM_CHAR
                if (word.0 as u16 == VK_RETURN.0
                    || word.0 as u16 == VK_ESCAPE.0
                    || word.0 as u16 == VK_TAB.0)
                    && GetWindowLongW(field, GWLP_USERDATA) == 0 =>
            {
                if message == WM_KEYDOWN && param.0 & (1 << 30) == 0 {
                    post(if word.0 as u16 == VK_RETURN.0 {
                        SUBMIT
                    } else if word.0 as u16 == VK_TAB.0 {
                        TAB
                    } else {
                        CANCEL
                    });
                }
                return LRESULT(0);
            }
            _ => {}
        }
        DefSubclassProc(field, message, word, param)
    }
}

#[test]
fn field_stays_inside_the_footer_on_negative_and_high_dpi_displays() {
    for scale in [1., 1.25, 1.5, 2.] {
        let frame = Bounds {
            left: -1234,
            top: 52,
            width: px(WIDTH, scale),
            height: px(224, scale),
        };
        let field = field_bounds(frame, scale, Kind::Minutes);
        assert!(field.left > frame.left);
        assert!(field.top > frame.top + frame.height - px(FOOTER, scale));
        assert!(field.top + field.height < frame.top + frame.height);
        assert_eq!(
            field.left + field.width,
            frame.left + px(SUBMIT_START, scale)
        );
    }
}

#[test]
fn title_and_clock_have_independent_text_focus_messages_and_fully_contained_bounds() {
    use super::window::Popup;
    let mut popup = Popup::default();
    popup.create().unwrap();
    let title = Editor::new(popup.hwnd, "发周报", false).unwrap();
    let clock = Editor::clock(popup.hwnd, "2026-12-13 09:30", false).unwrap();
    assert_ne!(clock.host, title.host);
    assert_eq!(title.text(), "发周报");
    assert_eq!(clock.text(), "2026-12-13 09:30");
    for scale in [1., 1.25, 1.5, 2.] {
        let frame = Bounds {
            left: -796,
            top: -42,
            width: px(WIDTH, scale),
            height: px(quick::HEIGHT, scale),
        };
        let t = field_bounds(frame, scale, Kind::Title);
        let c = field_bounds(frame, scale, Kind::Clock);
        assert!(t.left > frame.left && t.left + t.width < frame.left + px(quick::CLOSE[0], scale));
        assert!(t.top >= frame.top && t.top + t.height < frame.top + px(52, scale));
        assert!(
            c.left > frame.left + px(181, scale) && c.left + c.width < frame.left + frame.width
        );
        assert!(
            c.top > frame.top + px(130, scale)
                && c.top + c.height < frame.top + px(quick::SAVE[1], scale)
        );
    }
    unsafe {
        let next = || {
            let mut event = MSG::default();
            PeekMessageW(&mut event, Some(popup.hwnd), SUBMIT, CHANGE, PM_REMOVE)
                .as_bool()
                .then_some((event.message, event.wParam.0))
        };
        SendMessageW(
            title.field,
            WM_KEYDOWN,
            Some(WPARAM(VK_TAB.0 as usize)),
            None,
        );
        assert_eq!(next(), Some((TAB, title.field.0 as usize)));
        SendMessageW(
            clock.field,
            WM_KEYDOWN,
            Some(WPARAM(VK_RETURN.0 as usize)),
            None,
        );
        assert_eq!(next(), Some((SUBMIT, clock.field.0 as usize)));
        assert!(!IsWindowVisible(title.host).as_bool() && !IsWindowVisible(clock.host).as_bool());
    }
    drop(clock);
    drop(title);
    popup.destroy();
}

#[test]
fn native_minutes_input_stays_separate_from_the_quick_add_draft() {
    let mut popup = super::window::Popup::default();
    popup.create().unwrap();
    let field = Editor::snooze(popup.hwnd, false).unwrap();
    assert!(field.is_minutes() && field.text().is_empty());
    assert!(!unsafe { IsWindowVisible(field.host) }.as_bool());
    let style = unsafe { GetWindowLongW(field.field, GWL_STYLE) };
    assert_ne!(style & ES_NUMBER, 0);
    drop(field);
    popup.destroy();
}

#[test]
fn hidden_native_edit_handles_unicode_and_only_posts_explicit_non_ime_keys() {
    use super::window::Popup;
    use windows::Win32::UI::Controls::EM_GETLIMITTEXT;
    let mut popup = Popup::default();
    popup.create().unwrap();
    let editor = Editor::new(popup.hwnd, "写周报 📄", false).unwrap();
    assert_eq!(editor.text(), "写周报 📄");
    let field = editor.field;
    unsafe {
        assert!(!IsWindowVisible(editor.host).as_bool());
        assert_eq!(
            SendMessageW(field, EM_GETLIMITTEXT, None, None).0,
            LIMIT as isize
        );
        let key = |code: u16, repeat| {
            SendMessageW(
                field,
                WM_KEYDOWN,
                Some(WPARAM(code as usize)),
                Some(LPARAM(repeat)),
            );
        };
        let next = || {
            let mut event = MSG::default();
            PeekMessageW(&mut event, Some(popup.hwnd), SUBMIT, BLUR, PM_REMOVE)
                .as_bool()
                .then_some((event.message, event.wParam.0))
        };
        SendMessageW(field, WM_IME_STARTCOMPOSITION, None, None);
        key(VK_RETURN.0, 0);
        key(VK_ESCAPE.0, 0);
        SendMessageW(field, WM_IME_ENDCOMPOSITION, None, None);
        key(VK_RETURN.0, 1 << 30);
        assert_eq!(next(), None);
        key(VK_RETURN.0, 0);
        assert_eq!(next(), Some((SUBMIT, field.0 as usize)));
        key(VK_ESCAPE.0, 0);
        assert_eq!(next(), Some((CANCEL, field.0 as usize)));
        drop(editor);
        assert!(!IsWindow(Some(field)).as_bool());
    }
    popup.destroy();
}

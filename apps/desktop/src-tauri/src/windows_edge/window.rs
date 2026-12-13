use super::{
    dib::Dib,
    model::{px, Bounds, Point},
    paint::{Frame, Renderer, Scene},
    raster::{Canvas, MARGIN},
};
use crate::notch_display::Selection;
use tauri::AppHandle;
use windows::{
    core::w,
    Win32::{
        Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, POINT, WPARAM},
        Graphics::Gdi::{MonitorFromPoint, HMONITOR, MONITOR_DEFAULTTONEAREST},
        System::LibraryLoader::GetModuleHandleW,
        UI::{
            Input::KeyboardAndMouse::{
                GetAsyncKeyState, GetCapture, ReleaseCapture, SetCapture, VK_LBUTTON,
            },
            WindowsAndMessaging::*,
        },
    },
};

pub struct Screen {
    pub handle: HMONITOR,
    pub display: Selection,
    pub primary: bool,
    pub work: Bounds,
    pub scale: f64,
}

pub fn screens(app: &AppHandle) -> Vec<Screen> {
    let primary = app.primary_monitor().ok().flatten();
    app.available_monitors()
        .unwrap_or_default()
        .into_iter()
        .enumerate()
        .filter_map(|(index, monitor)| {
            let area = monitor.work_area();
            let work = Bounds {
                left: area.position.x,
                top: area.position.y,
                width: area.size.width as i32,
                height: area.size.height as i32,
            };
            if work.width <= 0 || work.height <= 0 {
                return None;
            }
            let name = monitor
                .name()
                .cloned()
                .unwrap_or_else(|| format!("Display {}", index + 1));
            Some(Screen {
                handle: at(Point(
                    work.left + work.width / 2,
                    work.top + work.height / 2,
                )),
                display: Selection {
                    id: name.clone(),
                    name,
                },
                primary: primary
                    .as_ref()
                    .is_some_and(|item| item.position() == monitor.position()),
                work,
                scale: monitor.scale_factor(),
            })
        })
        .collect()
}

pub fn at(point: Point) -> HMONITOR {
    unsafe {
        MonitorFromPoint(
            POINT {
                x: point.0,
                y: point.1,
            },
            MONITOR_DEFAULTTONEAREST,
        )
    }
}

pub fn pointer() -> Option<Point> {
    let mut point = POINT::default();
    unsafe { GetCursorPos(&mut point) }.ok()?;
    Some(Point(point.x, point.y))
}

pub fn message_pointer() -> Point {
    let position = unsafe { GetMessagePos() };
    Point(position as i16 as i32, (position >> 16) as i16 as i32)
}

pub fn left_pressed() -> bool {
    unsafe { GetAsyncKeyState(i32::from(VK_LBUTTON.0)) < 0 }
}

#[derive(Default)]
pub struct Popup {
    pub hwnd: HWND,
    pub frame: Option<Frame>,
    renderer: Renderer,
    shadow: HWND,
    shadow_bitmap: Option<Dib>,
    timer: u32,
}

const TIMER: usize = 1;

impl Popup {
    pub fn create(&mut self) -> windows::core::Result<()> {
        if !self.hwnd.is_invalid() {
            return Ok(());
        }
        unsafe {
            let instance = HINSTANCE(GetModuleHandleW(None)?.0);
            let class_name = w!("TodoCue.NativeEdge");
            RegisterClassW(&WNDCLASSW {
                style: CS_DBLCLKS,
                hInstance: instance,
                hCursor: LoadCursorW(None, IDC_HAND).unwrap_or_default(),
                lpfnWndProc: Some(procedure),
                lpszClassName: class_name,
                ..Default::default()
            });
            let style = WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_LAYERED | WS_EX_TOPMOST;
            self.hwnd = CreateWindowExW(
                style,
                class_name,
                w!("TodoCue"),
                WS_POPUP,
                0,
                0,
                1,
                1,
                None,
                None,
                Some(instance),
                None,
            )?;
            self.shadow = CreateWindowExW(
                style | WS_EX_TRANSPARENT,
                class_name,
                w!(""),
                WS_POPUP,
                0,
                0,
                1,
                1,
                None,
                None,
                Some(instance),
                None,
            )
            .unwrap_or_default();
        }
        Ok(())
    }

    pub fn capture(&self, enabled: bool) {
        unsafe {
            if enabled {
                let _ = SetCapture(self.hwnd);
            } else if GetCapture() == self.hwnd && !self.hwnd.is_invalid() {
                let _ = ReleaseCapture();
            }
        }
    }

    pub fn schedule(&mut self, interval: u32) {
        if self.hwnd.is_invalid() || self.timer == interval {
            return;
        }
        unsafe {
            if interval == 0 {
                let _ = KillTimer(Some(self.hwnd), TIMER);
            } else if SetTimer(Some(self.hwnd), TIMER, interval, None) == 0 {
                return;
            }
        }
        self.timer = interval;
    }

    pub fn hide(&mut self, interval: u32) {
        if self.frame.take().is_some() {
            unsafe {
                let _ = ShowWindow(self.hwnd, SW_HIDE);
                if !self.shadow.is_invalid() {
                    let _ = ShowWindow(self.shadow, SW_HIDE);
                }
            }
            self.renderer = Renderer::default();
            self.shadow_bitmap = None;
        }
        self.schedule(interval);
    }

    pub fn destroy(&mut self) {
        self.hide(0);
        for handle in [&mut self.hwnd, &mut self.shadow] {
            if !handle.is_invalid() {
                unsafe {
                    let _ = DestroyWindow(*handle);
                }
                *handle = HWND::default();
            }
        }
    }

    fn shade(&mut self, frame: Frame) -> bool {
        if self.shadow.is_invalid() {
            return false;
        }
        let bounds = frame.bounds;
        let margin = px(MARGIN, frame.scale);
        let width = bounds.width + 2 * margin;
        let height = bounds.height + 2 * margin;
        let reuse =
            self.shadow_bitmap.is_some() && self.frame.is_some_and(|old| old.same_shadow(frame));
        let Some(bitmap) = Dib::sized(&mut self.shadow_bitmap, width, height) else {
            return false;
        };
        if !reuse {
            Canvas::new(bitmap.pixels(), width, height, frame.scale)
                .shadow(frame.shape.radius, margin);
        }
        bitmap.present(self.shadow, bounds.left - margin, bounds.top - margin)
    }

    pub fn show(&mut self, frame: Frame, scene: Scene, dirty: bool) {
        if !dirty && self.frame == Some(frame) {
            return;
        }
        let bounds = frame.bounds;
        let refresh = dirty || !self.frame.is_some_and(|old| old.same_content(frame));
        let presented = self
            .renderer
            .render(frame, scene, refresh)
            .is_some_and(|bitmap| bitmap.present(self.hwnd, bounds.left, bounds.top));
        if !presented {
            self.hide(1000);
            return;
        }
        let flags = SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_NOMOVE | SWP_NOSIZE;
        if self.frame.is_none()
            && unsafe { SetWindowPos(self.hwnd, Some(HWND_TOPMOST), 0, 0, 0, 0, flags) }.is_err()
        {
            return;
        }
        if !self.shadow.is_invalid()
            && !self
                .frame
                .is_some_and(|old| old.bounds == bounds && old.same_shadow(frame))
        {
            let visible = self.shade(frame);
            unsafe {
                if !visible {
                    let _ = ShowWindow(self.shadow, SW_HIDE);
                } else if self.frame.is_none() || !IsWindowVisible(self.shadow).as_bool() {
                    let _ = SetWindowPos(self.shadow, Some(self.hwnd), 0, 0, 0, 0, flags);
                }
            }
        }
        self.frame = Some(frame);
    }
}

unsafe extern "system" fn procedure(
    hwnd: HWND,
    message: u32,
    word: WPARAM,
    param: LPARAM,
) -> LRESULT {
    match message {
        WM_MOUSEACTIVATE => return LRESULT(MA_NOACTIVATE as isize),
        WM_LBUTTONDBLCLK => return LRESULT(0),
        WM_ERASEBKGND => return LRESULT(1),
        WM_CLOSE => return LRESULT(0),
        WM_TIMER if word.0 != TIMER => {}
        WM_TIMER
        | WM_MOUSEMOVE
        | WM_LBUTTONDOWN
        | WM_LBUTTONUP
        | WM_RBUTTONUP
        | WM_CAPTURECHANGED
        | WM_CANCELMODE
        | WM_DISPLAYCHANGE
        | WM_SETTINGCHANGE
        | WM_DPICHANGED
        | WM_TIMECHANGE
        | WM_POWERBROADCAST
        | super::editor::SUBMIT
        | super::editor::CANCEL
        | super::editor::TAB
        | super::editor::CHANGE
        | super::editor::BLUR => {
            if !cfg!(test) && super::dispatch(hwnd, message, word.0) {
                return LRESULT(0);
            }
        }
        _ => {}
    }
    unsafe { DefWindowProcW(hwnd, message, word, param) }
}

#[test]
fn hidden_popup_tracks_free_positions_then_glides_to_a_rotated_dock() {
    use super::{
        model::{Grip, Mode},
        motion::{Landing, Shape},
    };
    use crate::notch_display::Placement;
    use windows::Win32::Foundation::RECT;

    let mut popup = Popup::default();
    popup.create().unwrap();
    let mut bitmap = None;
    let mut present = |bounds: Bounds| {
        let body = Dib::sized(&mut bitmap, bounds.width, bounds.height).unwrap();
        assert!(body.present(popup.hwnd, bounds.left, bounds.top));
        let mut actual = RECT::default();
        unsafe { GetWindowRect(popup.hwnd, &mut actual) }.unwrap();
        assert_eq!((actual.left, actual.top), (bounds.left, bounds.top));
        assert_eq!(actual.right - actual.left, bounds.width);
        assert_eq!(actual.bottom - actual.top, bounds.height);
    };
    let work = Bounds {
        left: 0,
        top: 0,
        width: 1000,
        height: 800,
    };
    let grip = Grip::new(Point(500, 24), Bounds::default(), Placement::Top, 1.);
    let pointer = Point(162, 320);
    for position in [Point(500, 24), Point(462, 380), Point(620, 256), pointer] {
        present(grip.floating(position, 1.));
    }
    let dock = grip.release(work, pointer, 1.);
    assert_eq!(dock.side, Placement::Left);
    let target = Shape::new(Mode::Bar, dock.side, 0, false);
    let destination = target.bounds(work, dock, 1.);
    let landing = Landing::new(
        grip.side,
        pointer,
        grip.floating(pointer, 1.),
        destination,
        0,
    );
    for tick in (0..320).step_by(16) {
        present(landing.frame(tick, target).unwrap().1);
    }
    present(destination);
    assert!(!unsafe { IsWindowVisible(popup.hwnd) }.as_bool());
    popup.destroy();
}

#[test]
fn hidden_layered_popup_accepts_alpha_without_activating_or_intercepting_shadow_clicks() {
    let mut popup = Popup::default();
    popup.create().unwrap();
    let mut bitmap = None;
    use super::model::{BAR_LENGTH, BAR_THICKNESS};
    let body = Dib::sized(&mut bitmap, BAR_LENGTH, BAR_THICKNESS).unwrap();
    Canvas::new(body.pixels(), BAR_LENGTH, BAR_THICKNESS, 1.).body(16.);
    let presented = body.present(popup.hwnd, 8, 8);
    let style = |handle| unsafe { GetWindowLongW(handle, GWL_EXSTYLE) as u32 };
    let main = style(popup.hwnd);
    let shadow = style(popup.shadow);
    let visible = unsafe { IsWindowVisible(popup.hwnd).as_bool() };
    let activation = unsafe { SendMessageW(popup.hwnd, WM_MOUSEACTIVATE, None, None) };
    popup.destroy();
    let required = (WS_EX_NOACTIVATE | WS_EX_LAYERED | WS_EX_TOOLWINDOW).0;
    assert!(presented && !visible);
    assert_eq!(activation.0, MA_NOACTIVATE as isize);
    assert_eq!(main & required, required);
    assert_eq!(shadow & required, required);
    assert_eq!(main & WS_EX_TRANSPARENT.0, 0);
    assert_ne!(shadow & WS_EX_TRANSPARENT.0, 0);
}

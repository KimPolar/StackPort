//! Temporarily present the main webview as a drop-down terminal. The renderer
//! owns the workspace and all close prompts, including requests from the tray.
use std::sync::Mutex;
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalRect, PhysicalSize, WebviewWindow,
};

type Area = PhysicalRect<i32, u32>;
type Size = PhysicalSize<u32>;

#[derive(Clone, Copy, Debug, PartialEq)]
struct Bounds {
    position: PhysicalPosition<i32>,
    inner: Size,
}

fn popup_bounds(work: Area, frame: Size, scale: f64, minimum: (f64, f64)) -> Option<Bounds> {
    if !scale.is_finite() || scale <= 0.0 {
        return None;
    }
    let px = |logical: f64| (logical * scale).round() as u32;
    // Tauri positions the outer frame but sizes its client area.
    let width = work.size.width.checked_sub(frame.width)?;
    let height = work.size.height.checked_sub(frame.height)?;
    if width < px(minimum.0) || height < px(minimum.1) || width == 0 || height == 0 {
        return None;
    }
    let inner = Size::new(
        (width - width / 6).min(px(1360.)).max(px(minimum.0)),
        (height - height / 3).min(px(800.)).max(px(minimum.1)),
    );
    let dx = (width - inner.width) / 2;
    let dy = (height - inner.height).min(px(12.));
    Some(Bounds {
        position: PhysicalPosition::new(
            work.position.x.checked_add(i32::try_from(dx).ok()?)?,
            work.position.y.checked_add(i32::try_from(dy).ok()?)?,
        ),
        inner,
    })
}

struct Workspace {
    bounds: Option<Bounds>,
    maximized: bool,
    pinned: bool,
}

impl Workspace {
    fn arrange(&mut self, window: &WebviewWindow) -> tauri::Result<()> {
        if window.is_fullscreen()? || window.is_minimized()? || !window.is_resizable()? {
            return Ok(());
        }
        let Some(monitor) = window.current_monitor()? else {
            return Ok(());
        };
        // Restore first so we save the user's normal window bounds, not the
        // maximized rectangle. They must survive a later manual unmaximize.
        self.maximized = window.is_maximized()?;
        if self.maximized {
            window.unmaximize()?;
        }
        let inner = window.inner_size()?;
        let outer = window.outer_size()?;
        let frame = Size::new(
            outer.width.saturating_sub(inner.width),
            outer.height.saturating_sub(inner.height),
        );
        let minimum = window
            .config()
            .app
            .windows
            .iter()
            .find(|config| config.label == window.label())
            .map(|config| {
                (
                    config.min_width.unwrap_or(1.),
                    config.min_height.unwrap_or(1.),
                )
            })
            .unwrap_or((900., 600.));
        let Some(popup) =
            popup_bounds(*monitor.work_area(), frame, monitor.scale_factor(), minimum)
        else {
            if self.maximized {
                window.maximize()?;
                self.maximized = false;
            }
            return Ok(());
        };
        self.bounds = Some(Bounds {
            position: window.outer_position()?,
            inner,
        });
        window.set_size(popup.inner)?;
        window.set_position(popup.position)
    }

    fn restore(&self, window: &WebviewWindow) -> tauri::Result<()> {
        window.set_always_on_top(self.pinned)?;
        if window.is_fullscreen()? {
            return Ok(());
        }
        if let Some(saved) = self.bounds {
            if window.is_maximized()? {
                window.unmaximize()?;
            }
            // A secondary monitor could have been unplugged while in the tray.
            let attached = window.available_monitors()?.iter().any(|monitor| {
                let area = monitor.work_area();
                let dx = i64::from(saved.position.x) - i64::from(area.position.x);
                let dy = i64::from(saved.position.y) - i64::from(area.position.y);
                dx < i64::from(area.size.width)
                    && dx + i64::from(saved.inner.width) > 0
                    && dy < i64::from(area.size.height)
                    && dy + i64::from(saved.inner.height) > 0
            });
            if attached {
                window.set_position(saved.position)?;
                window.set_size(saved.inner)?;
            } else {
                window.center()?;
            }
        }
        if self.maximized {
            window.maximize()?;
        }
        Ok(())
    }
}

#[derive(Default)]
struct QuickTerminal(Mutex<Option<Workspace>>);

pub fn setup(app: &tauri::App) {
    app.manage(QuickTerminal::default());
}

#[tauri::command]
pub async fn set_quick_terminal(
    window: WebviewWindow,
    active: bool,
    pinned: bool,
) -> Result<(), String> {
    let state = window.state::<QuickTerminal>();
    let mut saved = state.0.try_lock().map_err(|_| "창을 전환하는 중입니다.")?;
    if !active {
        if let Some(workspace) = saved.as_ref() {
            workspace
                .restore(&window)
                .map_err(|_| "작업 공간 창을 복원할 수 없습니다.")?;
            *saved = None;
        }
        return Ok(());
    }
    if saved.is_some() {
        return window
            .set_always_on_top(pinned)
            .map_err(|_| "항상 위 설정을 바꿀 수 없습니다.".into());
    }
    let mut workspace = Workspace {
        bounds: None,
        maximized: false,
        pinned: window
            .is_always_on_top()
            .map_err(|_| "창 상태를 읽을 수 없습니다.")?,
    };
    if workspace
        .arrange(&window)
        .and_then(|_| window.set_always_on_top(pinned))
        .is_err()
    {
        let _ = workspace.restore(&window);
        return Err("빠른 터미널 창을 열 수 없습니다.".into());
    }
    *saved = Some(workspace);
    Ok(())
}

fn shortcut_action(visible: bool, minimized: bool, focused: bool) -> &'static str {
    if !visible {
        "summon"
    } else if minimized || !focused {
        "open"
    } else {
        "toggle"
    }
}

fn foreground(window: &WebviewWindow) -> bool {
    // WebView2 can own keyboard focus in a child HWND while the top-level
    // window remains foreground. The global key should toggle in either case.
    #[cfg(windows)]
    if let Ok(handle) = window.hwnd() {
        // SAFETY: compare opaque HWND values without dereferencing them.
        return handle.0
            == unsafe { windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow() };
    }
    window.is_focused().unwrap_or(false)
}

pub fn request(app: &AppHandle, action: &str) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let visible = window.is_visible().unwrap_or(false);
    let minimized = window.is_minimized().unwrap_or(false);
    let action = if action == "toggle" {
        shortcut_action(visible, minimized, foreground(&window))
    } else {
        action
    };
    if !visible {
        let _ = window.show();
    }
    if minimized {
        let _ = window.unminimize();
    }
    let _ = window.set_focus();
    let _ = window.emit("quick-terminal-request", action);
}

#[cfg(windows)]
fn ensure_tray(app: &AppHandle) -> Result<(), String> {
    use tauri::menu::MenuBuilder;
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    const ID: &str = "stackport-quick-terminal";
    if app.tray_by_id(ID).is_some() {
        return Ok(());
    }
    let icon = app
        .default_window_icon()
        .ok_or("트레이 아이콘이 없습니다.")?;
    let menu = MenuBuilder::new(app)
        .text("quick-open", "빠른 터미널 열기")
        .text("quick-workspace", "작업 공간 열기")
        .separator()
        .text("quick-quit", "StackPort 종료")
        .build()
        .map_err(|_| "트레이 메뉴를 만들 수 없습니다.")?;
    TrayIconBuilder::with_id(ID)
        .icon(icon.clone())
        .tooltip("StackPort")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "quick-open" => request(app, "open"),
            "quick-workspace" => request(app, "workspace"),
            "quick-quit" => request(app, "quit"),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                request(tray.app_handle(), "open");
            }
        })
        .build(app)
        .map_err(|_| "시스템 트레이에 아이콘을 추가할 수 없습니다.")?;
    Ok(())
}

#[tauri::command]
pub async fn hide_quick_terminal(window: WebviewWindow) -> Result<(), String> {
    #[cfg(windows)]
    {
        let state = window.state::<QuickTerminal>();
        let saved = state.0.try_lock().map_err(|_| "창을 전환하는 중입니다.")?;
        if saved.is_none() {
            return Err("빠른 터미널을 먼저 여세요.".into());
        }
        // Never hide the only window unless a working restore action exists.
        ensure_tray(window.app_handle())?;
        window
            .hide()
            .map_err(|_| "창을 트레이로 숨길 수 없습니다.".into())
    }
    #[cfg(not(windows))]
    {
        let _ = window;
        Err("시스템 트레이는 Windows에서 지원합니다.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn area(x: i32, y: i32, width: u32, height: u32) -> Area {
        Area {
            position: PhysicalPosition::new(x, y),
            size: Size::new(width, height),
        }
    }

    #[test]
    fn popup_centers_the_outer_frame_inside_a_scaled_secondary_work_area() {
        let work = area(-2560, 52, 2560, 1388);
        let frame = Size::new(24, 60);
        let bounds = popup_bounds(work, frame, 1.5, (900., 600.)).unwrap();
        assert_eq!(bounds.position, PhysicalPosition::new(-2312, 70));
        assert_eq!(bounds.inner, Size::new(2040, 900));
    }

    #[test]
    fn small_work_areas_respect_minimum_client_size_and_caption() {
        let frame = Size::new(16, 39);
        let minimum = (900., 600.);
        let work = area(0, 0, 916, 639);
        let bounds = popup_bounds(work, frame, 1., minimum).unwrap();
        assert_eq!(bounds.position, PhysicalPosition::new(0, 0));
        assert_eq!(bounds.inner, Size::new(900, 600));
        assert!(popup_bounds(work, frame, 1.25, minimum).is_none());
        assert!(popup_bounds(work, frame, f64::NAN, minimum).is_none());
        assert!(popup_bounds(area(0, 0, 1, 1), frame, 1., minimum).is_none());
    }

    #[test]
    fn shortcut_distinguishes_tray_background_and_foreground() {
        assert_eq!(shortcut_action(false, false, false), "summon");
        assert_eq!(shortcut_action(true, true, true), "open");
        assert_eq!(shortcut_action(true, false, false), "open");
        assert_eq!(shortcut_action(true, false, true), "toggle");
    }
}

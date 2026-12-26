use tauri::{App, AppHandle};

#[cfg(windows)]
use tauri::Manager;

pub fn setup(app: &App) {
    #[cfg(windows)]
    app.manage(windows::Shortcut::default());
    #[cfg(not(windows))]
    let _ = app;
}

pub fn shutdown(app: &AppHandle) {
    #[cfg(windows)]
    if let Some(shortcut) = app.try_state::<windows::Shortcut>() {
        shortcut.shutdown();
    }
    #[cfg(not(windows))]
    let _ = app;
}

#[tauri::command]
pub async fn set_quick_shortcut(app: AppHandle, enabled: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        super::worker(move || app.state::<windows::Shortcut>().set(&app, enabled)).await
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        if enabled {
            return Err("시스템 단축키는 Windows에서 사용할 수 있습니다.".into());
        }
        Ok(())
    }
}

#[cfg(windows)]
mod windows {
    use std::{
        ptr::null_mut,
        sync::{mpsc, Arc, Mutex, Weak},
        thread::{self, JoinHandle},
    };
    use tauri::AppHandle;
    use windows_sys::Win32::{
        Foundation::{GetLastError, ERROR_HOTKEY_ALREADY_REGISTERED},
        System::Threading::GetCurrentThreadId,
        UI::{
            Input::KeyboardAndMouse::{
                RegisterHotKey, UnregisterHotKey, MOD_ALT, MOD_CONTROL, MOD_NOREPEAT, VK_T,
            },
            WindowsAndMessaging::{
                GetMessageW, PeekMessageW, PostThreadMessageW, MSG, PM_NOREMOVE, WM_HOTKEY, WM_QUIT,
            },
        },
    };

    const ID: i32 = 1;
    const FAILED: &str = "빠른 터미널 시스템 단축키를 등록하지 못했습니다.";

    #[derive(Default)]
    pub(super) struct Shortcut(Mutex<Registration>);

    #[derive(Default)]
    struct Registration {
        listener: Option<Listener>,
        closing: bool,
    }

    struct Listener {
        thread_id: u32,
        thread: JoinHandle<()>,
        // A queued toggle belongs only to the registration that generated it.
        active: Arc<()>,
    }

    impl Shortcut {
        pub(super) fn set(&self, app: &AppHandle, enabled: bool) -> Result<(), String> {
            let mut state = self.0.lock().map_err(|_| FAILED)?;
            if state.closing {
                return Err("StackPort를 종료하는 중입니다.".into());
            }
            if enabled {
                if state
                    .listener
                    .as_ref()
                    .is_none_or(|l| l.thread.is_finished())
                {
                    state.listener = Some(Listener::start(app.clone())?);
                }
            } else {
                state.stop()?;
            }
            Ok(())
        }

        pub(super) fn shutdown(&self) {
            let mut state = self.0.lock().unwrap_or_else(|err| err.into_inner());
            state.closing = true;
            let _ = state.stop();
        }
    }

    impl Registration {
        fn stop(&mut self) -> Result<(), String> {
            let Some(listener) = &self.listener else {
                return Ok(());
            };
            // SAFETY: the worker created its queue before publishing its thread ID.
            if !listener.thread.is_finished()
                && unsafe { PostThreadMessageW(listener.thread_id, WM_QUIT, 0, 0) } == 0
                && !listener.thread.is_finished()
            {
                return Err("시스템 단축키를 해제하지 못했습니다. 다시 시도하세요.".into());
            }
            if let Some(listener) = self.listener.take() {
                drop(listener.active);
                // The listener only queues callbacks. It never waits for the UI thread.
                let _ = listener.thread.join();
            }
            Ok(())
        }
    }

    impl Listener {
        fn start(app: AppHandle) -> Result<Self, String> {
            let active = Arc::new(());
            let token = Arc::downgrade(&active);
            let (ready, result) = mpsc::channel();
            let thread = thread::Builder::new()
                .name("quick-terminal-shortcut".into())
                .spawn(move || {
                    let mut message = MSG::default();
                    // SAFETY: a null HWND binds registration to this thread. PeekMessage
                    // creates its message queue before another thread can post WM_QUIT.
                    let registered = unsafe {
                        PeekMessageW(&mut message, null_mut(), 0, 0, PM_NOREMOVE);
                        RegisterHotKey(
                            null_mut(),
                            ID,
                            MOD_CONTROL | MOD_ALT | MOD_NOREPEAT,
                            VK_T.into(),
                        )
                    };
                    if registered == 0 {
                        // SAFETY: read this thread's error immediately after RegisterHotKey.
                        let error = registration_error(unsafe { GetLastError() });
                        let _ = ready.send(Err(error));
                        return;
                    }
                    // SAFETY: the ID is used only for this worker's message queue.
                    if ready.send(Ok(unsafe { GetCurrentThreadId() })).is_ok() {
                        listen(&app, token, &mut message);
                    }
                    // SAFETY: release on the registering thread, including on GetMessage failure.
                    unsafe { UnregisterHotKey(null_mut(), ID) };
                })
                .map_err(|_| FAILED)?;
            let thread_id = result.recv().map_err(|_| FAILED)??;
            Ok(Self {
                thread_id,
                thread,
                active,
            })
        }
    }

    fn registration_error(code: u32) -> &'static str {
        if code == ERROR_HOTKEY_ALREADY_REGISTERED {
            "Ctrl+Alt+T를 다른 앱이나 StackPort 창에서 이미 사용 중입니다."
        } else {
            FAILED
        }
    }

    fn listen(app: &AppHandle, token: Weak<()>, message: &mut MSG) {
        // SAFETY: writable MSG, no HWND filter. WM_QUIT returns zero.
        while unsafe { GetMessageW(message, null_mut(), 0, 0) } > 0 {
            if message.message == WM_HOTKEY && message.wParam == ID as usize {
                let app_handle = app.clone();
                let active = token.clone();
                if app
                    .run_on_main_thread(move || {
                        if active.upgrade().is_some() {
                            crate::quick_terminal::request(&app_handle, "toggle");
                        }
                    })
                    .is_err()
                {
                    break;
                }
            }
        }
    }
}

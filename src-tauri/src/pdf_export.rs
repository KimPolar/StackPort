use tauri::AppHandle;

#[derive(Clone, Copy)]
pub enum PdfPaper {
    Default,
    LandscapeA4,
}

#[cfg(windows)]
pub async fn render_pdf(app: AppHandle, html: String, paper: PdfPaper) -> Result<Vec<u8>, String> {
    use std::{
        os::windows::ffi::OsStrExt,
        sync::{Arc, Mutex},
        time::Duration,
    };
    use tauri::{webview::PageLoadEvent, WebviewUrl, WebviewWindowBuilder};
    use webview2_com::{
        Microsoft::Web::WebView2::Win32::{
            ICoreWebView2Environment6, ICoreWebView2_7, COREWEBVIEW2_PRINT_ORIENTATION_LANDSCAPE,
        },
        PrintToPdfCompletedHandler,
    };
    use windows_core::{Interface, PCWSTR};

    let folder = tempfile::Builder::new()
        .prefix("stackport-print-")
        .tempdir()
        .map_err(|error| format!("PDF 임시 폴더를 만들 수 없습니다. {error}"))?;
    let source = folder.path().join("document.html");
    let output = folder.path().join("document.pdf");
    std::fs::write(&source, html)
        .map_err(|error| format!("인쇄할 문서를 준비할 수 없습니다. {error}"))?;
    let url = tauri::Url::from_file_path(&source)
        .map_err(|_| "인쇄할 문서의 경로를 읽을 수 없습니다.")?;
    let expected = url.clone();
    let allowed = url.clone();
    let path: Vec<_> = output.as_os_str().encode_wide().chain([0]).collect();
    let (sender, result) = tokio::sync::oneshot::channel();
    let sender = Mutex::new(Some(sender));
    let window = WebviewWindowBuilder::new(
        &app,
        format!("print-{}", uuid::Uuid::new_v4()),
        WebviewUrl::External(url),
    )
    .visible(false)
    .skip_taskbar(true)
    .on_navigation(move |url| url == &allowed)
    .on_page_load(move |window, event| {
        if event.event() != PageLoadEvent::Finished || event.url() != &expected {
            return;
        }
        let Some(sender) = sender.lock().ok().and_then(|mut slot| slot.take()) else {
            return;
        };
        let finish = Arc::new(Mutex::new(Some(sender)));
        let for_webview = Arc::clone(&finish);
        let path = path.clone();
        if let Err(error) = window.with_webview(move |platform| {
            let in_callback = Arc::clone(&for_webview);
            let callback = PrintToPdfCompletedHandler::create(Box::new(move |result, printed| {
                let result = result.map_err(|error| error.to_string()).and_then(|()| {
                    if printed {
                        Ok(())
                    } else {
                        Err("WebView2가 PDF를 생성하지 못했습니다.".into())
                    }
                });
                if let Some(sender) = in_callback.lock().ok().and_then(|mut slot| slot.take()) {
                    let _ = sender.send(result);
                }
                Ok(())
            }));
            // Both the controller and WebView2 are accessed on their owning UI thread.
            let started = (|| unsafe {
                let printer = platform
                    .controller()
                    .CoreWebView2()?
                    .cast::<ICoreWebView2_7>()?;
                let settings = match paper {
                    PdfPaper::Default => None,
                    PdfPaper::LandscapeA4 => {
                        let settings = platform
                            .environment()
                            .cast::<ICoreWebView2Environment6>()?
                            .CreatePrintSettings()?;
                        settings.SetOrientation(COREWEBVIEW2_PRINT_ORIENTATION_LANDSCAPE)?;
                        settings.SetPageWidth(210.0 / 25.4)?;
                        settings.SetPageHeight(297.0 / 25.4)?;
                        Some(settings)
                    }
                };
                printer.PrintToPdf(PCWSTR(path.as_ptr()), settings.as_ref(), &callback)
            })();
            if let Err(error) = started {
                if let Some(sender) = for_webview.lock().ok().and_then(|mut slot| slot.take()) {
                    let _ = sender.send(Err(error.to_string()));
                }
            }
        }) {
            if let Some(sender) = finish.lock().ok().and_then(|mut slot| slot.take()) {
                let _ = sender.send(Err(error.to_string()));
            }
        }
    })
    .build()
    .map_err(|error| format!("PDF 렌더러를 열 수 없습니다. {error}"))?;
    let printed = tokio::time::timeout(Duration::from_secs(60), result).await;
    let _ = window.destroy();
    printed
        .map_err(|_| "PDF 생성 시간이 초과되었습니다.")?
        .map_err(|_| "PDF 렌더러가 닫혔습니다.")??;
    let data =
        std::fs::read(output).map_err(|error| format!("생성된 PDF를 읽을 수 없습니다. {error}"))?;
    if !data.starts_with(b"%PDF-") {
        return Err("생성된 파일이 PDF 형식이 아닙니다.".into());
    }
    Ok(data)
}

#[cfg(not(windows))]
pub async fn render_pdf(_: AppHandle, _: String, _: PdfPaper) -> Result<Vec<u8>, String> {
    Err("PDF 저장은 Windows에서 사용할 수 있습니다.".into())
}

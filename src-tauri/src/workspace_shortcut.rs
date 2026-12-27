use stackport::data_location::DataLocation;
use tauri::State;

#[tauri::command]
pub async fn save_workspace_shortcut(
    location: State<'_, DataLocation>,
    input: String,
) -> Result<bool, String> {
    #[cfg(windows)]
    {
        let arguments = shortcut::arguments(location.mode, &input)?;
        super::worker(move || {
            let Some(path) = rfd::FileDialog::new()
                .set_title("작업 공간 바로가기를 새 파일로 저장")
                .set_file_name("StackPort.lnk")
                .add_filter("Windows 바로가기", &["lnk"])
                .save_file()
            else {
                return Ok(false);
            };
            shortcut::save(&path, &arguments)?;
            Ok(true)
        })
        .await
    }
    #[cfg(not(windows))]
    {
        let _ = (location, input);
        Err("바로가기 파일은 Windows에서 만들 수 있습니다.".into())
    }
}

#[cfg(windows)]
mod shortcut {
    use crate::workspace_link::parse_link;
    use stackport::data_location::DataMode;
    use std::{
        io::{ErrorKind, Write},
        path::{Component, Path, Prefix},
    };
    use windows::{
        core::{Error, Interface, Result as ComResult, HSTRING},
        Win32::{
            Foundation::{E_FAIL, E_OUTOFMEMORY},
            Storage::FileSystem::GetDriveTypeW,
            System::Com::{
                CoCreateInstance, CoInitializeEx, CoUninitialize, IPersistStream,
                CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, STREAM_SEEK_END, STREAM_SEEK_SET,
            },
            UI::Shell::{IShellLinkW, SHCreateMemStream, ShellLink},
        },
    };

    pub(super) fn arguments(mode: DataMode, input: &str) -> Result<String, String> {
        // The native parser accepts only canonical UUIDs and fixed path segments.
        // The URI cannot introduce another argument or supply an executable.
        parse_link(input)?;
        match mode {
            DataMode::Standard => Ok(format!("--open {input}")),
            DataMode::Portable => Ok(format!("--portable --open {input}")),
            DataMode::Custom => Err(
                "사용자 지정 데이터 폴더는 바로가기에 저장할 수 없습니다. 이 작업 공간에서 링크 복사를 사용하세요."
                    .into(),
            ),
        }
    }

    fn local_path(path: &Path) -> bool {
        let Some(Component::Prefix(prefix)) = path.components().next() else {
            return false;
        };
        let (Prefix::Disk(letter) | Prefix::VerbatimDisk(letter)) = prefix.kind() else {
            return false;
        };
        if !path.is_absolute() {
            return false;
        }
        let root = HSTRING::from(format!("{}:\\", char::from(letter)));
        const DRIVE_REMOTE: u32 = 4;
        // SAFETY: root is a NUL-terminated, absolute drive root.
        unsafe { GetDriveTypeW(&root) != DRIVE_REMOTE }
    }

    fn with_shell_link<T>(use_link: impl FnOnce(&IShellLinkW) -> ComResult<T>) -> ComResult<T> {
        struct Apartment;
        impl Drop for Apartment {
            fn drop(&mut self) {
                // SAFETY: constructed after a successful CoInitializeEx on this thread.
                unsafe { CoUninitialize() };
            }
        }
        // SAFETY: all COM calls are synchronous on this worker. Both interfaces
        // are dropped before balancing the thread's COM initialization.
        unsafe {
            CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
            let _apartment = Apartment;
            let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
            use_link(&link)
        }
    }

    fn encode(executable: &Path, arguments: &str) -> ComResult<Vec<u8>> {
        // Keep the destination path out of IPersistFile::Save, which could
        // overwrite a file created after the save dialog returned.
        with_shell_link(|link| unsafe {
            link.SetPath(&HSTRING::from(executable))?;
            link.SetArguments(&HSTRING::from(arguments))?;
            let stream =
                SHCreateMemStream(None).ok_or_else(|| Error::from_hresult(E_OUTOFMEMORY))?;
            link.cast::<IPersistStream>()?.Save(&stream, true)?;
            let mut size = 0;
            stream.Seek(0, STREAM_SEEK_END, Some(&mut size))?;
            if !(1..=1024 * 1024).contains(&size) {
                return Err(E_FAIL.into());
            }
            stream.Seek(0, STREAM_SEEK_SET, None)?;
            let mut bytes = vec![0u8; size as usize];
            let mut read = 0;
            // SAFETY: the buffer has exactly size initialized bytes and stays
            // alive for the entire synchronous read.
            stream
                .Read(bytes.as_mut_ptr().cast(), size as u32, Some(&mut read))
                .ok()?;
            if read != size as u32 {
                return Err(E_FAIL.into());
            }
            Ok(bytes)
        })
    }

    pub(super) fn save(path: &Path, arguments: &str) -> Result<(), String> {
        if !local_path(path)
            || !path
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("lnk"))
            || path
                .file_name()
                .is_none_or(|name| name.as_encoded_bytes().contains(&b':'))
        {
            return Err("로컬 폴더에서 .lnk로 끝나는 새 파일 이름을 선택하세요.".into());
        }
        let parent = path.parent().ok_or("저장할 폴더를 확인하세요.")?;
        let executable = std::env::current_exe().map_err(|_| "앱 위치를 확인할 수 없습니다.")?;
        if !local_path(&executable) {
            return Err("로컬 드라이브에 있는 앱에서 바로가기를 만드세요.".into());
        }
        let bytes =
            encode(&executable, arguments).map_err(|_| "Windows 바로가기를 만들 수 없습니다.")?;
        let mut temp = tempfile::NamedTempFile::new_in(parent)
            .map_err(|_| "선택한 폴더의 쓰기 권한을 확인하세요.")?;
        temp.write_all(&bytes)
            .and_then(|()| temp.as_file().sync_all())
            .map_err(|_| "바로가기를 기록하지 못했습니다. 남은 공간을 확인하세요.")?;
        temp.persist_noclobber(path).map_err(|failure| {
            if failure.error.kind() == ErrorKind::AlreadyExists {
                "같은 이름의 파일이 있습니다. 새 파일 이름을 선택하세요."
            } else {
                "바로가기를 저장할 수 없습니다. 폴더와 파일 이름을 확인하세요."
            }
        })?;
        Ok(())
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::{ffi::OsString, fs, os::windows::ffi::OsStringExt, path::PathBuf};
        use windows::Win32::{
            System::Com::{IPersistFile, STGM_READ},
            UI::Shell::SLGP_RAWPATH,
        };

        const LINK: &str = "stackport://open/492ad915-c653-4314-b1ae-cc8e0e790d85/ssh/75805aab-f131-457e-937c-8d890864ea56";

        fn from_wide(buffer: &[u16]) -> OsString {
            OsString::from_wide(&buffer[..buffer.iter().position(|c| *c == 0).unwrap()])
        }

        #[test]
        fn shortcut_round_trip_reads_the_target_without_launching_it() {
            let dir = tempfile::tempdir().unwrap();
            for (mode, flags) in [
                (DataMode::Standard, "--open"),
                (DataMode::Portable, "--portable --open"),
            ] {
                let path = dir.path().join(format!("작업 공간 {mode:?}.lnk"));
                save(&path, &arguments(mode, LINK).unwrap()).unwrap();
                let (target, args) = with_shell_link(|link| unsafe {
                    link.cast::<IPersistFile>()?
                        .Load(&HSTRING::from(path.as_path()), STGM_READ)?;
                    let mut target = vec![0; 32768];
                    let mut args = vec![0; 1024];
                    link.GetPath(&mut target, std::ptr::null_mut(), SLGP_RAWPATH.0 as u32)?;
                    link.GetArguments(&mut args)?;
                    Ok((PathBuf::from(from_wide(&target)), from_wide(&args)))
                })
                .unwrap();
                assert_eq!(
                    target.canonicalize().unwrap(),
                    std::env::current_exe().unwrap().canonicalize().unwrap()
                );
                assert_eq!(args, OsString::from(format!("{flags} {LINK}")));
            }
        }

        #[test]
        fn rejects_ambiguous_links_and_preserves_existing_files() {
            assert!(arguments(DataMode::Custom, LINK).is_err());
            assert!(arguments(DataMode::Standard, &format!("{LINK} --portable")).is_err());
            let args = arguments(DataMode::Standard, LINK).unwrap();
            let dir = tempfile::tempdir().unwrap();
            for name in ["document.txt", "file.lnk.exe", "existing:stream.lnk"] {
                assert!(save(&dir.path().join(name), &args).is_err());
            }
            assert!(save(Path::new(r"\\server\share\shortcut.lnk"), &args).is_err());
            let path = dir.path().join("existing.LNK");
            fs::write(&path, b"keep").unwrap();
            assert!(save(&path, &args).is_err());
            assert_eq!(fs::read(path).unwrap(), b"keep");
            assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        }
    }
}

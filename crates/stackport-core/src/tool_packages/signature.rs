//! Inspect a local Windows executable without starting the candidate program.

use std::path::Path;

#[cfg(windows)]
use std::{
    fs::File,
    io::{Read, Seek, SeekFrom},
    mem::size_of,
    os::windows::{ffi::OsStrExt, fs::OpenOptionsExt, io::AsRawHandle},
    path::{Component, Prefix},
    ptr::null_mut,
};
#[cfg(windows)]
use windows_sys::{
    core::w,
    Win32::{
        Foundation::{
            CERT_E_REVOCATION_FAILURE, CERT_E_REVOKED, CRYPT_E_NO_REVOCATION_CHECK,
            CRYPT_E_REVOCATION_OFFLINE, CRYPT_E_REVOKED, INVALID_HANDLE_VALUE, TRUST_E_BAD_DIGEST,
            TRUST_E_NOSIGNATURE,
        },
        Security::WinTrust::{
            WinVerifyTrust, WINTRUST_ACTION_GENERIC_VERIFY_V2, WINTRUST_DATA, WINTRUST_DATA_0,
            WINTRUST_FILE_INFO, WTD_CACHE_ONLY_URL_RETRIEVAL, WTD_CHOICE_FILE, WTD_DISABLE_MD2_MD4,
            WTD_REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT, WTD_REVOKE_WHOLECHAIN, WTD_STATEACTION_CLOSE,
            WTD_STATEACTION_VERIFY, WTD_UICONTEXT_INSTALL, WTD_UI_NONE,
        },
        Storage::FileSystem::{
            GetDriveTypeW, GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW,
            FILE_SHARE_READ, VS_FFI_SIGNATURE, VS_FIXEDFILEINFO,
        },
        System::WindowsProgramming::{DRIVE_CDROM, DRIVE_FIXED, DRIVE_RAMDISK, DRIVE_REMOVABLE},
    },
};

#[cfg(windows)]
pub(super) fn local_name(path: &Path) -> Option<Vec<u16>> {
    let Component::Prefix(prefix) = path.components().next()? else {
        return None;
    };
    let (Prefix::Disk(letter) | Prefix::VerbatimDisk(letter)) = prefix.kind() else {
        return None;
    };
    let root = [letter as u16, b':' as u16, b'\\' as u16, 0];
    // SAFETY: root is a NUL-terminated drive root.
    if !path.is_absolute()
        || !matches!(
            unsafe { GetDriveTypeW(root.as_ptr()) },
            DRIVE_FIXED | DRIVE_REMOVABLE | DRIVE_RAMDISK | DRIVE_CDROM
        )
    {
        return None;
    }
    let mut name: Vec<_> = path.as_os_str().encode_wide().collect();
    if name.contains(&0) || name.iter().filter(|&&ch| ch == b':' as u16).count() != 1 {
        return None;
    }
    name.push(0);
    Some(name)
}

// Reject renamed non-PE files and DLLs before dispatching to a trust provider.
// The full signature and digest checks belong to Windows.
#[cfg(windows)]
fn executable_image(file: &mut File) -> std::io::Result<bool> {
    let mut dos = [0; 64];
    file.read_exact(&mut dos)?;
    if &dos[..2] != b"MZ" {
        return Ok(false);
    }
    let offset = u32::from_le_bytes(dos[60..64].try_into().unwrap());
    file.seek(SeekFrom::Start(offset.into()))?;
    let mut header = [0; 26];
    file.read_exact(&mut header)?;
    file.rewind()?;
    let flags = u16::from_le_bytes([header[22], header[23]]);
    let magic = u16::from_le_bytes([header[24], header[25]]);
    Ok(&header[..4] == b"PE\0\0"
        && flags & 0x0002 != 0 // IMAGE_FILE_EXECUTABLE_IMAGE
        && flags & 0x2000 == 0 // IMAGE_FILE_DLL
        && matches!(magic, 0x10b | 0x20b))
}

#[cfg(windows)]
pub(super) fn verify(path: &Path) -> crate::Result<()> {
    let name = local_name(path).ok_or("로컬 드라이브의 실행 파일을 선택하세요.")?;
    let mut file = File::options()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(path)
        .map_err(|_| "서명 검사에 사용할 실행 파일을 열 수 없습니다.")?;
    if !executable_image(&mut file).unwrap_or(false) {
        return Err("Windows 실행 파일(.exe) 형식이 아닙니다.".into());
    }
    let mut info = WINTRUST_FILE_INFO {
        cbStruct: size_of::<WINTRUST_FILE_INFO>() as u32,
        pcwszFilePath: name.as_ptr(),
        hFile: file.as_raw_handle(),
        pgKnownSubject: null_mut(),
    };
    let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    let mut trust = WINTRUST_DATA {
        cbStruct: size_of::<WINTRUST_DATA>() as u32,
        pPolicyCallbackData: null_mut(),
        pSIPClientData: null_mut(),
        dwUIChoice: WTD_UI_NONE,
        fdwRevocationChecks: WTD_REVOKE_WHOLECHAIN,
        dwUnionChoice: WTD_CHOICE_FILE,
        Anonymous: WINTRUST_DATA_0 { pFile: &mut info },
        dwStateAction: WTD_STATEACTION_VERIFY,
        hWVTStateData: null_mut(),
        pwszURLReference: null_mut(),
        dwProvFlags: WTD_CACHE_ONLY_URL_RETRIEVAL
            | WTD_REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT
            | WTD_DISABLE_MD2_MD4,
        dwUIContext: WTD_UICONTEXT_INSTALL,
        pSignatureSettings: null_mut(),
    };
    // SAFETY: the FILE union arm, open handle, and terminated name remain valid
    // through the matching CLOSE call, including on verification failure.
    let status = unsafe {
        let status = WinVerifyTrust(INVALID_HANDLE_VALUE, &mut action, (&raw mut trust).cast());
        trust.dwStateAction = WTD_STATEACTION_CLOSE;
        WinVerifyTrust(INVALID_HANDLE_VALUE, &mut action, (&raw mut trust).cast());
        status
    };
    // WinVerifyTrust returns a LONG. Only zero means verified.
    let reason = match status {
        0 => return Ok(()),
        TRUST_E_NOSIGNATURE => "실행 파일에 내장된 Authenticode 서명이 없습니다.",
        TRUST_E_BAD_DIGEST => "서명 이후 실행 파일의 내용이 변경되었습니다.",
        CERT_E_REVOKED | CRYPT_E_REVOKED => "서명 인증서가 폐기되었습니다.",
        CERT_E_REVOCATION_FAILURE | CRYPT_E_REVOCATION_OFFLINE | CRYPT_E_NO_REVOCATION_CHECK => {
            "로컬 캐시로 서명 인증서의 폐기 여부를 확인할 수 없습니다."
        }
        _ => "Windows에서 실행 파일의 서명을 신뢰할 수 없습니다.",
    };
    Err(format!("{reason} (0x{status:08X})"))
}

#[cfg(windows)]
pub(super) fn file_version(path: &Path) -> Option<String> {
    let name = local_name(path)?;
    // SAFETY: the path is NUL-terminated and the reserved parameter is optional.
    let size = unsafe { GetFileVersionInfoSizeW(name.as_ptr(), null_mut()) };
    if size == 0 || size > 1024 * 1024 {
        return None;
    }
    let mut data = vec![0u32; (size as usize).div_ceil(4)];
    let mut block = null_mut();
    let mut length = 0;
    // SAFETY: aligned storage holds at least size bytes, and both output
    // pointers remain valid. Querying the root returns the fixed binary record.
    unsafe {
        if GetFileVersionInfoW(name.as_ptr(), 0, size, data.as_mut_ptr().cast()) == 0
            || VerQueryValueW(data.as_ptr().cast(), w!("\\"), &mut block, &mut length) == 0
        {
            return None;
        }
    }
    let expected = size_of::<VS_FIXEDFILEINFO>();
    let start = (block as usize).checked_sub(data.as_ptr() as usize)?;
    if (length as usize) < expected || start.checked_add(expected)? > size as usize {
        return None;
    }
    // SAFETY: the complete fixed record lies inside the initialized buffer.
    let info = unsafe { block.cast::<VS_FIXEDFILEINFO>().read_unaligned() };
    if info.dwSignature != VS_FFI_SIGNATURE as u32 {
        return None;
    }
    let high = info.dwFileVersionMS;
    let low = info.dwFileVersionLS;
    let mut version = format!("{}.{}.{}", high >> 16, high & 0xffff, low >> 16);
    let revision = low & 0xffff;
    if revision != 0 {
        version.push_str(&format!("+{revision}"));
    }
    Some(version)
}

#[cfg(not(windows))]
pub(super) fn verify(_: &Path) -> crate::Result<()> {
    Err("실행 파일 서명 검사는 Windows에서만 지원합니다.".into())
}

#[cfg(not(windows))]
pub(super) fn file_version(_: &Path) -> Option<String> {
    None
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn only_local_file_paths_can_reach_windows() {
        for invalid in [
            r"relative.exe",
            r"\\server\share\test.exe",
            r"C:\test.exe:payload",
            "C:\\test.exe\0other",
        ] {
            assert!(local_name(Path::new(invalid)).is_none());
        }
    }

    #[test]
    fn rejected_files_are_never_treated_as_trusted_executables() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.exe");
        std::fs::write(&path, b"not a program").unwrap();
        assert!(verify(&path).is_err());
        assert!(file_version(&path).is_none());
        let mut bytes = [0u8; 128];
        bytes[..2].copy_from_slice(b"MZ");
        bytes[60] = 64;
        bytes[64..68].copy_from_slice(b"PE\0\0");
        bytes[86] = 2;
        bytes[88..90].copy_from_slice(&0x20bu16.to_le_bytes());
        std::fs::write(&path, bytes).unwrap();
        assert!(verify(&path).is_err());
        bytes[87] = 0x20;
        std::fs::write(&path, bytes).unwrap();
        assert!(verify(&path).unwrap_err().contains("형식"));
    }
}

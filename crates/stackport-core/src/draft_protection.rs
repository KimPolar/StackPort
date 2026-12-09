use crate::Result;
use zeroize::Zeroizing;

#[cfg(windows)]
pub(crate) fn protect(bytes: &[u8], encrypt: bool) -> Result<Zeroizing<Vec<u8>>> {
    use std::{ptr, slice};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{
            CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        },
    };
    use zeroize::Zeroize;

    let input = CRYPT_INTEGER_BLOB {
        cbData: bytes
            .len()
            .try_into()
            .map_err(|_| "편집 초안 복구 데이터가 너무 큽니다.")?,
        pbData: bytes.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: ptr::null_mut(),
    };
    // DPAPI allocates the output on success. Copy it before freeing its allocation.
    let success = unsafe {
        if encrypt {
            CryptProtectData(
                &input,
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                ptr::null_mut(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        }
    };
    if success == 0 || output.pbData.is_null() {
        return Err(if encrypt {
            "Windows 사용자 보호로 편집 초안을 암호화할 수 없습니다."
        } else {
            "현재 Windows 사용자로 저장된 편집 초안을 열 수 없습니다."
        }
        .into());
    }
    let output_bytes = unsafe { slice::from_raw_parts_mut(output.pbData, output.cbData as usize) };
    let result = Zeroizing::new(output_bytes.to_vec());
    output_bytes.zeroize();
    unsafe { LocalFree(output.pbData.cast()) };
    Ok(result)
}

#[cfg(not(windows))]
pub(crate) fn protect(_bytes: &[u8], _encrypt: bool) -> Result<Zeroizing<Vec<u8>>> {
    Err("이 환경에서는 편집 초안을 보호할 수 없습니다.".into())
}

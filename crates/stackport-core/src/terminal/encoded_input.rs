use super::INPUT_LIMIT;
use crate::Result;
use encoding_rs::{EncoderResult, EUC_KR, WINDOWS_1252};
use tokio::sync::mpsc::{error::TrySendError, Sender};

const MAX_UTF8_BYTES: usize = 1024 * 1024;
const TOO_LARGE: &str = "터미널 입력은 한 번에 UTF-8 기준 1MiB까지 보낼 수 있습니다.";
const LOSSY: &str = "선택한 인코딩으로 표현할 수 없는 문자가 있어 입력을 보내지 않았습니다.";

pub(super) fn encode(text: &str, encoding: &str) -> Result<Vec<u8>> {
    if text.len() > MAX_UTF8_BYTES {
        return Err(TOO_LARGE.into());
    }
    let codec = match encoding {
        "windows-949" => EUC_KR,
        "windows-1252" => WINDOWS_1252,
        _ => return Err("지원하지 않는 터미널 입력 인코딩입니다.".into()),
    };
    let mut encoder = codec.new_encoder();
    let capacity = encoder
        .max_buffer_length_from_utf8_without_replacement(text.len())
        .ok_or(TOO_LARGE)?;
    let mut bytes = Vec::with_capacity(capacity);
    let (result, read) =
        encoder.encode_from_utf8_to_vec_without_replacement(text, &mut bytes, true);
    if !matches!(result, EncoderResult::InputEmpty)
        || read != text.len()
        || codec
            .decode_without_bom_handling_and_without_replacement(&bytes)
            .as_deref()
            != Some(text)
    {
        return Err(LOSSY.into());
    }
    Ok(bytes)
}

pub(super) fn send(input: &Sender<Vec<u8>>, text: &str, encoding: &str) -> Result<()> {
    // Validate the entire paste and reserve all slots before enqueuing its first byte.
    let bytes = encode(text, encoding)?;
    let chunks = bytes.chunks(INPUT_LIMIT);
    let permits = input
        .try_reserve_many(chunks.len())
        .map_err(|error| match error {
            TrySendError::Full(_) => {
                "원격 터미널 입력 대기열이 가득 찼습니다. 잠시 뒤 다시 시도하세요."
            }
            TrySendError::Closed(_) => "이미 종료된 터미널입니다.",
        })?;
    for (permit, chunk) in permits.zip(chunks) {
        permit.send(chunk.to_vec());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::terminal::{Session, TerminalManager};
    use std::sync::{Arc, Mutex};
    use tokio::sync::mpsc;

    #[test]
    fn encodes_korean_extension_and_preserves_terminal_controls() {
        let text = "\x1b[200~한글갂\t\r\n\x1b[201~\x03\0";
        assert_eq!(
            encode(text, "windows-949").unwrap(),
            b"\x1b[200~\xc7\xd1\xb1\xdb\x81\x41\t\r\n\x1b[201~\x03\0"
        );
    }

    #[test]
    fn encodes_western_bytes_without_normalizing_text() {
        assert_eq!(
            encode("café € “ok”\r", "windows-1252").unwrap(),
            b"caf\xe9 \x80 \x93ok\x94\r"
        );
        for text in ["cafe\u{301}", "한글", "\u{2212}", "\u{fffd}"] {
            assert_eq!(encode(text, "windows-1252").unwrap_err(), LOSSY);
        }
        for encoding in ["utf-8", "euc-kr", "windows-1251", ""] {
            assert!(encode("ascii", encoding).is_err());
        }
    }

    #[test]
    fn broadcast_preflight_uses_the_same_lossless_codec_as_the_writer() {
        for encoding in ["windows-949", "windows-1252", "unknown"] {
            for text in ["echo hello\r", "echo 한글", "echo café", "echo 📁"] {
                assert_eq!(
                    TerminalManager::can_encode_input(text, encoding),
                    encode(text, encoding).is_ok()
                );
            }
        }
    }

    #[test]
    fn invalid_suffix_never_enqueues_a_valid_prefix_or_echoes_input() {
        let (input, mut output) = mpsc::channel(4);
        let text = format!("{}\rPRIVATE_INPUT📁", "x".repeat(INPUT_LIMIT));
        for encoding in ["windows-949", "windows-1252"] {
            assert_eq!(send(&input, &text, encoding).unwrap_err(), LOSSY);
            assert!(output.try_recv().is_err());
        }
    }

    #[test]
    fn bounds_utf8_bytes_before_conversion_and_chunks_at_the_binary_limit() {
        let (input, mut output) = mpsc::channel(MAX_UTF8_BYTES / INPUT_LIMIT);
        let text = "x".repeat(MAX_UTF8_BYTES);
        send(&input, &text, "windows-949").unwrap();
        for chunk in text.as_bytes().chunks(INPUT_LIMIT) {
            assert_eq!(output.try_recv().unwrap(), chunk);
        }
        let multibyte = "é".repeat(MAX_UTF8_BYTES / 2);
        assert_eq!(
            encode(&multibyte, "windows-1252").unwrap().len(),
            MAX_UTF8_BYTES / 2
        );
        assert_eq!(
            send(&input, &(multibyte + "x"), "windows-1252").unwrap_err(),
            TOO_LARGE
        );
        send(&input, "", "windows-949").unwrap();
        assert!(output.try_recv().is_err());
    }

    #[test]
    fn reserves_all_chunks_or_none_and_preserves_split_multibyte_bytes() {
        let (input, mut output) = mpsc::channel(2);
        let text = "x".repeat(INPUT_LIMIT - 1) + "한";
        input.try_send(vec![1]).unwrap();
        assert!(send(&input, &text, "windows-949")
            .unwrap_err()
            .contains("대기열"));
        assert_eq!(output.try_recv().unwrap(), [1]);
        assert!(output.try_recv().is_err());
        send(&input, &text, "windows-949").unwrap();
        let first = output.try_recv().unwrap();
        assert_eq!(first.len(), INPUT_LIMIT);
        assert_eq!(first.last(), Some(&0xc7));
        assert_eq!(output.try_recv().unwrap(), [0xd1]);
        drop(output);
        assert!(send(&input, "x", "windows-1252")
            .unwrap_err()
            .contains("종료"));
    }

    #[test]
    fn rejects_pty_sessions_even_when_the_binary_writer_is_open() {
        let manager = TerminalManager::default();
        let session = Arc::new(Session {
            closing: Default::default(),
            state: Default::default(),
            receiver: Mutex::new(None),
            writer: Mutex::new(Some(Box::new(std::io::sink()))),
            master: Mutex::new(None),
            job: Mutex::new(None),
            known_hosts: Mutex::new(None),
            remote: Mutex::new(None),
        });
        manager
            .sessions
            .lock()
            .unwrap()
            .insert("pty".into(), session);
        manager.write("pty", b"abc").unwrap();
        assert!(manager
            .write_encoded("pty", "abc", "windows-949")
            .unwrap_err()
            .contains("SSH"));
    }
}

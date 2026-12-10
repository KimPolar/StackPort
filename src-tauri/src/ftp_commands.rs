use stackport_core::{
    ftp::{
        FtpConnectInput, FtpDownload, FtpManager, FtpMutation, FtpOpened, FtpTransferReport,
        FtpUpload,
    },
    BrowseDirectory, SftpTransferProgress,
};
use tauri::{ipc::Channel, State};

#[tauri::command]
pub async fn open_ftp(
    ftp: State<'_, FtpManager>,
    input: FtpConnectInput,
) -> Result<FtpOpened, String> {
    ftp.open(input).await
}

#[tauri::command]
pub async fn list_ftp_directory(
    ftp: State<'_, FtpManager>,
    id: String,
    path: String,
) -> Result<BrowseDirectory, String> {
    ftp.list(&id, &path).await
}

#[tauri::command]
pub async fn ftp_mutation_folder(
    ftp: State<'_, FtpManager>,
    id: String,
    path: String,
) -> Result<BrowseDirectory, String> {
    ftp.mutation_folder(&id, &path).await
}

#[tauri::command]
pub async fn mutate_ftp_entry(
    ftp: State<'_, FtpManager>,
    id: String,
    input: FtpMutation,
) -> Result<String, String> {
    ftp.mutate(&id, input).await
}

#[tauri::command]
pub async fn download_ftp_file(
    ftp: State<'_, FtpManager>,
    id: String,
    input: FtpDownload,
    progress: Channel<SftpTransferProgress>,
) -> Result<FtpTransferReport, String> {
    ftp.download(&id, input, |update| {
        let _ = progress.send(update);
    })
    .await
}

#[tauri::command]
pub async fn upload_ftp_file(
    ftp: State<'_, FtpManager>,
    id: String,
    input: FtpUpload,
    progress: Channel<SftpTransferProgress>,
) -> Result<FtpTransferReport, String> {
    ftp.upload(&id, input, |update| {
        let _ = progress.send(update);
    })
    .await
}

#[tauri::command]
pub fn cancel_ftp_transfer(ftp: State<'_, FtpManager>, id: String, transfer_id: String) -> bool {
    ftp.cancel_transfer(&id, &transfer_id)
}

#[tauri::command]
pub async fn ftp_queue_connected(ftp: State<'_, FtpManager>, id: String) -> Result<bool, String> {
    ftp.queue_connected(&id).await
}

#[tauri::command]
pub fn begin_ftp_download_queue(ftp: State<'_, FtpManager>) -> Result<String, String> {
    ftp.begin_download_queue()
}

#[tauri::command]
pub fn close_ftp_download_queue(ftp: State<'_, FtpManager>, id: String) {
    ftp.close_download_queue(&id);
}

#[tauri::command]
pub fn close_ftp(ftp: State<'_, FtpManager>, id: String) {
    ftp.close(&id);
}

#[tauri::command]
pub async fn choose_ftp_ca_file() -> Result<Option<String>, String> {
    super::worker(|| {
        Ok(rfd::FileDialog::new()
            .set_title("FTPS 신뢰 CA 인증서 선택")
            .add_filter("CA 인증서", &["pem", "crt", "cer", "der"])
            .pick_file()
            .map(|path| path.to_string_lossy().into_owned()))
    })
    .await
}

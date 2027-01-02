//! Music cloud drive IPC commands (M3): listing, delete, catalog match,
//! serial upload queue (enqueue / list / cancel / retry) and the native audio
//! file picker used by the desktop "上传本地音频" button.

use std::sync::Arc;

use tauri::State;

use crate::api::cloud::CloudUploadManager;
use crate::api::models::{CloudMatchResult, CloudPage, CloudUploadTask};
use crate::state::AppState;

fn require_uid(state: &AppState) -> Result<u64, String> {
    if !state.api.is_logged_in() {
        return Err("未登录，无法访问音乐云盘".to_string());
    }
    state
        .api
        .user_id()
        .ok_or_else(|| "缺少用户信息，请重新扫码登录".to_string())
}

#[tauri::command]
pub async fn cloud_list(
    state: State<'_, AppState>,
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<CloudPage, String> {
    require_uid(&state)?;
    let limit = limit.unwrap_or(crate::api::cloud::CLOUD_PAGE_LIMIT);
    let offset = offset.unwrap_or(0);
    crate::api::cloud::user_cloud(&state.api, limit, offset).await
}

#[tauri::command]
pub async fn cloud_delete(state: State<'_, AppState>, song_id: u64) -> Result<bool, String> {
    require_uid(&state)?;
    crate::api::cloud::cloud_delete(&state.api, song_id).await
}

#[tauri::command]
pub async fn cloud_match(
    state: State<'_, AppState>,
    cloud_song_id: u64,
    target_song_id: u64,
) -> Result<CloudMatchResult, String> {
    let uid = require_uid(&state)?;
    crate::api::cloud::cloud_match(&state.api, uid, cloud_song_id, target_song_id).await
}

/// Clear the catalog match of a cloud track (`adjustSongId = 0`).
///
/// This is not `cloud_match` with a zero target — that one refuses
/// `target_song_id == 0`. The API layer writes the same endpoint with the adjust
/// id pinned to 0 and then re-reads the cloud list to confirm
/// `matched_song_id` is back to 0, so the result is never a silent success.
/// After a successful cancel, playing the track may fall back to the raw cloud
/// file (or stop working) until it is matched again.
#[tauri::command]
pub async fn cloud_unmatch(state: State<'_, AppState>, cloud_song_id: u64) -> Result<(), String> {
    let uid = require_uid(&state)?;
    crate::api::cloud::cloud_unmatch(&state.api, uid, cloud_song_id).await
}

#[tauri::command]
pub fn cloud_upload_enqueue(
    manager: State<'_, Arc<CloudUploadManager>>,
    paths: Vec<String>,
) -> Result<Vec<CloudUploadTask>, String> {
    if !manager.is_logged_in() {
        return Err("未登录，无法上传到音乐云盘".to_string());
    }
    let paths: Vec<String> = paths
        .into_iter()
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty())
        .collect();
    if paths.is_empty() {
        return Ok(manager.snapshot());
    }
    Ok(manager.enqueue(&paths, crate::api::cloud::now_ms()))
}

#[tauri::command]
pub fn cloud_upload_list(manager: State<'_, Arc<CloudUploadManager>>) -> Vec<CloudUploadTask> {
    manager.snapshot()
}

#[tauri::command]
pub fn cloud_upload_cancel(
    manager: State<'_, Arc<CloudUploadManager>>,
    task_id: String,
) -> Vec<CloudUploadTask> {
    manager.cancel(&task_id, crate::api::cloud::now_ms())
}

#[tauri::command]
pub fn cloud_upload_retry(
    manager: State<'_, Arc<CloudUploadManager>>,
    task_id: String,
) -> Vec<CloudUploadTask> {
    manager.retry(&task_id, crate::api::cloud::now_ms())
}

/// Parse the double-NUL-terminated buffer filled by `GetOpenFileNameW` in
/// multi-select explorer mode: either `<full path>\0\0` or
/// `<dir>\0<name1>\0<name2>\0\0`.
pub fn parse_open_file_buffer(buf: &[u16]) -> Vec<String> {
    let mut fields: Vec<String> = Vec::new();
    let mut start = 0usize;
    for (i, unit) in buf.iter().enumerate() {
        if *unit == 0 {
            if i == start {
                break;
            }
            fields.push(String::from_utf16_lossy(&buf[start..i]));
            start = i + 1;
        }
    }
    match fields.len() {
        0 => Vec::new(),
        1 => vec![fields.remove(0)],
        _ => {
            let dir = fields.remove(0);
            let sep = if dir.ends_with('\\') || dir.ends_with('/') {
                String::new()
            } else {
                "\\".to_string()
            };
            fields
                .into_iter()
                .map(|name| {
                    if std::path::Path::new(&name).is_absolute() {
                        name
                    } else {
                        format!("{dir}{sep}{name}")
                    }
                })
                .collect()
        }
    }
}

/// Desktop native multi-select dialog restricted to common audio containers.
/// Returns absolute paths (empty when the user cancels).
#[tauri::command]
pub fn cloud_pick_audio_files() -> Vec<String> {
    #[cfg(windows)]
    {
        win_dialog::pick_audio_files()
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

#[cfg(windows)]
mod win_dialog {
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::UI::Controls::Dialogs::{
        GetOpenFileNameW, OFN_ALLOWMULTISELECT, OFN_EXPLORER, OFN_FILEMUSTEXIST, OFN_HIDEREADONLY,
        OFN_NOCHANGEDIR, OFN_PATHMUSTEXIST, OPENFILENAMEW,
    };

    pub fn pick_audio_files() -> Vec<String> {
        let filter: Vec<u16> =
            "音频文件 (*.mp3;*.flac;*.wav;*.m4a;*.aac;*.ogg;*.opus)\0*.mp3;*.flac;*.wav;*.m4a;*.aac;*.ogg;*.opus\0所有文件 (*.*)\0*.*\0\0"
                .encode_utf16()
                .collect();
        let title: Vec<u16> = "选择要上传到音乐云盘的音频\0".encode_utf16().collect();
        let mut buffer = vec![0u16; 65536];
        let mut ofn = OPENFILENAMEW {
            lStructSize: std::mem::size_of::<OPENFILENAMEW>() as u32,
            lpstrFilter: PCWSTR(filter.as_ptr()),
            lpstrFile: PWSTR(buffer.as_mut_ptr()),
            nMaxFile: buffer.len() as u32,
            lpstrTitle: PCWSTR(title.as_ptr()),
            Flags: OFN_EXPLORER
                | OFN_ALLOWMULTISELECT
                | OFN_FILEMUSTEXIST
                | OFN_PATHMUSTEXIST
                | OFN_NOCHANGEDIR
                | OFN_HIDEREADONLY,
            ..Default::default()
        };
        let picked = unsafe { GetOpenFileNameW(&mut ofn).as_bool() };
        if !picked {
            return Vec::new();
        }
        super::parse_open_file_buffer(&buffer)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    #[test]
    fn parses_single_selection_buffer() {
        let mut buf = wide(r"D:\Music\La Vaguelette.flac");
        buf.push(0);
        assert_eq!(parse_open_file_buffer(&buf), vec![r"D:\Music\La Vaguelette.flac"]);
    }

    #[test]
    fn parses_multi_selection_directory_plus_names() {
        let mut buf = Vec::new();
        buf.extend(wide(r"D:\Music\Fontaine"));
        buf.extend(wide("a.flac"));
        buf.extend(wide("b.mp3"));
        buf.push(0);
        // padding after the double-NUL must be ignored
        buf.extend(vec![0u16; 16]);
        assert_eq!(
            parse_open_file_buffer(&buf),
            vec![r"D:\Music\Fontaine\a.flac", r"D:\Music\Fontaine\b.mp3"]
        );
    }

    #[test]
    fn parses_trailing_separator_and_empty_buffer() {
        let mut buf = Vec::new();
        buf.extend(wide(r"D:\Music\"));
        buf.extend(wide("c.wav"));
        buf.push(0);
        assert_eq!(parse_open_file_buffer(&buf), vec![r"D:\Music\c.wav"]);
        assert!(parse_open_file_buffer(&[0u16; 8]).is_empty());
        assert!(parse_open_file_buffer(&[]).is_empty());
    }
}
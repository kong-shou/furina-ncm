//! Tauri command layer for read-only comments. Thin wrappers over `api::comment`.

use tauri::State;

use crate::api::models::{CommentPage, CommentResourceKind, CommentSort};
use crate::state::AppState;

/// Read one page of comments for a song / playlist / album.
/// Read-only: no login required, no write / like / delete operations.
#[tauri::command]
pub async fn comment_list(
    state: State<'_, AppState>,
    resource_kind: CommentResourceKind,
    resource_id: u64,
    sort: CommentSort,
    cursor: Option<String>,
    page: Option<u32>,
    limit: Option<u32>,
) -> Result<CommentPage, String> {
    crate::api::comment::comment_list(
        &state.api,
        resource_kind,
        resource_id,
        sort,
        cursor,
        page,
        limit,
    )
    .await
}

/// Read one page of floor replies under a parent comment.
#[tauri::command]
pub async fn comment_floor(
    state: State<'_, AppState>,
    resource_kind: CommentResourceKind,
    resource_id: u64,
    parent_comment_id: u64,
    cursor: Option<String>,
    page: Option<u32>,
    limit: Option<u32>,
) -> Result<CommentPage, String> {
    crate::api::comment::comment_floor(
        &state.api,
        resource_kind,
        resource_id,
        parent_comment_id,
        cursor,
        page,
        limit,
    )
    .await
}

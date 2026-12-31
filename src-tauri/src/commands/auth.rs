//! Authentication IPC commands: QR login + silent session restore.

use tauri::State;

use crate::api::auth;
use crate::api::models::{QrSession, QrStatus, UserProfile};
use crate::state::AppState;

#[tauri::command]
pub async fn auth_qr_create(state: State<'_, AppState>) -> Result<QrSession, String> {
    auth::qr_create(&state.api).await
}

#[tauri::command]
pub async fn auth_qr_check(state: State<'_, AppState>, key: String) -> Result<QrStatus, String> {
    let status = auth::qr_check(&state.api, &key).await?;
    if status.logged_in {
        if let Some(profile) = status.profile.as_ref() {
            let _ = state
                .db
                .set_config("profile", &serde_json::to_string(profile).unwrap_or_default());
        }
    }
    Ok(status)
}

fn cached_profile(state: &AppState) -> Option<UserProfile> {
    if let Some(p) = state.api.profile() {
        if p.user_id > 0 {
            return Some(p);
        }
    }
    state
        .db
        .get_config("profile")
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str::<UserProfile>(&raw).ok())
        .filter(|p| p.user_id > 0)
}

/// Silent session restore + live server validation on window open.
/// If `MUSIC_U` is present, validates against `/weapi/w/nuser/account/get`:
/// - Valid session refreshes the cached profile in both DPAPI session file & SQLite.
/// - ONLY explicitly expired/revoked session (`code=301`) clears local cookies.
/// - Transient network errors, risk-control codes, or empty responses preserve the
///   logged-in session and fall back to the cached profile so rebuilds/restarts never drop login.
#[tauri::command]
pub async fn auth_profile(state: State<'_, AppState>) -> Result<Option<UserProfile>, String> {
    if !state.api.is_logged_in() {
        return Ok(None);
    }
    match auth::fetch_account(&state.api).await {
        Ok(profile) if profile.user_id > 0 => {
            state.api.set_profile(Some(profile.clone()));
            let _ = state
                .db
                .set_config("profile", &serde_json::to_string(&profile).unwrap_or_default());
            Ok(Some(profile))
        }
        Ok(_) => {
            eprintln!("[auth] account refresh returned user_id=0; keeping persisted session & cached profile");
            Ok(cached_profile(&state))
        }
        Err(err) => {
            if err.contains("code=301") {
                eprintln!("[auth] persisted session explicitly expired on server ({err}); clearing session");
                auth::logout(&state.api);
                Ok(None)
            } else {
                eprintln!("[auth] transient profile refresh failed ({err}); preserving persisted session");
                Ok(cached_profile(&state))
            }
        }
    }
}

#[tauri::command]
pub fn auth_logout(state: State<'_, AppState>) -> bool {
    auth::logout(&state.api);
    true
}
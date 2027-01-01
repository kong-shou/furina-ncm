//! NetEase Cloud Music HTTP session layer.
//!
//! Responsibilities:
//! - realistic desktop client headers
//! - encrypted-at-rest cookie persistence + silent restore on startup
//! - serialized request rate-limiting (never batch-hammer the API concurrently)

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::RwLock;
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use rand::RngCore;
use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, ACCEPT_LANGUAGE, COOKIE, REFERER, SET_COOKIE, USER_AGENT};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::api::crypto::{self, EapiPayload, LinuxApiPayload, WeapiPayload};
use crate::api::models::UserProfile;

const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 Edg/124.0.0.0";
/// App-style UA used by the comment eapi transport (`post_eapi_app`).
const APP_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/104.0.0.0 Safari/537.36 NeteaseMusicDesktop/3.0.0.202806";
const SESSION_FILE: &str = "session.enc";
const COOKIE_SALT: &[u8] = b"FurinaNCM::cookie-v1";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Session {
    cookies: BTreeMap<String, String>,
    profile: Option<UserProfile>,
}

pub struct ApiClient {
    http: Client,
    session: RwLock<Session>,
    cookie_path: PathBuf,
    rate_gate: tokio::sync::Mutex<Instant>,
    min_interval: Duration,
    /// Random device id generated once per client instance for eapi `header.deviceId`.
    device_id: String,
}

impl ApiClient {
    pub fn new(data_dir: &Path) -> Self {
        let cookie_path = data_dir.join(SESSION_FILE);
        let session = load_session(&cookie_path).unwrap_or_default();
        if session.profile.is_some() || !session.cookies.is_empty() {
            eprintln!(
                "[api] restored session: cookies={} logged_in={}",
                session.cookies.len(),
                session
                    .cookies
                    .get("MUSIC_U")
                    .map(|v| !v.is_empty())
                    .unwrap_or(false)
            );
        }

        let mut default_headers = HeaderMap::new();
        default_headers.insert(USER_AGENT, HeaderValue::from_static(UA));
        default_headers.insert(
            REFERER,
            HeaderValue::from_static("https://music.163.com/"),
        );
        default_headers.insert(
            "Origin",
            HeaderValue::from_static("https://music.163.com"),
        );
        default_headers.insert(ACCEPT, HeaderValue::from_static("*/*"));
        default_headers.insert(
            ACCEPT_LANGUAGE,
            HeaderValue::from_static("zh-CN,zh;q=0.9,en;q=0.8"),
        );

        let http = Client::builder()
            .default_headers(default_headers)
            .timeout(Duration::from_secs(15))
            .connect_timeout(Duration::from_secs(8))
            .build()
            .unwrap_or_else(|_| Client::new());

        Self {
            http,
            session: RwLock::new(session),
            cookie_path,
            rate_gate: tokio::sync::Mutex::new(Instant::now() - Duration::from_secs(2)),
            min_interval: Duration::from_millis(320),
            device_id: random_hex(16),
        }
    }

    pub fn is_logged_in(&self) -> bool {
        self.session
            .read()
            .map(|s| s.cookies.get("MUSIC_U").map(|v| !v.is_empty()).unwrap_or(false))
            .unwrap_or(false)
    }

    pub fn profile(&self) -> Option<UserProfile> {
        self.session.read().ok().and_then(|s| s.profile.clone())
    }

    pub fn user_id(&self) -> Option<u64> {
        self.session
            .read()
            .ok()
            .and_then(|s| s.profile.as_ref().map(|p| p.user_id))
    }

    pub fn set_profile(&self, profile: Option<UserProfile>) {
        // Keep the process-wide membership tier in sync with the active profile
        // (including profiles restored from the encrypted session cache).
        match &profile {
            Some(p) => crate::api::models::set_account_membership(p.vip_type, p.red_vip_level),
            None => crate::api::models::set_account_membership(0, 0),
        }
        if let Ok(mut s) = self.session.write() {
            s.profile = profile;
            let snapshot = s.clone();
            let _ = save_session(&self.cookie_path, &snapshot);
        }
    }

    pub fn set_cookies(&self, pairs: &[(&str, &str)]) {
        if let Ok(mut s) = self.session.write() {
            for (name, value) in pairs {
                s.cookies.insert((*name).to_string(), (*value).to_string());
            }
            let snapshot = s.clone();
            let _ = save_session(&self.cookie_path, &snapshot);
        }
    }

    pub fn clear_session(&self) {
        crate::api::models::set_account_membership(0, 0);
        if let Ok(mut s) = self.session.write() {
            s.cookies.clear();
            s.profile = None;
        }
        let _ = std::fs::remove_file(&self.cookie_path);
    }

    pub fn cookie_header(&self) -> String {
        let mut merged: BTreeMap<String, String> = BTreeMap::new();
        merged.insert("os".to_string(), "pc".to_string());
        merged.insert("appver".to_string(), "8.10.40".to_string());
        merged.insert("__remember_me".to_string(), "true".to_string());
        if let Ok(s) = self.session.read() {
            for (k, v) in &s.cookies {
                if !v.is_empty() {
                    merged.insert(k.clone(), v.clone());
                }
            }
        }
        merged
            .into_iter()
            .map(|(k, v)| format!("{k}={v}"))
            .collect::<Vec<_>>()
            .join("; ")
    }

    fn merge_set_cookie(&self, headers: &reqwest::header::HeaderMap) {
        let mut changed = false;
        let mut should_persist = false;
        if let Ok(mut s) = self.session.write() {
            for value in headers.get_all(SET_COOKIE).iter() {
                let Ok(text) = value.to_str() else { continue };
                // A single SET-COOKIE header is one cookie; Expires may contain commas.
                let first = text.split(';').next().unwrap_or("").trim();
                if let Some((name, val)) = first.split_once('=') {
                    let name = name.trim();
                    let val = val.trim();
                    let expired = text.to_ascii_lowercase().contains("max-age=0")
                        || text.to_ascii_lowercase().contains("expires=thu, 01 jan 1970");
                    if name.is_empty() {
                        continue;
                    }
                    if expired || val.is_empty() {
                        // Never let an incidental Set-Cookie header wipe an active MUSIC_U session;
                        // only explicit logout or confirmed server 301 clears MUSIC_U.
                        if !name.eq_ignore_ascii_case("MUSIC_U") && s.cookies.remove(name).is_some()
                        {
                            changed = true;
                        }
                    } else if s.cookies.get(name).map(|v| v.as_str()) != Some(val) {
                        s.cookies.insert(name.to_string(), val.to_string());
                        changed = true;
                    }
                }
            }
            if changed {
                should_persist = s
                    .cookies
                    .get("MUSIC_U")
                    .map(|v| !v.is_empty())
                    .unwrap_or(false)
                    || s.profile.is_some();
            }
            if changed && should_persist {
                let snapshot = s.clone();
                drop(s);
                let _ = save_session(&self.cookie_path, &snapshot);
            }
        }
    }

    /// Serialize the start of every network request and keep a minimum spacing.
    async fn wait_rate_gate(&self) {
        let mut last = self.rate_gate.lock().await;
        let now = Instant::now();
        let next_allowed = *last + self.min_interval;
        if next_allowed > now {
            tokio::time::sleep(next_allowed - now).await;
        }
        *last = Instant::now();
    }

    fn weapi_params(&self, mut params: Value) -> Value {
        let csrf = self
            .session
            .read()
            .ok()
            .and_then(|s| s.cookies.get("__csrf").cloned())
            .unwrap_or_default();
        if let Some(obj) = params.as_object_mut() {
            obj.entry("csrf_token").or_insert(json!(csrf));
        }
        params
    }

    pub async fn post_weapi(&self, url: &str, params: Value) -> Result<Value, String> {
        self.wait_rate_gate().await;
        let csrf = self
            .session
            .read()
            .ok()
            .and_then(|s| s.cookies.get("__csrf").cloned())
            .unwrap_or_default();
        let payload: WeapiPayload = crypto::weapi_encrypt(&self.weapi_params(params));
        let base_target = if url.starts_with("http") {
            url.to_string()
        } else {
            format!("https://music.163.com{url}")
        };
        let target = if base_target.contains("csrf_token=") {
            base_target
        } else if base_target.contains('?') {
            format!("{base_target}&csrf_token={csrf}")
        } else {
            format!("{base_target}?csrf_token={csrf}")
        };
        let cookie = self.cookie_header();
        let response = self
            .http
            .post(&target)
            .header(COOKIE, cookie)
            .form(&[("params", payload.params.as_str()), ("encSecKey", payload.enc_sec_key.as_str())])
            .send()
            .await
            .map_err(|e| format!("network error: {e}"))?;
        self.merge_set_cookie(response.headers());
        let status = response.status();
        let text = response.text().await.map_err(|e| format!("read body: {e}"))?;
        if !status.is_success() {
            return Err(format!("http {}: {}", status.as_u16(), truncate(&text, 160)));
        }
        serde_json::from_str(&text).map_err(|e| format!("invalid json: {e}"))
    }

    pub async fn post_eapi(&self, url: &str, params: Value) -> Result<Value, String> {
        self.wait_rate_gate().await;
        let payload: EapiPayload = crypto::eapi_encrypt(url, &params);
        let target = format!("https://interface.music.163.com{url}");
        let cookie = self.cookie_header();
        let response = self
            .http
            .post(&target)
            .header(COOKIE, cookie)
            .form(&[("params", payload.params.as_str())])
            .send()
            .await
            .map_err(|e| format!("network error: {e}"))?;
        self.merge_set_cookie(response.headers());
        let text = response.text().await.map_err(|e| format!("read body: {e}"))?;
        let value: Value = serde_json::from_str(&text).map_err(|e| format!("invalid json: {e}"))?;
        Ok(crypto::eapi_decrypt_value(&value).unwrap_or(value))
    }

    /// Build the plaintext `header` object injected into every comment eapi request.
    ///
    /// Pure (no network, no logging); `MUSIC_U` is only placed into the encrypted
    /// header and never written to logs. Kept as a separate function so it can be
    /// unit-tested without touching the network.
    fn build_eapi_app_header(&self, device_id: &str, request_id: &str) -> Value {
        let (csrf, music_u) = self
            .session
            .read()
            .ok()
            .map(|s| {
                (
                    s.cookies.get("__csrf").cloned().unwrap_or_default(),
                    s.cookies
                        .get("MUSIC_U")
                        .filter(|v| !v.is_empty())
                        .cloned(),
                )
            })
            .unwrap_or_default();
        let mut header = serde_json::Map::new();
        header.insert("osver".to_string(), json!("10"));
        header.insert("deviceId".to_string(), json!(device_id));
        header.insert("appver".to_string(), json!("9.1.0"));
        header.insert("versioncode".to_string(), json!("910"));
        header.insert("mobilename".to_string(), json!(""));
        header.insert("buildver".to_string(), json!(""));
        header.insert("resolution".to_string(), json!("1920x1080"));
        header.insert("__csrf".to_string(), json!(csrf));
        header.insert("os".to_string(), json!("pc"));
        header.insert("channel".to_string(), json!("netease"));
        header.insert("requestId".to_string(), json!(request_id));
        if let Some(token) = music_u {
            header.insert("MUSIC_U".to_string(), json!(token));
        }
        Value::Object(header)
    }

    /// Comment-specific eapi transport: injects the App `header`, encrypts, posts
    /// to `{host}{url}` with the App UA and session cookies, then decrypts the
    /// echoed `params` when present. Never retries and never logs credentials.
    pub async fn post_eapi_app(
        &self,
        host: &str,
        url: &str,
        params: Value,
    ) -> Result<Value, String> {
        self.wait_rate_gate().await;
        let mut params_with_header = params;
        if !params_with_header.is_object() {
            params_with_header = json!({});
        }
        let request_id = random_hex(16);
        let header = self.build_eapi_app_header(&self.device_id, &request_id);
        if let Some(obj) = params_with_header.as_object_mut() {
            obj.insert("header".to_string(), header);
        }
        let payload: EapiPayload = crypto::eapi_encrypt(url, &params_with_header);
        let target = format!("{}{}", host.trim_end_matches('/'), url);
        let cookie = self.cookie_header();
        let response = self
            .http
            .post(&target)
            .header(USER_AGENT, APP_UA)
            .header(COOKIE, cookie)
            .form(&[("params", payload.params.as_str())])
            .send()
            .await
            .map_err(|e| format!("network error: {e}"))?;
        self.merge_set_cookie(response.headers());
        let status = response.status();
        let text = response.text().await.map_err(|e| format!("read body: {e}"))?;
        if !status.is_success() {
            return Err(format!("http {}: {}", status.as_u16(), truncate(&text, 160)));
        }
        let value: Value =
            serde_json::from_str(&text).map_err(|e| format!("invalid json: {e}"))?;
        Ok(crypto::eapi_decrypt_value(&value).unwrap_or(value))
    }

    pub async fn post_linuxapi(&self, url: &str, params: Value) -> Result<Value, String> {
        self.wait_rate_gate().await;
        let payload: LinuxApiPayload = crypto::linuxapi_encrypt(url, &params);
        let cookie = self.cookie_header();
        let response = self
            .http
            .post("https://music.163.com/api/linux/forward")
            .header(COOKIE, cookie)
            .form(&[("eparams", payload.eparams.as_str())])
            .send()
            .await
            .map_err(|e| format!("network error: {e}"))?;
        self.merge_set_cookie(response.headers());
        let text = response.text().await.map_err(|e| format!("read body: {e}"))?;
        serde_json::from_str(&text).map_err(|e| format!("invalid json: {e}"))
    }
}

fn truncate(s: &str, max: usize) -> String {
    // Count Unicode scalar values (not UTF-8 bytes) so slicing can never panic on
    // a multi-byte boundary; keep the original "…" suffix semantics.
    if s.chars().count() <= max {
        s.to_string()
    } else {
        let prefix: String = s.chars().take(max).collect();
        format!("{prefix}…")
    }
}

fn rand_u64() -> u64 {
    let mut bytes = [0u8; 8];
    rand::thread_rng().fill_bytes(&mut bytes);
    u64::from_le_bytes(bytes)
}

fn random_hex(byte_len: usize) -> String {
    let mut bytes = vec![0u8; byte_len];
    rand::thread_rng().fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

// ---------------------------------------------------------------------------
// Cookie encryption-at-rest (v2 Windows DPAPI + legacy v1 seamless migration)
// ---------------------------------------------------------------------------

const SESSION_V2_PREFIX: &str = "v2.";

fn machine_key_for(user: &str) -> [u8; 16] {
    let mut input = Vec::from(COOKIE_SALT);
    input.extend_from_slice(user.as_bytes());
    let digest = md5_hex_bytes(&input);
    let mut key = [0u8; 16];
    key.copy_from_slice(&digest[..16]);
    key
}

fn legacy_candidate_users() -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut push_variants = |raw: &str| {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return;
        }
        for v in [
            trimmed.to_string(),
            trimmed.to_ascii_lowercase(),
            trimmed.to_ascii_uppercase(),
        ] {
            if !out.contains(&v) {
                out.push(v);
            }
        }
    };
    if let Ok(u) = std::env::var("USERNAME") {
        push_variants(&u);
    }
    if let Ok(u) = std::env::var("USER") {
        push_variants(&u);
    }
    if let Ok(profile) = std::env::var("USERPROFILE") {
        if let Some(leaf) = Path::new(&profile).file_name().and_then(|n| n.to_str()) {
            push_variants(leaf);
        }
    }
    if let Ok(appdata) = std::env::var("APPDATA") {
        let p = Path::new(&appdata);
        // C:\Users\<name>\AppData\Roaming -> parent().parent().file_name() == <name>
        if let Some(leaf) = p
            .parent()
            .and_then(|a| a.parent())
            .and_then(|u| u.file_name())
            .and_then(|n| n.to_str())
        {
            push_variants(leaf);
        }
    }
    push_variants("furina");
    out
}

fn md5_hex_bytes(data: &[u8]) -> [u8; 16] {
    use md5::{Digest, Md5};
    let out = Md5::digest(data);
    let mut arr = [0u8; 16];
    arr.copy_from_slice(&out);
    arr
}

#[cfg(windows)]
fn dpapi_protect(plain: &[u8]) -> Result<Vec<u8>, String> {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let in_blob = CRYPT_INTEGER_BLOB {
        cbData: plain.len() as u32,
        pbData: plain.as_ptr() as *mut u8,
    };
    let entropy = CRYPT_INTEGER_BLOB {
        cbData: COOKIE_SALT.len() as u32,
        pbData: COOKIE_SALT.as_ptr() as *mut u8,
    };
    let mut out_blob = CRYPT_INTEGER_BLOB::default();
    // SAFETY: valid input/entropy blobs; out_blob memory is freed via LocalFree.
    unsafe {
        CryptProtectData(
            &in_blob,
            PCWSTR::null(),
            Some(&entropy),
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        )
        .map_err(|e| format!("DPAPI protect failed: {e}"))?;
        let slice = std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize);
        let bytes = slice.to_vec();
        let _ = LocalFree(HLOCAL(out_blob.pbData.cast()));
        Ok(bytes)
    }
}

#[cfg(windows)]
fn dpapi_unprotect(cipher: &[u8]) -> Result<Vec<u8>, String> {
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let in_blob = CRYPT_INTEGER_BLOB {
        cbData: cipher.len() as u32,
        pbData: cipher.as_ptr() as *mut u8,
    };
    let entropy = CRYPT_INTEGER_BLOB {
        cbData: COOKIE_SALT.len() as u32,
        pbData: COOKIE_SALT.as_ptr() as *mut u8,
    };
    let mut out_blob = CRYPT_INTEGER_BLOB::default();
    // SAFETY: valid input/entropy blobs; out_blob memory is freed via LocalFree.
    unsafe {
        CryptUnprotectData(
            &in_blob,
            None,
            Some(&entropy),
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        )
        .map_err(|e| format!("DPAPI unprotect failed: {e}"))?;
        let slice = std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize);
        let bytes = slice.to_vec();
        let _ = LocalFree(HLOCAL(out_blob.pbData.cast()));
        Ok(bytes)
    }
}

fn encrypt_session_v1(session: &Session, user: &str) -> Result<String, String> {
    let plain = serde_json::to_vec(session).map_err(|e| e.to_string())?;
    let key = machine_key_for(user);
    let mut iv = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut iv);
    let cipher = crypto::aes_cbc_encrypt(&key, &iv, &plain);
    Ok(format!("{}.{}", B64.encode(iv), B64.encode(cipher)))
}

fn encrypt_session(session: &Session) -> Result<String, String> {
    let plain = serde_json::to_vec(session).map_err(|e| e.to_string())?;
    #[cfg(windows)]
    {
        if let Ok(protected) = dpapi_protect(&plain) {
            return Ok(format!("{SESSION_V2_PREFIX}{}", B64.encode(protected)));
        }
    }
    // Stable fallback independent of volatile USERNAME env var.
    let stable_id = legacy_candidate_users()
        .into_iter()
        .next()
        .unwrap_or_else(|| "furina".to_string());
    encrypt_session_v1(session, &stable_id)
}

fn decrypt_session(text: &str) -> Result<(Session, bool), String> {
    let trimmed = text.trim();
    if let Some(b64) = trimmed.strip_prefix(SESSION_V2_PREFIX) {
        #[cfg(windows)]
        {
            let raw = B64.decode(b64).map_err(|e| e.to_string())?;
            let plain = dpapi_unprotect(&raw)?;
            let session = serde_json::from_slice(&plain).map_err(|e| e.to_string())?;
            return Ok((session, false));
        }
        #[cfg(not(windows))]
        {
            let _ = b64;
            return Err("v2 DPAPI session requires Windows".into());
        }
    }

    // Legacy v1 `<iv_b64>.<cipher_b64>` envelope: try all candidate user keys so
    // existing sessions survive even if USERNAME differed between launches.
    let (iv_b64, data_b64) = trimmed.split_once('.').ok_or("bad session envelope")?;
    let iv_vec = B64.decode(iv_b64).map_err(|e| e.to_string())?;
    if iv_vec.len() != 16 {
        return Err("bad iv length".into());
    }
    let mut iv = [0u8; 16];
    iv.copy_from_slice(&iv_vec);
    let cipher = B64.decode(data_b64).map_err(|e| e.to_string())?;
    let mut last_err = "decryption failed".to_string();
    for candidate in legacy_candidate_users() {
        match crypto::aes_cbc_decrypt(&machine_key_for(&candidate), &iv, &cipher) {
            Ok(plain) => match serde_json::from_slice::<Session>(&plain) {
                Ok(session) => return Ok((session, true)),
                Err(e) => last_err = e.to_string(),
            },
            Err(e) => last_err = e,
        }
    }
    Err(last_err)
}

fn load_session(path: &Path) -> Option<Session> {
    let text = std::fs::read_to_string(path).ok()?;
    match decrypt_session(&text) {
        Ok((session, was_legacy)) => {
            if was_legacy
                && (session
                    .cookies
                    .get("MUSIC_U")
                    .map(|v| !v.is_empty())
                    .unwrap_or(false)
                    || session.profile.is_some())
            {
                // Auto-migrate legacy v1 session to DPAPI v2 so future launches never depend on env vars.
                if let Err(err) = save_session(path, &session) {
                    eprintln!("[api] legacy session v2 migration warning: {err}");
                } else {
                    eprintln!("[api] seamlessly migrated legacy v1 session to DPAPI v2");
                }
            }
            Some(session)
        }
        Err(err) => {
            eprintln!("[api] failed to decrypt persisted session: {err}");
            // Preserve unreadable file for diagnostics instead of losing it silently.
            let backup = path.with_extension("enc.bak");
            if !backup.exists() {
                let _ = std::fs::copy(path, &backup);
            }
            None
        }
    }
}

fn save_session(path: &Path, session: &Session) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let encrypted = encrypt_session(session)?;
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, &encrypted).map_err(|e| e.to_string())?;
    if std::fs::rename(&tmp, path).is_err() {
        let _ = std::fs::remove_file(path);
        std::fs::rename(&tmp, path)
            .or_else(|_| std::fs::write(path, &encrypted))
            .map_err(|e| e.to_string())?;
        let _ = std::fs::remove_file(&tmp);
    }
    Ok(())
}

/// Default app data directory (%APPDATA%\FurinaNCM on Windows, with %USERPROFILE%\AppData\Roaming fallback).
pub fn default_data_dir() -> PathBuf {
    if let Ok(appdata) = std::env::var("APPDATA") {
        if !appdata.trim().is_empty() {
            return PathBuf::from(appdata).join("FurinaNCM");
        }
    }
    if let Ok(profile) = std::env::var("USERPROFILE") {
        if !profile.trim().is_empty() {
            return PathBuf::from(profile)
                .join("AppData")
                .join("Roaming")
                .join("FurinaNCM");
        }
    }
    std::env::current_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join(".furina-ncm")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_profile() -> UserProfile {
        UserProfile {
            user_id: 42,
            nickname: "Furina".into(),
            avatar_url: "https://example.com/a.jpg".into(),
            vip_type: 11,
            signature: "hydro archon".into(),
            red_vip_level: 0,
        }
    }

    #[test]
    fn session_encryption_roundtrip() {
        let mut session = Session::default();
        session.cookies.insert("MUSIC_U".into(), "secret-token".into());
        session.profile = Some(test_profile());
        let enc = encrypt_session(&session).unwrap();
        assert!(!enc.contains("secret-token"));
        #[cfg(windows)]
        assert!(enc.starts_with(SESSION_V2_PREFIX));
        let (dec, was_legacy) = decrypt_session(&enc).unwrap();
        assert!(!was_legacy);
        assert_eq!(dec.cookies.get("MUSIC_U").unwrap(), "secret-token");
        assert_eq!(dec.profile.unwrap().nickname, "Furina");
    }

    #[test]
    fn legacy_v1_session_migrates_seamlessly_to_v2() {
        let dir = std::env::temp_dir().join(format!(
            "furina-ncm-migrate-{}-{}",
            std::process::id(),
            rand_u64()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let mut session = Session::default();
        session.cookies.insert("MUSIC_U".into(), "legacy-music-u".into());
        session.profile = Some(test_profile());
        let legacy_blob = encrypt_session_v1(&session, "furina").unwrap();
        let session_path = dir.join(SESSION_FILE);
        std::fs::write(&session_path, &legacy_blob).unwrap();

        let restored = ApiClient::new(&dir);
        assert!(restored.is_logged_in());
        assert_eq!(restored.profile().unwrap().user_id, 42);
        #[cfg(windows)]
        {
            let migrated = std::fs::read_to_string(&session_path).unwrap();
            assert!(
                migrated.starts_with(SESSION_V2_PREFIX),
                "legacy v1 session must auto-migrate to DPAPI v2"
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn unauth_set_cookie_never_overwrites_session_or_strips_music_u() {
        let dir = std::env::temp_dir().join(format!(
            "furina-ncm-no-clobber-{}-{}",
            std::process::id(),
            rand_u64()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let client = ApiClient::new(&dir);
        let mut anon_headers = reqwest::header::HeaderMap::new();
        anon_headers.append(SET_COOKIE, HeaderValue::from_static("NMTID=abc; Path=/"));
        client.merge_set_cookie(&anon_headers);
        assert!(
            !dir.join(SESSION_FILE).exists(),
            "unauthenticated Set-Cookie must never write session.enc"
        );

        client.set_cookies(&[("MUSIC_U", "keep-me")]);
        let mut clear_headers = reqwest::header::HeaderMap::new();
        clear_headers.append(
            SET_COOKIE,
            HeaderValue::from_static("MUSIC_U=; Max-Age=0; Path=/"),
        );
        client.merge_set_cookie(&clear_headers);
        assert!(
            client.is_logged_in(),
            "incidental Set-Cookie must never wipe MUSIC_U"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn session_persists_to_disk_and_restores() {
        let dir = std::env::temp_dir().join(format!("furina-ncm-test-{}-{}", std::process::id(), rand_u64()));
        std::fs::create_dir_all(&dir).unwrap();
        {
            let client = ApiClient::new(&dir);
            client.set_cookies(&[("MUSIC_U", "abc"), ("__csrf", "xyz")]);
            client.set_profile(Some(test_profile()));
            assert!(client.is_logged_in());
            assert!(dir.join(SESSION_FILE).exists());
        }
        let restored = ApiClient::new(&dir);
        assert!(restored.is_logged_in());
        assert_eq!(restored.profile().unwrap().user_id, 42);
        assert!(restored.cookie_header().contains("MUSIC_U=abc"));
        restored.clear_session();
        assert!(!restored.is_logged_in());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn weapi_params_are_augmented() {
        let dir = std::env::temp_dir().join(format!("furina-ncm-test-params-{}-{}", std::process::id(), rand_u64()));
        let client = ApiClient::new(&dir);
        let params = client.weapi_params(json!({"id": 1}));
        assert_eq!(params["id"], 1);
        assert_eq!(params["csrf_token"], "");
        assert!(params.get("header").is_none());
        assert!(client.cookie_header().contains("os=pc"));
    }

    #[test]
    fn set_cookie_header_parsing() {
        let dir = std::env::temp_dir().join(format!("furina-ncm-test-cookie-{}-{}", std::process::id(), rand_u64()));
        let client = ApiClient::new(&dir);
        let mut headers = reqwest::header::HeaderMap::new();
        headers.append(
            SET_COOKIE,
            HeaderValue::from_static("MUSIC_U=token123; Max-Age=1296000; Path=/; HttpOnly"),
        );
        headers.append(
            SET_COOKIE,
            HeaderValue::from_static("__csrf=csrf456; Path=/"),
        );
        client.merge_set_cookie(&headers);
        assert!(client.is_logged_in());
        let header = client.cookie_header();
        assert!(header.contains("MUSIC_U=token123"));
        assert!(header.contains("__csrf=csrf456"));
        let _ = std::fs::remove_file(dir.join(SESSION_FILE));
    }

    #[test]
    fn truncate_is_char_boundary_safe_for_non_ascii() {
        // Would panic with a byte slice on a multi-byte boundary before the fix.
        assert_eq!(truncate("评论内容测试", 2), "评论…");
        assert_eq!(truncate("abcdef", 3), "abc…");
        assert_eq!(truncate("abc", 3), "abc");
        assert_eq!(truncate("中文", 5), "中文");
        assert_eq!(truncate("[]", 1), "[…");
        // Emoji (4-byte scalar) must not be split either.
        assert_eq!(truncate("🎵🎶🎵", 2), "🎵🎶…");
        assert_eq!(truncate("", 0), "");
        assert_eq!(truncate("xyz", 0), "…");
    }

    #[test]
    fn eapi_app_header_contains_device_fields_and_hides_music_u_when_anonymous() {
        let dir = std::env::temp_dir().join(format!(
            "furina-ncm-test-eapi-header-{}-{}",
            std::process::id(),
            rand_u64()
        ));
        let client = ApiClient::new(&dir);
        let header = client.build_eapi_app_header("dev123", "req456");
        assert_eq!(header["osver"], "10");
        assert_eq!(header["deviceId"], "dev123");
        assert_eq!(header["appver"], "9.1.0");
        assert_eq!(header["versioncode"], "910");
        assert_eq!(header["mobilename"], "");
        assert_eq!(header["buildver"], "");
        assert_eq!(header["resolution"], "1920x1080");
        assert_eq!(header["__csrf"], "");
        assert_eq!(header["os"], "pc");
        assert_eq!(header["channel"], "netease");
        assert_eq!(header["requestId"], "req456");
        assert!(header.get("MUSIC_U").is_none());
        // device id is hex and non-empty
        assert_eq!(client.device_id.len(), 32);
        assert!(client.device_id.chars().all(|c| c.is_ascii_hexdigit()));
        let _ = std::fs::remove_file(dir.join(SESSION_FILE));
    }

    #[test]
    fn eapi_app_header_includes_session_tokens_when_logged_in() {
        let dir = std::env::temp_dir().join(format!(
            "furina-ncm-test-eapi-header-auth-{}-{}",
            std::process::id(),
            rand_u64()
        ));
        let client = ApiClient::new(&dir);
        client.set_cookies(&[("MUSIC_U", "secret-token"), ("__csrf", "csrf-xyz")]);
        let header = client.build_eapi_app_header("dev", "req");
        assert_eq!(header["MUSIC_U"], "secret-token");
        assert_eq!(header["__csrf"], "csrf-xyz");
        // anonymous-ish: empty MUSIC_U must not be injected
        client.clear_session();
        let header = client.build_eapi_app_header("dev", "req");
        assert!(header.get("MUSIC_U").is_none());
        let _ = std::fs::remove_file(dir.join(SESSION_FILE));
    }
}

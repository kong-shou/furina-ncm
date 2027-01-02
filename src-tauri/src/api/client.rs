//! NetEase Cloud Music HTTP session layer.
//!
//! Responsibilities:
//! - realistic desktop client headers
//! - encrypted-at-rest cookie persistence + silent restore on startup
//! - serialized request rate-limiting (never batch-hammer the API concurrently)

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, RwLock};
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

// ---------------------------------------------------------------------------
// Write-path guardrail parameters (single source of truth; see docs §2.3 / §3.3)
// ---------------------------------------------------------------------------

/// Same write key debounce window: a second identical write inside this window is
/// rejected locally and never reaches the network.
pub const WRITE_DEBOUNCE_MS: u64 = 800;
/// Minimum spacing between two *different* write operations.
pub const WRITE_MIN_INTERVAL_MS: u64 = 2_000;
/// Consecutive write failures that trip the breaker.
pub const WRITE_BREAKER_FAILURES: u32 = 2;
/// Breaker cooldown once tripped; the state resets itself when it expires.
pub const WRITE_BREAKER_COOLDOWN_MS: u64 = 60_000;
/// Maximum automatic retries (so at most `MAX_WRITE_RETRIES + 1` attempts in total).
pub const MAX_WRITE_RETRIES: u32 = 2;
/// Backoff applied before retry #1 and retry #2.
pub const WRITE_RETRY_BACKOFF_MS: [u64; 2] = [1_000, 3_000];

/// Local preflight failure: the caller must log in again before any write.
const MSG_LOGIN_EXPIRED: &str = "登录已过期，请重新登录";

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
    /// Write-channel guard state (debounce / cross-write spacing / breaker).
    /// Only ever touched by `post_weapi_write`; read paths are unaffected.
    write_gate: Mutex<WriteGuardState>,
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
            write_gate: Mutex::new(WriteGuardState::default()),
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

    /// Read the current `__csrf` cookie (may be empty). Never logs the value.
    fn csrf_token(&self) -> String {
        self.session
            .read()
            .ok()
            .and_then(|s| s.cookies.get("__csrf").cloned())
            .unwrap_or_default()
    }

    /// Write-path preflight: logged in **and** a non-empty `__csrf`.
    ///
    /// Pure local check — no network, no disk, no state mutation. Any write entry
    /// point must call this before touching the network, otherwise the request
    /// would be silently killed by the server (see docs §2.2).
    pub fn write_preflight(&self) -> Result<(), String> {
        if !self.is_logged_in() {
            return Err(MSG_LOGIN_EXPIRED.to_string());
        }
        if self.csrf_token().trim().is_empty() {
            return Err(MSG_LOGIN_EXPIRED.to_string());
        }
        Ok(())
    }

    /// Lock the write guard, recovering from a poisoned mutex instead of panicking.
    fn write_guard(&self) -> std::sync::MutexGuard<'_, WriteGuardState> {
        match self.write_gate.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    /// Guarded write channel (playlist / subscription / favourite style writes).
    ///
    /// Order of operations:
    /// 1. `write_preflight` — no request is sent when login or csrf is missing.
    /// 2. Guard: breaker → same-key debounce → cross-write spacing.
    /// 3. Send (same weapi encryption / cookie / csrf injection as `post_weapi`).
    /// 4. Classify with [`evaluate_write_response`]; transient classes retry per
    ///    [`retry_decision`] (1s, then 3s, at most [`MAX_WRITE_RETRIES`] retries).
    /// 5. Success clears both the failure counter and the breaker. The breaker counts
    ///    failed *operations* (one per call, after retries are exhausted), so a single
    ///    flaky call cannot open the 60s cooldown on its own retries.
    ///
    /// `post_weapi` keeps its original semantics; the guardrails live only here.
    pub async fn post_weapi_write(&self, url: &str, params: Value) -> Result<Value, String> {
        self.write_preflight()?;
        let key = write_key_for(url, &params);
        {
            let mut gate = self.write_guard();
            let now = Instant::now();
            let decision = gate.evaluate(&key, now);
            if !decision.is_allowed() {
                return Err(decision.message().unwrap_or("操作被拒绝").to_string());
            }
            gate.on_write_allowed(&key, now);
        }

        let mut attempt: u32 = 0;
        loop {
            attempt += 1;
            self.wait_rate_gate().await;
            match self.send_weapi_write_once(url, &params).await {
                Ok(resp) => match evaluate_write_response(&resp) {
                    Ok(()) => {
                        self.write_guard().on_success();
                        return Ok(resp);
                    }
                    Err(err) => {
                        let class = retry_class_for_error(&err);
                        match retry_decision(attempt, class) {
                            RetryDecision::Retry { backoff, .. } => {
                                tokio::time::sleep(backoff).await;
                            }
                            RetryDecision::GiveUp { reason } => {
                                self.write_guard().on_failure(Instant::now());
                                return Err(write_error_string(&err, &reason));
                            }
                        }
                    }
                },
                Err(failure) => {
                    let (err, class) = failure.describe();
                    match retry_decision(attempt, class) {
                        RetryDecision::Retry { backoff, .. } => {
                            tokio::time::sleep(backoff).await;
                        }
                        RetryDecision::GiveUp { reason } => {
                            self.write_guard().on_failure(Instant::now());
                            return Err(write_error_string(&err, &reason));
                        }
                    }
                }
            }
        }
    }

    /// One single write attempt (no rate gate, no retry): weapi encrypt → post →
    /// merge cookies → parse JSON. Failures are classified for the retry policy.
    async fn send_weapi_write_once(
        &self,
        url: &str,
        params: &Value,
    ) -> Result<Value, WriteHttpFailure> {
        let csrf = self.csrf_token();
        let payload: WeapiPayload = crypto::weapi_encrypt(&self.weapi_params(params.clone()));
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
            .form(&[
                ("params", payload.params.as_str()),
                ("encSecKey", payload.enc_sec_key.as_str()),
            ])
            .send()
            .await
            .map_err(|e| WriteHttpFailure::Transport(format!("network error: {e}")))?;
        self.merge_set_cookie(response.headers());
        let status = response.status();
        let text = response
            .text()
            .await
            .map_err(|e| WriteHttpFailure::Transport(format!("read body: {e}")))?;
        if !status.is_success() {
            return Err(WriteHttpFailure::Status(status.as_u16(), text));
        }
        serde_json::from_str(&text).map_err(|e| WriteHttpFailure::Decode(format!("invalid json: {e}")))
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

// ---------------------------------------------------------------------------
// Global NetEase error-code table (shared by every module, incl. the write guard)
// `code -> 处置文案 -> 客户端动作 -> 是否可自动重试`
// ---------------------------------------------------------------------------

/// What the caller should do after a reply with a given `code`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorAction {
    /// Request succeeded.
    Ok,
    /// Session is dead: clear it and send the user back to the login page.
    Logout,
    /// Rate limited: disable the control for 60s.
    Cooldown60s,
    /// Risk control: cool down for 5 minutes, never retry automatically.
    Cooldown5min,
    /// Permanent failure for this request: do not retry, do not optimistically update.
    NoRetry,
    /// "Already exists / illegal parameter": re-read server state to confirm.
    ConfirmByReadback,
    /// The exact request must be replayed once (idempotent-by-protocol endpoints).
    ReplayDoubled,
    /// Transient: back off and retry.
    Backoff,
}

/// A normalised NetEase reply error with the suggested handling.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NeteaseError {
    pub code: Option<i64>,
    pub message: String,
    pub action: ErrorAction,
    pub retryable: bool,
}

impl NeteaseError {
    pub fn new(code: Option<i64>, message: &str, action: ErrorAction, retryable: bool) -> Self {
        Self { code, message: message.to_string(), action, retryable }
    }

    /// `502` semantics: the write may already have landed, confirm by reading back.
    pub fn needs_readback(&self) -> bool {
        self.action == ErrorAction::ConfirmByReadback
    }

    /// `512` semantics: replay the identical request once.
    pub fn needs_replay(&self) -> bool {
        self.action == ErrorAction::ReplayDoubled
    }

    /// Cooldown the UI should honour for this error, if any.
    pub fn cooldown(&self) -> Option<Duration> {
        match self.action {
            ErrorAction::Cooldown60s => Some(Duration::from_secs(60)),
            ErrorAction::Cooldown5min => Some(Duration::from_secs(300)),
            _ => None,
        }
    }
}

impl std::fmt::Display for NeteaseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let code = match self.code {
            Some(c) => c.to_string(),
            None => "none".to_string(),
        };
        write!(f, "{}（code={code}）", self.message)
    }
}

/// Full **business** `code -> 文案/动作/可重试` table (the `code` field inside the
/// JSON body). HTTP status codes go through [`describe_http_status`] instead: the two
/// channels are decided separately, so `503` is retryable as a *status* but not as a
/// *business code* (docs §2.2 策略行 vs §2.3 失败码表 的两行因此都成立).
pub fn describe_netease_code(code: i64) -> NeteaseError {
    match code {
        200 => NeteaseError::new(Some(200), "操作成功", ErrorAction::Ok, false),
        301 => NeteaseError::new(Some(301), "登录已过期，请重新扫码", ErrorAction::Logout, false),
        250 | 405 => {
            NeteaseError::new(Some(code), "操作太频繁，请稍后", ErrorAction::Cooldown60s, false)
        }
        -460 | 460 => NeteaseError::new(
            Some(code),
            "操作被风控拦截，请稍后再试",
            ErrorAction::Cooldown5min,
            false,
        ),
        -447 => NeteaseError::new(Some(-447), "参数不合法", ErrorAction::NoRetry, false),
        400 => NeteaseError::new(Some(400), "内容不可用", ErrorAction::NoRetry, false),
        403 => NeteaseError::new(Some(403), "没有权限", ErrorAction::NoRetry, false),
        404 => NeteaseError::new(Some(404), "内容不可用", ErrorAction::NoRetry, false),
        502 => NeteaseError::new(
            Some(502),
            "目标已存在或参数非法，需回读确认",
            ErrorAction::ConfirmByReadback,
            false,
        ),
        512 => NeteaseError::new(Some(512), "需重放一次请求", ErrorAction::ReplayDoubled, false),
        // 业务层 503 = 服务繁忙：按文档 §2.3 不自动重试（与传输层 HTTP 503 相反）。
        503 => NeteaseError::new(Some(503), "服务繁忙，请稍后手动重试", ErrorAction::NoRetry, false),
        c if (500..=599).contains(&c) => {
            NeteaseError::new(Some(c), "服务异常，请稍后手动重试", ErrorAction::Backoff, true)
        }
        c => NeteaseError::new(Some(c), "请求失败", ErrorAction::NoRetry, false),
    }
}

/// **Transport** `HTTP status -> 文案/动作/可重试` table.
///
/// 5xx statuses are retryable per docs §2.2, except `502` (gateway error — the request
/// may already have been forwarded, so retrying could double-apply a write).
/// Non-5xx statuses fall back to the business-code wording (4xx are terminal anyway).
pub fn describe_http_status(status: u16) -> NeteaseError {
    match status {
        502 => NeteaseError::new(Some(502), "网关错误，请稍后手动重试", ErrorAction::NoRetry, false),
        500..=599 => NeteaseError::new(
            Some(i64::from(status)),
            "服务异常，请稍后手动重试",
            ErrorAction::Backoff,
            true,
        ),
        other => describe_netease_code(i64::from(other)),
    }
}

/// Transport-level failure (DNS / connect / TLS / timeout / truncated body).
pub fn describe_transport_error(err: &str) -> NeteaseError {
    let detail = truncate(err.trim(), 120);
    let message = if detail.is_empty() {
        "网络异常，请稍后重试".to_string()
    } else {
        format!("网络异常，请稍后重试（{detail}）")
    };
    NeteaseError { code: None, message, action: ErrorAction::Backoff, retryable: true }
}

/// Read the `code` field from a decoded reply (accepts number or numeric string).
pub fn response_code(resp: &Value) -> Option<i64> {
    match resp.get("code") {
        Some(Value::Number(n)) => n.as_i64(),
        Some(Value::String(s)) => s.trim().parse::<i64>().ok(),
        _ => None,
    }
}

/// `code = 200` with `data = false` — the classic silent write failure.
pub fn write_response_data_false(resp: &Value) -> bool {
    matches!(resp.get("data"), Some(Value::Bool(false)))
}

/// Judge a write reply: `Ok(())` only for "code 200 and not `data == false`".
pub fn evaluate_write_response(resp: &Value) -> Result<(), NeteaseError> {
    let code = response_code(resp);
    // `data == false` is the silent write failure — it must lose regardless of `code`.
    if write_response_data_false(resp) {
        return Err(NeteaseError::new(code, "操作未生效，请重试", ErrorAction::NoRetry, false));
    }
    let Some(code) = code else {
        // Endpoints answering without a `code` field are treated as accepted; the
        // caller still re-reads server state for write-after confirmation.
        return Ok(());
    };
    let described = describe_netease_code(code);
    if described.action == ErrorAction::Ok {
        return Ok(());
    }
    Err(described)
}

// ---------------------------------------------------------------------------
// Retry policy (pure: no clock, no network)
// ---------------------------------------------------------------------------

/// Classification of one attempt, feeding the retry policy.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RetryClass {
    Success,
    /// Network error / HTTP 5xx status (502 excepted) — eligible for backoff + retry.
    Transient,
    /// Everything else (301 / 250 / 405 / -460 / 460 / -447 / 502 / 512 / 400 / 403,
    /// and the **business** code 503).
    Fatal,
}

/// Outcome of the retry policy for one attempt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RetryDecision {
    Retry { next_attempt: u32, backoff: Duration },
    GiveUp { reason: String },
}

/// `attempt` = number of attempts already made (1-based).
///
/// Transient: attempt 1 → retry after 1s, attempt 2 → retry after 3s, attempt 3 →
/// give up. Fatal never retries.
pub fn retry_decision(attempt: u32, class: RetryClass) -> RetryDecision {
    let attempt = attempt.max(1);
    match class {
        RetryClass::Success => RetryDecision::GiveUp { reason: "请求已成功，无需重试".to_string() },
        RetryClass::Fatal => RetryDecision::GiveUp { reason: "该错误不可重试".to_string() },
        RetryClass::Transient => {
            if attempt > MAX_WRITE_RETRIES {
                RetryDecision::GiveUp {
                    reason: format!("已重试 {MAX_WRITE_RETRIES} 次仍失败，请稍后手动重试"),
                }
            } else {
                let backoff = Duration::from_millis(WRITE_RETRY_BACKOFF_MS[(attempt - 1) as usize]);
                RetryDecision::Retry { next_attempt: attempt + 1, backoff }
            }
        }
    }
}

/// **Business** `code -> RetryClass` (body `code` field). `503` is `Fatal` here.
pub fn retry_class_for_business_code(code: i64) -> RetryClass {
    let described = describe_netease_code(code);
    match described.action {
        ErrorAction::Ok => RetryClass::Success,
        _ if described.retryable => RetryClass::Transient,
        _ => RetryClass::Fatal,
    }
}

/// **Transport** `HTTP status -> RetryClass`. `503`/`500`/`504` are `Transient` here;
/// `502` stays `Fatal` (see [`describe_http_status`]).
pub fn retry_class_for_http_status(status: u16) -> RetryClass {
    let described = describe_http_status(status);
    match described.action {
        ErrorAction::Ok => RetryClass::Success,
        _ if described.retryable => RetryClass::Transient,
        _ => RetryClass::Fatal,
    }
}

/// Business-code alias kept for existing callers: identical to
/// [`retry_class_for_business_code`]. Use the explicit entry points in new code.
pub fn retry_class_for_code(code: i64) -> RetryClass {
    retry_class_for_business_code(code)
}

/// `NeteaseError -> RetryClass`.
pub fn retry_class_for_error(err: &NeteaseError) -> RetryClass {
    match err.action {
        ErrorAction::Ok => RetryClass::Success,
        _ if err.retryable => RetryClass::Transient,
        _ => RetryClass::Fatal,
    }
}

// ---------------------------------------------------------------------------
// Write guard (debounce / cross-write spacing / breaker) — a pure state machine
// ---------------------------------------------------------------------------

/// Guard verdict for a write key at a given instant.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WriteGuardDecision {
    Allow,
    /// The same key already wrote inside [`WRITE_DEBOUNCE_MS`].
    RejectDebounce,
    /// A *different* write happened inside [`WRITE_MIN_INTERVAL_MS`].
    RejectMinInterval,
    /// Breaker is open (2 consecutive failures → 60s).
    RejectCooldown,
}

impl WriteGuardDecision {
    pub fn is_allowed(self) -> bool {
        self == WriteGuardDecision::Allow
    }

    /// User-facing refusal text (`None` when allowed).
    pub fn message(self) -> Option<&'static str> {
        match self {
            WriteGuardDecision::Allow => None,
            WriteGuardDecision::RejectDebounce | WriteGuardDecision::RejectMinInterval => {
                Some("操作太频繁，请稍后")
            }
            WriteGuardDecision::RejectCooldown => Some("操作被风控拦截，请稍后再试"),
        }
    }
}

/// Write-channel guard state. Every method is pure: the caller injects `now`, so the
/// whole decision table is unit-testable without a clock or a socket.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WriteGuardState {
    /// Breaker open until this instant (`None` = closed).
    pub breaker_until: Option<Instant>,
    /// Consecutive write failures since the last success / breaker reset.
    pub consecutive_failures: u32,
    /// Start instant of the most recent accepted write.
    pub last_write_at: Option<Instant>,
    /// Key of the most recent accepted write.
    pub last_key: Option<String>,
}

impl WriteGuardState {
    /// Decide whether `key` may be written at `now`; an expired cooldown resets itself.
    pub fn evaluate(&mut self, key: &str, now: Instant) -> WriteGuardDecision {
        if let Some(until) = self.breaker_until {
            if now < until {
                return WriteGuardDecision::RejectCooldown;
            }
            // Cooldown elapsed → full reset (breaker + failure streak).
            self.breaker_until = None;
            self.consecutive_failures = 0;
        }
        if let Some(last) = self.last_write_at {
            let same_key = self.last_key.as_deref() == Some(key);
            let window = if same_key {
                Duration::from_millis(WRITE_DEBOUNCE_MS)
            } else {
                Duration::from_millis(WRITE_MIN_INTERVAL_MS)
            };
            if now.saturating_duration_since(last) < window {
                return if same_key {
                    WriteGuardDecision::RejectDebounce
                } else {
                    WriteGuardDecision::RejectMinInterval
                };
            }
        }
        WriteGuardDecision::Allow
    }

    /// Record an accepted write (only after [`Self::evaluate`] returned `Allow`).
    pub fn on_write_allowed(&mut self, key: &str, now: Instant) {
        self.last_write_at = Some(now);
        self.last_key = Some(key.to_string());
    }

    /// Successful write → clear failure streak and close the breaker.
    pub fn on_success(&mut self) {
        self.consecutive_failures = 0;
        self.breaker_until = None;
    }

    /// Failed write → count it, and open the breaker on the 2nd consecutive failure.
    pub fn on_failure(&mut self, now: Instant) {
        self.consecutive_failures = self.consecutive_failures.saturating_add(1);
        if self.consecutive_failures >= WRITE_BREAKER_FAILURES {
            self.breaker_until = Some(now + Duration::from_millis(WRITE_BREAKER_COOLDOWN_MS));
        }
    }
}

/// Stable write key for debouncing: `/weapi/playlist/manipulate/tracks` with `pid=42`
/// becomes `manipulate_tracks:42`.
pub fn write_key_for(url: &str, params: &Value) -> String {
    let op = write_op_name(url);
    for field in ["pid", "playlistId", "id", "trackId", "albumId", "artistId", "songId"] {
        if let Some(key) = params.get(field).and_then(value_to_key) {
            return format!("{op}:{key}");
        }
    }
    op
}

fn value_to_key(value: &Value) -> Option<String> {
    match value {
        Value::String(s) if !s.trim().is_empty() => Some(s.trim().to_string()),
        Value::Number(n) => Some(n.to_string()),
        Value::Array(items) => {
            let mut ids = Vec::new();
            for item in items {
                ids.push(value_to_key(item)?);
            }
            if ids.is_empty() {
                None
            } else {
                Some(ids.join(","))
            }
        }
        _ => None,
    }
}

/// Last two meaningful path segments joined by `_` — the operation half of a write key.
/// The `weapi` marker and host-like segments are dropped.
fn write_op_name(url: &str) -> String {
    let path = url.split('?').next().unwrap_or(url);
    let parts: Vec<&str> = path
        .split('/')
        .filter(|seg| {
            !seg.is_empty()
                && *seg != "weapi"
                && !seg.contains('.')
                && *seg != "https:"
                && *seg != "http:"
        })
        .collect();
    match parts.len() {
        0 => "write".to_string(),
        1 => parts[0].to_string(),
        n => format!("{}_{}", parts[n - 2], parts[n - 1]),
    }
}

/// Final user-facing error string for the write channel.
fn write_error_string(err: &NeteaseError, reason: &str) -> String {
    match err.action {
        ErrorAction::Backoff => format!("{err}；{reason}"),
        ErrorAction::Logout => format!("{err}；需重新登录"),
        _ => err.to_string(),
    }
}

/// Classified failure of one write attempt.
#[derive(Debug, Clone, PartialEq, Eq)]
enum WriteHttpFailure {
    /// DNS / connect / TLS / timeout / body read failure.
    Transport(String),
    /// Non-2xx HTTP status.
    Status(u16, String),
    /// 2xx but the body is not decodable JSON.
    Decode(String),
}

impl WriteHttpFailure {
    fn describe(&self) -> (NeteaseError, RetryClass) {
        match self {
            WriteHttpFailure::Transport(msg) => {
                (describe_transport_error(msg), RetryClass::Transient)
            }
            WriteHttpFailure::Status(status, body) => {
                // 传输层状态码走 describe_http_status：HTTP 503 可重试，业务码 503 不可。
                let mut err = describe_http_status(*status);
                let detail = truncate(body.trim(), 80);
                err.message = if *status >= 500 && !detail.is_empty() {
                    format!("{}（http {status}：{detail}）", err.message)
                } else {
                    format!("{}（http {status}）", err.message)
                };
                (err, retry_class_for_http_status(*status))
            }
            WriteHttpFailure::Decode(msg) => (
                NeteaseError::new(
                    None,
                    &format!("响应解析失败（{}）", truncate(msg, 100)),
                    ErrorAction::NoRetry,
                    false,
                ),
                RetryClass::Fatal,
            ),
        }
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

    // -----------------------------------------------------------------
    // Write-path guardrails: preflight / debounce / spacing / breaker
    // -----------------------------------------------------------------

    /// Client with an empty in-memory session: nothing is written to disk.
    fn bare_client(tag: &str) -> ApiClient {
        let dir = std::env::temp_dir().join(format!(
            "furina-ncm-{tag}-{}-{}",
            std::process::id(),
            rand_u64()
        ));
        ApiClient::new(&dir)
    }

    /// Seed cookies directly into the in-memory session (never persists to disk).
    fn seed_cookies(client: &ApiClient, pairs: &[(&str, &str)]) {
        let mut session = client.session.write().unwrap();
        for (name, value) in pairs {
            session.cookies.insert((*name).to_string(), (*value).to_string());
        }
    }

    #[test]
    fn write_preflight_rejects_logged_out() {
        let client = bare_client("preflight-anon");
        assert_eq!(client.write_preflight(), Err(MSG_LOGIN_EXPIRED.to_string()));
    }

    #[test]
    fn write_preflight_rejects_missing_or_blank_csrf() {
        let client = bare_client("preflight-csrf");
        seed_cookies(&client, &[("MUSIC_U", "token")]);
        assert!(client.is_logged_in());
        assert_eq!(client.write_preflight(), Err(MSG_LOGIN_EXPIRED.to_string()));

        seed_cookies(&client, &[("__csrf", "   ")]);
        assert_eq!(client.write_preflight(), Err(MSG_LOGIN_EXPIRED.to_string()));
    }

    #[test]
    fn write_preflight_ok_when_logged_in_with_csrf() {
        let client = bare_client("preflight-ok");
        seed_cookies(&client, &[("MUSIC_U", "token"), ("__csrf", "csrf-value")]);
        assert_eq!(client.write_preflight(), Ok(()));
    }

    #[test]
    fn write_guard_debounces_same_key_for_800ms() {
        let t0 = Instant::now();
        let mut state = WriteGuardState::default();
        let key = "manipulate_tracks:42";
        assert_eq!(state.evaluate(key, t0), WriteGuardDecision::Allow);
        state.on_write_allowed(key, t0);

        assert_eq!(
            state.evaluate(key, t0 + Duration::from_millis(799)),
            WriteGuardDecision::RejectDebounce
        );
        assert_eq!(
            state.evaluate(key, t0 + Duration::from_millis(800)),
            WriteGuardDecision::Allow
        );
        assert_eq!(
            WriteGuardDecision::RejectDebounce.message(),
            Some("操作太频繁，请稍后")
        );
        assert!(!WriteGuardDecision::RejectDebounce.is_allowed());
    }

    #[test]
    fn write_guard_requires_2000ms_between_different_keys() {
        let t0 = Instant::now();
        let mut state = WriteGuardState::default();
        state.on_write_allowed("playlist_create", t0);

        assert_eq!(
            state.evaluate("album_sub:9", t0 + Duration::from_millis(1_999)),
            WriteGuardDecision::RejectMinInterval
        );
        assert_eq!(
            state.evaluate("album_sub:9", t0 + Duration::from_millis(2_000)),
            WriteGuardDecision::Allow
        );
        // 同一个 key 只受 800ms 去抖约束，不被 2000ms 跨写间隔误伤
        assert_eq!(
            state.evaluate("playlist_create", t0 + Duration::from_millis(1_000)),
            WriteGuardDecision::Allow
        );
    }

    #[test]
    fn write_guard_breaker_trips_after_two_failures_and_resets_after_cooldown() {
        let t0 = Instant::now();
        let mut state = WriteGuardState::default();

        state.on_failure(t0);
        assert_eq!(state.consecutive_failures, 1);
        assert!(
            state.breaker_until.is_none(),
            "a single failure must not open the breaker"
        );

        state.on_failure(t0 + Duration::from_millis(1_000));
        assert_eq!(state.consecutive_failures, WRITE_BREAKER_FAILURES);
        let open_at = t0 + Duration::from_millis(1_000);
        let close_at = open_at + Duration::from_millis(WRITE_BREAKER_COOLDOWN_MS);
        assert_eq!(state.breaker_until, Some(close_at));

        // 冷却期内任何 key 都被拒
        assert_eq!(
            state.evaluate("any_write:1", t0 + Duration::from_secs(30)),
            WriteGuardDecision::RejectCooldown
        );
        assert_eq!(
            WriteGuardDecision::RejectCooldown.message(),
            Some("操作被风控拦截，请稍后再试")
        );

        // 冷却结束自动复位（失败计数一起清零）
        assert_eq!(
            state.evaluate("any_write:1", close_at + Duration::from_millis(1)),
            WriteGuardDecision::Allow
        );
        assert_eq!(state.consecutive_failures, 0);
        assert!(state.breaker_until.is_none());
    }

    #[test]
    fn write_guard_success_clears_failure_streak() {
        let t0 = Instant::now();
        let mut state = WriteGuardState::default();
        state.on_failure(t0);
        state.on_success();
        assert_eq!(state.consecutive_failures, 0);
        state.on_failure(t0 + Duration::from_millis(10));
        assert!(
            state.breaker_until.is_none(),
            "the streak restarts after a successful write"
        );
    }

    // -----------------------------------------------------------------
    // Retry policy
    // -----------------------------------------------------------------

    #[test]
    fn retry_policy_backs_off_transient_twice_then_gives_up() {
        assert_eq!(
            retry_decision(1, RetryClass::Transient),
            RetryDecision::Retry {
                next_attempt: 2,
                backoff: Duration::from_millis(1_000)
            }
        );
        assert_eq!(
            retry_decision(2, RetryClass::Transient),
            RetryDecision::Retry {
                next_attempt: 3,
                backoff: Duration::from_millis(3_000)
            }
        );
        for attempt in [3u32, 4, 9] {
            assert!(matches!(
                retry_decision(attempt, RetryClass::Transient),
                RetryDecision::GiveUp { .. }
            ));
        }
        // attempt 0 按第 1 次处理
        assert_eq!(
            retry_decision(0, RetryClass::Transient),
            retry_decision(1, RetryClass::Transient)
        );
    }

    #[test]
    fn retry_policy_never_retries_the_hard_codes() {
        // 业务层 503 也在此列：业务层 503 = 服务繁忙，不自动重试（与 HTTP 503 相反）
        for code in [301i64, 250, 405, -460, 460, -447, 502, 512, 400, 403, 404, 503] {
            let class = retry_class_for_code(code);
            assert_eq!(class, RetryClass::Fatal, "code {code} must be fatal");
            for attempt in [1u32, 2, 3] {
                assert!(
                    matches!(retry_decision(attempt, class), RetryDecision::GiveUp { .. }),
                    "code {code} attempt {attempt} must not retry"
                );
            }
        }
    }

    #[test]
    fn retry_policy_retries_network_and_generic_5xx_business_codes() {
        for code in [500i64, 504, 599] {
            assert_eq!(retry_class_for_code(code), RetryClass::Transient, "code {code}");
            assert!(matches!(
                retry_decision(1, retry_class_for_code(code)),
                RetryDecision::Retry { .. }
            ));
        }
        assert_eq!(retry_class_for_code(200), RetryClass::Success);

        let transport = describe_transport_error("network error: dns failure");
        assert_eq!(transport.action, ErrorAction::Backoff);
        assert!(transport.retryable);
        assert_eq!(retry_class_for_error(&transport), RetryClass::Transient);
    }

    #[test]
    fn business_503_is_not_retried_while_http_503_is() {
        // 业务层：响应体 code=503 → 服务繁忙，不自动重试
        let business = describe_netease_code(503);
        assert_eq!(business.action, ErrorAction::NoRetry);
        assert!(!business.retryable);
        assert_eq!(business.message, "服务繁忙，请稍后手动重试");
        assert_eq!(retry_class_for_business_code(503), RetryClass::Fatal);
        assert!(matches!(
            retry_decision(1, retry_class_for_business_code(503)),
            RetryDecision::GiveUp { .. }
        ));

        // 传输层：HTTP 503 / 500 / 504 → 可退避重试，与业务层结论相反
        for status in [500u16, 503, 504, 599] {
            assert_eq!(
                retry_class_for_http_status(status),
                RetryClass::Transient,
                "http {status}"
            );
            assert!(matches!(
                retry_decision(1, retry_class_for_http_status(status)),
                RetryDecision::Retry { .. }
            ));
            let err = describe_http_status(status);
            assert_eq!(err.action, ErrorAction::Backoff, "http {status}");
            assert_eq!(err.code, Some(i64::from(status)));
            assert!(err.retryable, "http {status}");
        }

        // HTTP 502 例外：网关错误，不重试
        assert_eq!(retry_class_for_http_status(502), RetryClass::Fatal);
        assert!(!describe_http_status(502).retryable);
        assert_eq!(describe_http_status(502).message, "网关错误，请稍后手动重试");
        // 4xx 状态沿用业务码文案
        assert_eq!(describe_http_status(403), describe_netease_code(403));
        assert_eq!(retry_class_for_http_status(403), RetryClass::Fatal);
    }

    // -----------------------------------------------------------------
    // Global error-code table
    // -----------------------------------------------------------------

    #[test]
    fn error_code_table_matches_contract() {
        let cases: &[(i64, ErrorAction, bool)] = &[
            (200, ErrorAction::Ok, false),
            (301, ErrorAction::Logout, false),
            (250, ErrorAction::Cooldown60s, false),
            (405, ErrorAction::Cooldown60s, false),
            (-460, ErrorAction::Cooldown5min, false),
            (460, ErrorAction::Cooldown5min, false),
            (-447, ErrorAction::NoRetry, false),
            (400, ErrorAction::NoRetry, false),
            (403, ErrorAction::NoRetry, false),
            (404, ErrorAction::NoRetry, false),
            (502, ErrorAction::ConfirmByReadback, false),
            (512, ErrorAction::ReplayDoubled, false),
            (503, ErrorAction::NoRetry, false),
            (500, ErrorAction::Backoff, true),
            (599, ErrorAction::Backoff, true),
            (12_345, ErrorAction::NoRetry, false),
            (-1, ErrorAction::NoRetry, false),
        ];
        for (code, action, retryable) in cases {
            let described = describe_netease_code(*code);
            assert_eq!(described.code, Some(*code));
            assert_eq!(described.action, *action, "code {code} action");
            assert_eq!(described.retryable, *retryable, "code {code} retryable");
            assert!(!described.message.trim().is_empty(), "code {code} message");
        }

        assert_eq!(describe_netease_code(301).message, "登录已过期，请重新扫码");
        assert_eq!(describe_netease_code(250).message, "操作太频繁，请稍后");
        assert_eq!(describe_netease_code(405).message, "操作太频繁，请稍后");
        assert_eq!(describe_netease_code(-460).message, "操作被风控拦截，请稍后再试");
        assert_eq!(describe_netease_code(460).message, "操作被风控拦截，请稍后再试");
        assert_eq!(describe_netease_code(-447).message, "参数不合法");
        assert_eq!(describe_netease_code(403).message, "没有权限");
        assert_eq!(describe_netease_code(400).message, "内容不可用");
        assert_eq!(describe_netease_code(404).message, "内容不可用");
        assert_eq!(describe_netease_code(503).message, "服务繁忙，请稍后手动重试");
        assert_eq!(
            describe_netease_code(502).message,
            "目标已存在或参数非法，需回读确认"
        );
        assert_eq!(describe_netease_code(512).message, "需重放一次请求");

        assert!(!describe_netease_code(200).needs_readback());
        assert!(describe_netease_code(502).needs_readback());
        assert!(describe_netease_code(512).needs_replay());
        assert_eq!(
            describe_netease_code(250).cooldown(),
            Some(Duration::from_secs(60))
        );
        assert_eq!(
            describe_netease_code(-460).cooldown(),
            Some(Duration::from_secs(300))
        );
        assert_eq!(describe_netease_code(200).cooldown(), None);
    }

    #[test]
    fn error_display_carries_code() {
        assert_eq!(
            format!("{}", describe_netease_code(-460)),
            "操作被风控拦截，请稍后再试（code=-460）"
        );
        let transport = describe_transport_error("network error: dns");
        let rendered = format!("{transport}");
        assert!(rendered.contains("code=none"), "got {rendered}");
        assert!(rendered.contains("网络异常"), "got {rendered}");
        assert_eq!(describe_transport_error("").message, "网络异常，请稍后重试");
        assert!(transport.code.is_none());
    }

    // -----------------------------------------------------------------
    // Write reply judgement + key derivation
    // -----------------------------------------------------------------

    #[test]
    fn write_response_ok_requires_200_and_no_data_false() {
        assert!(evaluate_write_response(&json!({"code": 200, "data": {"done": true}})).is_ok());
        assert!(evaluate_write_response(&json!({"code": 200, "data": {"trackIds": []}})).is_ok());
        // 无 code 字段按已受理处理
        assert!(evaluate_write_response(&json!({"data": {}})).is_ok());

        let silent = json!({"code": 200, "data": false});
        assert!(write_response_data_false(&silent));
        let err = evaluate_write_response(&silent).unwrap_err();
        assert_eq!(err.code, Some(200));
        assert_eq!(err.message, "操作未生效，请重试");
        assert!(!err.retryable);
        assert_eq!(retry_class_for_error(&err), RetryClass::Fatal);

        assert!(!write_response_data_false(&json!({"code": 200, "data": 0})));
        assert!(!write_response_data_false(&json!({"code": 200})));
        // data=false 即使没有 code 字段也算失败（静默失败优先于兜底成功）
        let no_code_silent = evaluate_write_response(&json!({"data": false})).unwrap_err();
        assert_eq!(no_code_silent.code, None);
        assert!(!no_code_silent.retryable);

        let denied = evaluate_write_response(&json!({"code": 301})).unwrap_err();
        assert_eq!(denied.action, ErrorAction::Logout);
        let suspect = evaluate_write_response(&json!({"code": 502})).unwrap_err();
        assert!(suspect.needs_readback());
        let replay = evaluate_write_response(&json!({"code": 512})).unwrap_err();
        assert!(replay.needs_replay());

        // 字符串形态的 code 同样能读
        assert_eq!(response_code(&json!({"code": "301"})), Some(301));
        assert_eq!(response_code(&json!({"code": "not-a-number"})), None);
        assert_eq!(response_code(&json!({"data": {}})), None);
    }

    #[test]
    fn write_key_includes_operation_and_resource() {
        assert_eq!(
            write_key_for("/weapi/playlist/manipulate/tracks", &json!({"pid": 42, "op": "add"})),
            "manipulate_tracks:42"
        );
        assert_eq!(
            write_key_for("/weapi/playlist/create", &json!({"name": "demo"})),
            "playlist_create"
        );
        // 绝对 URL 与 query 不影响 key 形态
        assert_eq!(
            write_key_for(
                "https://music.163.com/weapi/album/sub?csrf_token=abc",
                &json!({"id": 7})
            ),
            "album_sub:7"
        );
        // 数组型 id 展开成逗号列表
        assert_eq!(
            write_key_for("/weapi/playlist/manipulate/tracks", &json!({"pid": 1, "trackIds": [3, 4]})),
            "manipulate_tracks:1"
        );
    }
}

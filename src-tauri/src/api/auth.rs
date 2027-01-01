//! QR-code login flow and account profile.
//!
//! Official NetEase Web/PC QR endpoints:
//! - `/weapi/login/qrcode/unikey` (`type: 1`)
//! - QR URL: `https://music.163.com/login?codekey=<unikey>`
//! - `/weapi/login/qrcode/client/login` (`key`, `type: 1`)
//! - `/weapi/w/nuser/account/get`

use serde_json::{json, Value};

use crate::api::client::ApiClient;
use crate::api::models::{QrSession, QrStatus, UserProfile};

const QR_UNIKEY_PATH: &str = "/weapi/login/qrcode/unikey";
const QR_CHECK_PATH: &str = "/weapi/login/qrcode/client/login";
const ACCOUNT_PATH: &str = "/weapi/w/nuser/account/get";
const QR_TYPE: u8 = 1;

fn data_field<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    v.get(key).or_else(|| v.get("data").and_then(|d| d.get(key)))
}

fn is_cookie_attribute(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "path" | "domain" | "expires" | "max-age" | "samesite" | "httponly" | "secure" | "priority"
    )
}

pub fn build_qr_login_url(unikey: &str) -> String {
    format!("https://music.163.com/login?codekey={unikey}")
}

/// Step 1: fetch a fresh QR unikey from NetEase and build the scannable login URL.
pub async fn qr_create(client: &ApiClient) -> Result<QrSession, String> {
    let key_resp = client
        .post_weapi(QR_UNIKEY_PATH, json!({ "type": QR_TYPE }))
        .await?;
    let code = key_resp.get("code").and_then(|v| v.as_i64()).unwrap_or(200);
    if code != 200 {
        let msg = key_resp
            .get("message")
            .or_else(|| key_resp.get("msg"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        return Err(format!("qr unikey failed: code={code} {msg}"));
    }
    let unikey = data_field(&key_resp, "unikey")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .ok_or_else(|| format!("qr key missing unikey: {key_resp}"))?;

    let url = build_qr_login_url(&unikey);
    Ok(QrSession { key: unikey, url })
}

/// Step 2: poll the QR login state. Code 803 finalizes cookies + profile silently.
pub async fn qr_check(client: &ApiClient, key: &str) -> Result<QrStatus, String> {
    let resp = client
        .post_weapi(QR_CHECK_PATH, json!({ "key": key, "type": QR_TYPE }))
        .await?;
    let code = resp.get("code").and_then(|v| v.as_i64()).unwrap_or(-1) as i32;
    let message = resp
        .get("message")
        .or_else(|| resp.get("msg"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    // Primary cookies arrive via HTTP Set-Cookie (handled in post_weapi -> merge_set_cookie).
    // Some proxy/gateway responses also echo a cookie string in JSON on 803; parse defensively.
    if code == 803 {
        if let Some(cookie) = resp.get("cookie").and_then(|v| v.as_str()) {
            let pairs: Vec<(String, String)> = cookie
                .split(';')
                .filter_map(|part| {
                    let (k, v) = part.trim().split_once('=')?;
                    let k = k.trim();
                    let v = v.trim();
                    if k.is_empty() || v.is_empty() || is_cookie_attribute(k) {
                        None
                    } else {
                        Some((k.to_string(), v.to_string()))
                    }
                })
                .collect();
            if !pairs.is_empty() {
                let refs: Vec<(&str, &str)> = pairs
                    .iter()
                    .map(|(k, v)| (k.as_str(), v.as_str()))
                    .collect();
                client.set_cookies(&refs);
            }
        }
    }

    let mut status_text = match code {
        800 => "二维码已过期",
        801 => "等待扫码",
        802 => "已扫码，请在手机上确认",
        803 => "登录成功",
        502 => "请求过于频繁，请稍后再试",
        _ => "二维码状态未知",
    }
    .to_string();

    let mut logged_in = false;
    let mut profile = None;
    if code == 803 {
        logged_in = client.is_logged_in();
        if logged_in {
            match fetch_account(client).await {
                Ok(p) => {
                    client.set_profile(Some(p.clone()));
                    profile = Some(p);
                }
                Err(err) => {
                    eprintln!("[auth] account fetch after QR failed: {err}");
                }
            }
        } else {
            status_text = "登录凭证未下发，请重试".to_string();
        }
    }
    if !message.is_empty() && code != 803 {
        eprintln!("[auth] qr_check code={code} message={message}");
    }

    Ok(QrStatus {
        code,
        status: status_text.clone(),
        message: if !message.is_empty() && code != 801 && code != 802 && code != 803 {
            format!("{status_text}（{message}）")
        } else {
            status_text
        },
        logged_in,
        profile,
    })
}

/// Step 4: map `/user/account` into the internal `UserProfile`.
pub async fn fetch_account(client: &ApiClient) -> Result<UserProfile, String> {
    let resp = client.post_weapi(ACCOUNT_PATH, json!({})).await?;
    let code = resp.get("code").and_then(|v| v.as_i64()).unwrap_or(200);
    if code != 200 {
        return Err(format!(
            "account query failed: code={} msg={}",
            code,
            resp.get("message").and_then(|v| v.as_str()).unwrap_or("")
        ));
    }
    let profile = resp
        .get("profile")
        .filter(|v| v.is_object())
        .cloned()
        .or_else(|| {
            resp.get("account")
                .and_then(|a| a.get("profile"))
                .filter(|v| v.is_object())
                .cloned()
        });
    let is_anonymous = resp
        .get("account")
        .and_then(|a| a.get("anonimousUser"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let profile = match profile {
        Some(p) => p,
        None => {
            if is_anonymous {
                return Err("session expired: code=301 anonymous account".to_string());
            }
            return Err("account response has no profile".to_string());
        }
    };

    let user_id = profile
        .get("userId")
        .and_then(|v| v.as_u64())
        .or_else(|| resp.get("account").and_then(|a| a.get("id")).and_then(|v| v.as_u64()))
        .unwrap_or(0);
    let nickname = profile
        .get("nickname")
        .and_then(|v| v.as_str())
        .unwrap_or("网易云用户")
        .to_string();
    let avatar_url = profile
        .get("avatarUrl")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let vip_type = profile
        .get("vipType")
        .and_then(|v| v.as_i64())
        .unwrap_or(0) as i32;
    let signature = profile
        .get("signature")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let red_vip_level = profile
        .get("vipRights")
        .and_then(|r| r.get("redVipLevel"))
        .or_else(|| profile.get("redVipLevel"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0) as i32;

    Ok(UserProfile {
        user_id,
        nickname,
        avatar_url,
        vip_type,
        signature,
        red_vip_level,
    })
}

/// Logout locally: drop cookies + encrypted session file.
pub fn logout(client: &ApiClient) {
    client.clear_session();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn data_field_supports_top_level_and_nested() {
        let a = json!({"unikey": "k1"});
        let b = json!({"data": {"unikey": "k2"}});
        assert_eq!(data_field(&a, "unikey").unwrap(), "k1");
        assert_eq!(data_field(&b, "unikey").unwrap(), "k2");
    }

    #[test]
    fn qr_url_matches_official_codekey_format() {
        assert_eq!(
            build_qr_login_url("abc-123"),
            "https://music.163.com/login?codekey=abc-123"
        );
        assert!(is_cookie_attribute("HttpOnly"));
        assert!(is_cookie_attribute("Path"));
        assert!(!is_cookie_attribute("MUSIC_U"));
        assert!(!is_cookie_attribute("__csrf"));
    }

    #[tokio::test]
    #[ignore = "live network check against music.163.com"]
    async fn live_qr_unikey_and_check_returns_801() {
        let dir = std::env::temp_dir().join(format!(
            "furina-ncm-live-qr-{}",
            std::process::id()
        ));
        let _ = std::fs::create_dir_all(&dir);
        let client = ApiClient::new(&dir);
        let session = qr_create(&client).await.expect("qr_create should succeed");
        assert!(!session.key.is_empty(), "unikey must not be empty");
        assert_eq!(
            session.url,
            format!("https://music.163.com/login?codekey={}", session.key)
        );
        let status = qr_check(&client, &session.key)
            .await
            .expect("qr_check should succeed");
        println!(
            "LIVE QR CHECK: key={} url={} code={} status={} message={}",
            session.key, session.url, status.code, status.status, status.message
        );
        assert_eq!(
            status.code, 801,
            "fresh unikey must return 801 (waiting for scan), got {:?}",
            status
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}

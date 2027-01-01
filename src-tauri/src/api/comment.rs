//! Read-only NetEase Cloud Music comments (songs / playlists / albums).
//!
//! Protocol adapter layer:
//! - primary path: eapi `/eapi/v2/resource/comments` via `ApiClient::post_eapi_app`
//! - legacy fallback: weapi `/weapi/v1/resource/comments/{threadId}` (root-shaped
//!   response, may omit `code`)
//! - floor replies: weapi `/weapi/resource/comment/floor/get`
//!
//! Rules:
//! - every mapper tolerates missing / mistyped upstream fields and never panics;
//! - NO automatic retries anywhere; a single call == a single HTTP request per path;
//! - risk / auth / parameter business codes (301, 250, -460, 460, 405, 503, 400, ...)
//!   are returned as errors immediately and are NEVER downgraded to the legacy API;
//! - only transport / structure failures (or business code 404) fall back to legacy,
//!   once and only once.

use std::collections::HashSet;

use chrono::{Local, TimeZone};
use serde_json::{json, Value};

use crate::api::client::ApiClient;
use crate::api::models::{
    CommentBeReplied, CommentItem, CommentPage, CommentResourceKind, CommentSort, CommentUser,
};

pub const EAPI_HOST: &str = "https://interfacepc.music.163.com";
pub const EAPI_LIST_PATH: &str = "/eapi/v2/resource/comments";
pub const WEAPI_LEGACY_BASE: &str = "/weapi/v1/resource/comments";
pub const WEAPI_FLOOR_PATH: &str = "/weapi/resource/comment/floor/get";

/// Default page size and hard upper bound (kept small to avoid risk control).
pub const DEFAULT_LIMIT: u32 = 20;
pub const MAX_LIMIT: u32 = 50;

// ---------------------------------------------------------------------------
// Thread ids & cursors
// ---------------------------------------------------------------------------

/// Map a resource kind + numeric id to the upstream `threadId`.
pub fn thread_id(kind: CommentResourceKind, resource_id: u64) -> String {
    match kind {
        CommentResourceKind::Song => format!("R_SO_4_{resource_id}"),
        CommentResourceKind::Playlist => format!("A_PL_0_{resource_id}"),
        CommentResourceKind::Album => format!("R_AL_3_{resource_id}"),
    }
}

/// Opaque cursor format: `p{page}|{upstream}`. The frontend only echoes it back.
pub fn encode_cursor(page: u32, upstream: &str) -> String {
    format!("p{}|{}", page.max(1), upstream)
}

/// Decode an opaque list cursor. An explicit `page` argument always wins over the
/// page embedded in the cursor. An unparsable cursor is treated as page 1 with the
/// raw cursor string as `upstream`; a missing cursor yields `(1, "0")`.
pub fn decode_cursor(cursor: Option<&str>, page: Option<u32>) -> (u32, String) {
    let mut parsed_page: u32 = 1;
    let mut upstream = "0".to_string();
    if let Some(raw) = cursor {
        let raw = raw.trim();
        if !raw.is_empty() {
            let parsed = raw.strip_prefix('p').and_then(|rest| {
                rest.split_once('|').and_then(|(p, u)| {
                    p.parse::<u32>()
                        .ok()
                        .filter(|n| *n >= 1)
                        .map(|n| (n, u))
                })
            });
            match parsed {
                Some((n, u)) => {
                    parsed_page = n;
                    upstream = if u.trim().is_empty() {
                        "0".to_string()
                    } else {
                        u.to_string()
                    };
                }
                None => {
                    parsed_page = 1;
                    upstream = raw.to_string();
                }
            }
        }
    }
    let page_no = page.filter(|p| *p >= 1).unwrap_or(parsed_page);
    (page_no, upstream)
}

/// Decode an opaque floor cursor (`p{page}|{time}`) but also accept a bare time
/// string (legacy callers). Returns `(page, time_string)` where time defaults to "-1".
fn decode_floor_cursor(cursor: Option<&str>, page: Option<u32>) -> (u32, String) {
    let mut parsed_page: u32 = 1;
    let mut time_str = "-1".to_string();
    if let Some(raw) = cursor {
        let raw = raw.trim();
        if !raw.is_empty() {
            let mut handled = false;
            if let Some(rest) = raw.strip_prefix('p') {
                if let Some((p, t)) = rest.split_once('|') {
                    handled = true;
                    if let Ok(n) = p.parse::<u32>() {
                        if n >= 1 {
                            parsed_page = n;
                        }
                    }
                    time_str = if t.trim().is_empty() {
                        "-1".to_string()
                    } else {
                        t.to_string()
                    };
                } else if let Ok(n) = rest.parse::<u32>() {
                    // `p2` without a time part: page only, first-screen time.
                    parsed_page = n.max(1);
                    time_str = "-1".to_string();
                    handled = true;
                }
            }
            if !handled {
                time_str = raw.to_string();
            }
        }
    }
    let page_no = page.filter(|p| *p >= 1).unwrap_or(parsed_page);
    (page_no, time_str)
}

// ---------------------------------------------------------------------------
// Request parameter builders (plaintext, before encryption)
// ---------------------------------------------------------------------------

/// eapi unified comment list params.
///
/// - Recommend: `sortType = 99`, cursor is always `"0"` (only `pageNo` advances)
/// - Hot: `sortType = 2`, cursor is always `"0"`
/// - Latest: `sortType = 3`, cursor is the upstream cursor from the previous page
///   (or `"0"` when empty)
pub fn build_comment_list_params(
    thread_id: &str,
    sort: CommentSort,
    page: u32,
    upstream_cursor: &str,
    limit: u32,
) -> Value {
    let limit = limit.clamp(1, MAX_LIMIT);
    let sort_type: u32 = match sort {
        CommentSort::Recommend => 99,
        CommentSort::Hot => 2,
        CommentSort::Latest => 3,
    };
    let cursor = match sort {
        CommentSort::Latest => {
            let trimmed = upstream_cursor.trim();
            if trimmed.is_empty() {
                "0"
            } else {
                trimmed
            }
        }
        CommentSort::Recommend | CommentSort::Hot => "0",
    };
    json!({
        "threadId": thread_id,
        "pageNo": page.max(1),
        "showInner": true,
        "pageSize": limit,
        "cursor": cursor,
        "sortType": sort_type,
    })
}

/// Floor replies params. First screen uses `time = -1`; later pages pass the
/// upstream `time` (or the cursor's upstream part parsed as i64, else -1).
pub fn build_comment_floor_params(
    thread_id: &str,
    parent_comment_id: u64,
    time: i64,
    limit: u32,
) -> Value {
    let limit = limit.clamp(1, MAX_LIMIT);
    json!({
        "parentCommentId": parent_comment_id,
        "threadId": thread_id,
        "time": time,
        "limit": limit,
    })
}

/// Legacy `/weapi/v1/resource/comments/{threadId}` params. `rid` is the numeric
/// resource id (the threadId is already part of the URL path).
pub fn build_legacy_list_params(
    rid: u64,
    limit: u32,
    offset: u32,
    before_time: i64,
) -> Value {
    let limit = limit.clamp(1, MAX_LIMIT);
    json!({
        "rid": rid,
        "limit": limit,
        "offset": offset,
        "beforeTime": before_time,
    })
}

// ---------------------------------------------------------------------------
// Loose JSON helpers (all Option-based, never panic)
// ---------------------------------------------------------------------------

fn value_as_i64_opt(v: &Value) -> Option<i64> {
    match v {
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Some(i)
            } else if let Some(u) = n.as_u64() {
                Some(u.min(i64::MAX as u64) as i64)
            } else {
                n.as_f64()
                    .filter(|f| f.is_finite())
                    .map(|f| f as i64)
            }
        }
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                return None;
            }
            if let Ok(i) = t.parse::<i64>() {
                Some(i)
            } else if let Ok(u) = t.parse::<u64>() {
                Some(u.min(i64::MAX as u64) as i64)
            } else {
                t.parse::<f64>()
                    .ok()
                    .filter(|f| f.is_finite())
                    .map(|f| f as i64)
            }
        }
        _ => None,
    }
}

fn value_as_u64_opt(v: &Value) -> Option<u64> {
    match v {
        Value::Number(n) => {
            if let Some(u) = n.as_u64() {
                Some(u)
            } else if let Some(i) = n.as_i64() {
                if i >= 0 {
                    Some(i as u64)
                } else {
                    None
                }
            } else {
                n.as_f64()
                    .filter(|f| f.is_finite() && *f >= 0.0)
                    .map(|f| f as u64)
            }
        }
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                return None;
            }
            if let Ok(u) = t.parse::<u64>() {
                Some(u)
            } else if let Ok(i) = t.parse::<i64>() {
                if i >= 0 {
                    Some(i as u64)
                } else {
                    None
                }
            } else {
                t.parse::<f64>()
                    .ok()
                    .filter(|f| f.is_finite() && *f >= 0.0)
                    .map(|f| f as u64)
            }
        }
        _ => None,
    }
}

fn value_as_u32_opt(v: &Value) -> Option<u32> {
    value_as_u64_opt(v).map(|n| n.min(u32::MAX as u64) as u32)
}

/// Accepts bool, 0/1 (or any non-zero number), and "true"/"false"/"1"/"0" strings.
fn value_as_bool_opt(v: &Value) -> Option<bool> {
    match v {
        Value::Bool(b) => Some(*b),
        Value::Number(n) => n
            .as_i64()
            .map(|i| i != 0)
            .or_else(|| n.as_f64().filter(|f| f.is_finite()).map(|f| f != 0.0)),
        Value::String(s) => match s.trim().to_ascii_lowercase().as_str() {
            "true" | "1" => Some(true),
            "false" | "0" => Some(false),
            _ => None,
        },
        _ => None,
    }
}

/// Upstream cursor value: non-empty string, or number converted to string.
fn cursor_string(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                None
            } else {
                Some(t.to_string())
            }
        }
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn extract_msg(resp: &Value) -> String {
    resp.get("msg")
        .and_then(|v| v.as_str())
        .or_else(|| resp.get("message").and_then(|v| v.as_str()))
        .unwrap_or("")
        .trim()
        .to_string()
}

// ---------------------------------------------------------------------------
// Error classification
// ---------------------------------------------------------------------------

/// Translate an upstream business code into a readable Chinese error message.
pub fn comment_code_error(code: i64, msg: &str, context: &str) -> String {
    let msg = msg.trim();
    let base = match code {
        301 => format!("登录状态已失效或需要登录，请重新登录后再试（{context}，code=301）"),
        250 | -460 | 460 => {
            format!("请求触发风控或操作过于频繁，已停止自动加载，请稍后再试（{context}，code={code}）")
        }
        405 => format!("请求被限流或触发风控，请稍后再试（{context}，code=405）"),
        503 => format!("服务繁忙或访问过于频繁，请稍后手动重试（{context}，code=503）"),
        400 => format!("内容或资源参数无效（{context}，code=400）"),
        404 => format!("评论资源不存在或不可见（{context}，code=404）"),
        _ => {
            if msg.is_empty() {
                format!("{context}失败（code={code}）")
            } else {
                format!("{context}失败（code={code}）：{msg}")
            }
        }
    };
    match code {
        301 | 250 | -460 | 460 | 405 | 503 | 400 | 404 => {
            if msg.is_empty() {
                base
            } else {
                format!("{base}：{msg}")
            }
        }
        _ => base,
    }
}

/// Codes that mean "risk control / rate limited": never retry, never downgrade.
pub fn is_risk_code(code: i64) -> bool {
    matches!(code, 250 | -460 | 460 | 405 | 503)
}

// ---------------------------------------------------------------------------
// Field mapping
// ---------------------------------------------------------------------------

fn format_time_ms(ms: i64) -> String {
    if ms <= 0 {
        return String::new();
    }
    match Local.timestamp_millis_opt(ms).single() {
        Some(dt) => dt.format("%Y-%m-%d %H:%M").to_string(),
        None => String::new(),
    }
}

fn map_comment_user(raw: Option<&Value>) -> CommentUser {
    let Some(obj) = raw.and_then(|v| v.as_object()) else {
        return CommentUser {
            user_id: 0,
            nickname: "未知用户".to_string(),
            avatar_url: String::new(),
            vip_type: 0,
        };
    };
    let user_id = obj.get("userId").and_then(value_as_u64_opt).unwrap_or(0);
    let raw_nick = obj
        .get("nickname")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let nickname = if raw_nick.trim().is_empty() {
        "未知用户".to_string()
    } else {
        raw_nick.to_string()
    };
    let mut avatar_url = obj
        .get("avatarUrl")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .unwrap_or_default();
    if avatar_url.starts_with("http://") {
        avatar_url = format!("https://{}", &avatar_url["http://".len()..]);
    }
    let vip_type = obj
        .get("vipType")
        .and_then(value_as_i64_opt)
        .or_else(|| {
            obj.get("vipRights")
                .and_then(|v| v.get("vipType"))
                .and_then(value_as_i64_opt)
        })
        .map(|v| v.clamp(i32::MIN as i64, i32::MAX as i64) as i32)
        .unwrap_or(0);
    CommentUser {
        user_id,
        nickname,
        avatar_url,
        vip_type,
    }
}

fn map_be_replied(raw: &Value) -> Option<CommentBeReplied> {
    let obj = raw.as_object()?;
    let comment_id = obj
        .get("beRepliedCommentId")
        .and_then(value_as_u64_opt)
        .or_else(|| obj.get("commentId").and_then(value_as_u64_opt))
        .unwrap_or(0);
    let user = obj.get("user").and_then(|v| v.as_object());
    let user_id = user
        .and_then(|u| u.get("userId"))
        .and_then(value_as_u64_opt)
        .unwrap_or(0);
    let nickname = user
        .and_then(|u| u.get("nickname"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let content = obj
        .get("content")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let status = obj.get("status").and_then(value_as_i64_opt);
    let deleted = status == Some(-5) || content.trim().is_empty();
    Some(CommentBeReplied {
        comment_id,
        user_id,
        nickname,
        content,
        deleted,
    })
}

fn map_ip_location(v: Option<&Value>) -> String {
    match v {
        Some(Value::Object(map)) => map
            .get("location")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string(),
        Some(Value::String(s)) => s.clone(),
        _ => String::new(),
    }
}

/// Map one raw upstream comment object into the stable DTO. Never fails: missing
/// or mistyped fields fall back to sensible defaults.
pub fn map_comment_item(raw: &Value) -> CommentItem {
    let obj = raw.as_object();
    let field = |key: &str| -> Option<&Value> {
        obj.and_then(|o| o.get(key)).filter(|v| !v.is_null())
    };

    let comment_id = field("commentId")
        .and_then(value_as_u64_opt)
        .unwrap_or(0);

    // Keep `content` verbatim (including "[大哭]" style emoji placeholders); only
    // fall back to the raw `richContent` string when `content` is not a string.
    let content = field("content")
        .and_then(|v| v.as_str())
        .or_else(|| field("richContent").and_then(|v| v.as_str()))
        .unwrap_or("")
        .to_string();

    let time = field("time")
        .and_then(value_as_i64_opt)
        .unwrap_or(0)
        .max(0);

    let time_str = field("timeStr")
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .unwrap_or_else(|| format_time_ms(time));

    let liked_count = field("likedCount")
        .and_then(value_as_u32_opt)
        .unwrap_or(0);

    let liked = field("liked").and_then(value_as_bool_opt).unwrap_or(false);

    let reply_count = field("replyCount")
        .and_then(value_as_u32_opt)
        .or_else(|| {
            field("showFloorComment")
                .and_then(|v| v.get("replyCount"))
                .and_then(value_as_u32_opt)
        })
        .or_else(|| {
            field("showFloorComment")
                .and_then(|v| v.get("showReplyCount"))
                .and_then(value_as_u32_opt)
        })
        .unwrap_or(0);

    let ip_location = map_ip_location(field("ipLocation"));

    let user = map_comment_user(field("user"));

    let be_replied = field("beReplied")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(map_be_replied).collect())
        .unwrap_or_default();

    CommentItem {
        comment_id,
        content,
        time,
        time_str,
        liked_count,
        liked,
        reply_count,
        ip_location,
        user,
        be_replied,
    }
}

/// Map a raw comments array: only objects, deduplicated by commentId (order kept).
fn map_comments_array(raw: &[Value]) -> Vec<CommentItem> {
    let mut seen: HashSet<u64> = HashSet::new();
    let mut out = Vec::with_capacity(raw.len());
    for item in raw {
        if !item.is_object() {
            continue;
        }
        let mapped = map_comment_item(item);
        if seen.insert(mapped.comment_id) {
            out.push(mapped);
        }
    }
    out
}

fn parse_code_strict(resp: &Value, missing_msg: &str, bad_msg: &str) -> Result<i64, String> {
    match resp.get("code") {
        Some(v) => value_as_i64_opt(v).ok_or_else(|| bad_msg.to_string()),
        None => Err(missing_msg.to_string()),
    }
}

fn has_root_comments_array(resp: &Value) -> bool {
    resp.get("comments").map(|v| v.is_array()).unwrap_or(false)
        || resp
            .get("hotComments")
            .map(|v| v.is_array())
            .unwrap_or(false)
}

// ---------------------------------------------------------------------------
// Response mapping: unified list
// ---------------------------------------------------------------------------

/// Map an eapi unified comment list response. Strict: `code` must exist and be
/// parseable as i64; `code != 200` becomes a readable error.
pub fn map_comment_list(
    resp: &Value,
    sort: CommentSort,
    page: u32,
    limit: u32,
    prev_upstream: Option<&str>,
) -> Result<CommentPage, String> {
    if !resp.is_object() {
        return Err("评论列表响应格式异常：缺少 comments".to_string());
    }
    let code = parse_code_strict(
        resp,
        "评论列表响应格式异常：缺少业务码 code",
        "评论列表响应格式异常：业务码无法解析",
    )?;
    if code != 200 {
        return Err(comment_code_error(code, &extract_msg(resp), "评论列表"));
    }
    map_comment_list_inner(resp, sort, page, limit, prev_upstream)
}

/// Map a legacy weapi list response. The old API may omit `code`; in that case a
/// root-level `comments` / `hotComments` array is treated as success. A present
/// `code != 200` is an error.
pub fn map_legacy_comment_list(
    resp: &Value,
    sort: CommentSort,
    page: u32,
    limit: u32,
    prev_upstream: Option<&str>,
) -> Result<CommentPage, String> {
    if !resp.is_object() {
        return Err("评论列表响应格式异常：缺少 comments".to_string());
    }
    if let Some(code_val) = resp.get("code") {
        if !code_val.is_null() {
            let code = value_as_i64_opt(code_val)
                .ok_or_else(|| "评论列表响应格式异常：业务码无法解析".to_string())?;
            if code != 200 {
                return Err(comment_code_error(code, &extract_msg(resp), "评论列表"));
            }
        }
    }
    if !has_root_comments_array(resp) {
        return Err("评论列表响应格式异常：缺少 comments".to_string());
    }
    map_comment_list_inner(resp, sort, page, limit, prev_upstream)
}

fn map_comment_list_inner(
    resp: &Value,
    sort: CommentSort,
    page: u32,
    limit: u32,
    prev_upstream: Option<&str>,
) -> Result<CommentPage, String> {
    let root = resp;
    let data = root
        .get("data")
        .filter(|v| v.is_object())
        .unwrap_or(root);

    let raw_comments = data
        .get("comments")
        .and_then(|v| v.as_array())
        .or_else(|| data.get("hotComments").and_then(|v| v.as_array()))
        .or_else(|| root.get("comments").and_then(|v| v.as_array()))
        .or_else(|| root.get("hotComments").and_then(|v| v.as_array()))
        .ok_or_else(|| "评论列表响应格式异常：缺少 comments".to_string())?;

    let comments = map_comments_array(raw_comments);

    let total_count = data
        .get("totalCount")
        .and_then(value_as_u64_opt)
        .or_else(|| root.get("totalCount").and_then(value_as_u64_opt))
        .or_else(|| root.get("total").and_then(value_as_u64_opt))
        .unwrap_or(0);

    let explicit_more = data
        .get("hasMore")
        .and_then(value_as_bool_opt)
        .or_else(|| root.get("hasMore").and_then(value_as_bool_opt))
        .or_else(|| data.get("more").and_then(value_as_bool_opt))
        .or_else(|| root.get("more").and_then(value_as_bool_opt));

    let page = page.max(1);
    let computed_more = if comments.is_empty() {
        false
    } else if total_count > 0 {
        (page as u64).saturating_mul(limit as u64) < total_count
    } else {
        false
    };
    let mut has_more = explicit_more.unwrap_or(computed_more);

    // Upstream cursor from this response ("0" means "none").
    let upstream_resp = data
        .get("cursor")
        .and_then(cursor_string)
        .or_else(|| root.get("cursor").and_then(cursor_string))
        .filter(|s| s != "0");

    let next_cursor: Option<String> = match sort {
        CommentSort::Recommend | CommentSort::Hot => {
            if has_more {
                Some(encode_cursor(
                    page.saturating_add(1),
                    upstream_resp.as_deref().unwrap_or("0"),
                ))
            } else {
                None
            }
        }
        CommentSort::Latest => {
            // Latest: prefer the upstream cursor; otherwise use the last comment's
            // timestamp as the next cursor. An empty / missing / non-advancing
            // upstream forces pagination to stop (prevents infinite loops).
            let latest_up = upstream_resp.clone().or_else(|| {
                if comments.is_empty() {
                    None
                } else {
                    comments
                        .last()
                        .map(|c| c.time.to_string())
                        .filter(|s| s != "0")
                }
            });
            let up = latest_up.filter(|s| !s.is_empty() && s != "0");
            let prev = prev_upstream
                .map(str::trim)
                .filter(|p| !p.is_empty() && *p != "0");
            let stalled = match (up.as_deref(), prev) {
                (Some(u), Some(p)) => u == p,
                _ => false,
            };
            if up.is_none() || stalled {
                has_more = false;
            }
            if has_more {
                up.map(|u| encode_cursor(page.saturating_add(1), &u))
            } else {
                None
            }
        }
    };

    Ok(CommentPage {
        total_count,
        has_more,
        cursor: next_cursor,
        comments,
    })
}

// ---------------------------------------------------------------------------
// Response mapping: floor replies
// ---------------------------------------------------------------------------

/// Map a floor replies response. Strict: `code` must exist and equal 200.
pub fn map_comment_floor(
    resp: &Value,
    page: u32,
    limit: u32,
    prev_time: Option<i64>,
) -> Result<CommentPage, String> {
    if !resp.is_object() {
        return Err("楼层回复响应格式异常：缺少 comments".to_string());
    }
    let code = parse_code_strict(
        resp,
        "楼层回复响应格式异常：缺少业务码 code",
        "楼层回复响应格式异常：业务码无法解析",
    )?;
    if code != 200 {
        return Err(comment_code_error(code, &extract_msg(resp), "楼层回复"));
    }

    let root = resp;
    let data = root
        .get("data")
        .filter(|v| v.is_object())
        .unwrap_or(root);

    let raw_comments = data
        .get("comments")
        .and_then(|v| v.as_array())
        .or_else(|| root.get("comments").and_then(|v| v.as_array()))
        .ok_or_else(|| "楼层回复响应格式异常：缺少 comments".to_string())?;

    let comments = map_comments_array(raw_comments);

    let total_count = data
        .get("totalCount")
        .and_then(value_as_u64_opt)
        .or_else(|| root.get("totalCount").and_then(value_as_u64_opt))
        .or_else(|| root.get("total").and_then(value_as_u64_opt))
        .unwrap_or(0);

    let explicit_more = data
        .get("more")
        .and_then(value_as_bool_opt)
        .or_else(|| data.get("hasMore").and_then(value_as_bool_opt))
        .or_else(|| root.get("more").and_then(value_as_bool_opt))
        .or_else(|| root.get("hasMore").and_then(value_as_bool_opt));

    let page = page.max(1);
    let computed_more = if comments.is_empty() {
        false
    } else if total_count > 0 {
        (page as u64).saturating_mul(limit as u64) < total_count
    } else {
        comments.len() == limit as usize
    };
    let mut has_more = explicit_more.unwrap_or(computed_more);

    let next_up = data
        .get("time")
        .and_then(cursor_string)
        .or_else(|| data.get("cursor").and_then(cursor_string))
        .or_else(|| comments.last().map(|c| c.time.to_string()));

    let valid = matches!(next_up.as_deref(), Some(s) if !s.is_empty() && s != "-1" && s != "0");
    let stalled = match (prev_time, next_up.as_deref()) {
        (Some(p), Some(s)) => s == p.to_string(),
        _ => false,
    };

    let next_cursor = if comments.is_empty() || !valid || stalled {
        has_more = false;
        None
    } else if has_more {
        next_up.map(|s| encode_cursor(page.saturating_add(1), &s))
    } else {
        None
    };

    Ok(CommentPage {
        total_count,
        has_more,
        cursor: next_cursor,
        comments,
    })
}

// ---------------------------------------------------------------------------
// Async entry points
// ---------------------------------------------------------------------------

fn validate_resource(resource_id: u64) -> Result<(), String> {
    if resource_id == 0 {
        return Err("评论资源参数无效：resourceId 必须大于 0".to_string());
    }
    Ok(())
}

/// Read one page of comments for a song / playlist / album.
///
/// Primary: eapi unified list on `interfacepc.music.163.com`.
/// Fallback (exactly once): legacy weapi list when the eapi transport fails, the
/// business code is 404, or the eapi response structure cannot be mapped.
/// Risk / auth / parameter codes never fall back and never retry.
pub async fn comment_list(
    client: &ApiClient,
    kind: CommentResourceKind,
    resource_id: u64,
    sort: CommentSort,
    cursor: Option<String>,
    page: Option<u32>,
    limit: Option<u32>,
) -> Result<CommentPage, String> {
    validate_resource(resource_id)?;
    let limit = limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT);
    let (page_no, upstream) = decode_cursor(cursor.as_deref(), page);
    let page_no = page_no.max(1);
    let tid = thread_id(kind, resource_id);
    let params = build_comment_list_params(&tid, sort, page_no, &upstream, limit);

    // ---- primary: eapi unified list (single request, no retry) ----
    let mut fallback_reason: Option<String> = None;
    match client
        .post_eapi_app(EAPI_HOST, EAPI_LIST_PATH, params)
        .await
    {
        Ok(resp) => {
            let code_opt = resp.get("code").and_then(value_as_i64_opt);
            let mut try_map = false;
            match code_opt {
                Some(200) => try_map = true,
                Some(404) => {
                    // Resource not found on the new path: legacy may still serve it.
                    fallback_reason = Some(comment_code_error(
                        404,
                        &extract_msg(&resp),
                        "评论列表",
                    ));
                }
                Some(code) => {
                    // 301 / 250 / -460 / 460 / 405 / 503 / 400 / anything else:
                    // return immediately, never downgrade.
                    return Err(comment_code_error(code, &extract_msg(&resp), "评论列表"));
                }
                None => {
                    fallback_reason =
                        Some("评论列表响应格式异常：缺少业务码 code".to_string());
                }
            }
            if try_map {
                match map_comment_list(&resp, sort, page_no, limit, Some(upstream.as_str())) {
                    Ok(page) => return Ok(page),
                    Err(err) => fallback_reason = Some(err),
                }
            }
        }
        Err(err) => {
            fallback_reason = Some(err);
        }
    }

    // ---- single fallback: legacy weapi list ----
    let before_time: i64 = if sort == CommentSort::Latest {
        upstream.trim().parse::<i64>().unwrap_or(0)
    } else {
        0
    };
    let offset: u32 = ((page_no as u64 - 1).saturating_mul(limit as u64)).min(u32::MAX as u64)
        as u32;
    let legacy_path = format!("{WEAPI_LEGACY_BASE}/{tid}");
    let legacy_params = build_legacy_list_params(resource_id, limit, offset, before_time);
    match client.post_weapi(&legacy_path, legacy_params).await {
        Ok(resp) => map_legacy_comment_list(&resp, sort, page_no, limit, Some(upstream.as_str())),
        Err(err) => {
            let reason = fallback_reason.unwrap_or_else(|| "新版评论接口不可用".to_string());
            Err(format!("{reason}；降级旧版评论接口也失败：{err}"))
        }
    }
}

/// Read one page of floor replies under a parent comment (weapi only).
///
/// The cursor is the opaque `p{page}|{time}` string produced by `map_comment_floor`;
/// a bare time string is also accepted. A response without `code` but with a
/// `comments` array is treated as success (old API behaviour).
pub async fn comment_floor(
    client: &ApiClient,
    kind: CommentResourceKind,
    resource_id: u64,
    parent_comment_id: u64,
    cursor: Option<String>,
    page: Option<u32>,
    limit: Option<u32>,
) -> Result<CommentPage, String> {
    validate_resource(resource_id)?;
    if parent_comment_id == 0 {
        return Err("评论资源参数无效：parentCommentId 必须大于 0".to_string());
    }
    let limit = limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT);
    let cursor_trimmed = cursor
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let (cursor_page, time_str) = decode_floor_cursor(cursor_trimmed, None);
    let page_no = page.filter(|p| *p >= 1).unwrap_or(cursor_page);
    let time: i64 = time_str.trim().parse::<i64>().unwrap_or(-1);
    let prev_time: Option<i64> = cursor_trimmed.map(|_| time);

    let tid = thread_id(kind, resource_id);
    let params = build_comment_floor_params(&tid, parent_comment_id, time, limit);
    let mut resp = client.post_weapi(WEAPI_FLOOR_PATH, params).await?;

    // Tolerate a missing `code` only when the root is an object carrying comments.
    if resp.is_object() && resp.get("code").is_none() && has_root_comments_array(&resp) {
        if let Some(obj) = resp.as_object_mut() {
            obj.insert("code".to_string(), json!(200));
        }
    }

    map_comment_floor(&resp, page_no, limit, prev_time)
}

// ---------------------------------------------------------------------------
// Unit tests (pure, no network)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn comment(id: u64, time: i64) -> Value {
        json!({
            "commentId": id,
            "content": format!("评论{id}"),
            "time": time,
            "likedCount": 0,
            "user": {"userId": id, "nickname": format!("用户{id}"), "avatarUrl": ""}
        })
    }

    #[test]
    fn thread_id_maps_all_three_kinds() {
        assert_eq!(thread_id(CommentResourceKind::Song, 123), "R_SO_4_123");
        assert_eq!(thread_id(CommentResourceKind::Playlist, 456), "A_PL_0_456");
        assert_eq!(thread_id(CommentResourceKind::Album, 789), "R_AL_3_789");
    }

    #[test]
    fn eapi_list_params_sort_types_and_cursor_rules() {
        let recommend = build_comment_list_params("R_SO_4_1", CommentSort::Recommend, 2, "12345", 20);
        assert_eq!(recommend["threadId"], "R_SO_4_1");
        assert_eq!(recommend["pageNo"], 2);
        assert_eq!(recommend["showInner"], true);
        assert_eq!(recommend["pageSize"], 20);
        assert_eq!(recommend["sortType"], 99);
        assert_eq!(recommend["cursor"], "0");

        let hot = build_comment_list_params("R_SO_4_1", CommentSort::Hot, 1, "999", 20);
        assert_eq!(hot["sortType"], 2);
        assert_eq!(hot["cursor"], "0");

        let latest = build_comment_list_params("R_SO_4_1", CommentSort::Latest, 1, "1700000000000", 20);
        assert_eq!(latest["sortType"], 3);
        assert_eq!(latest["cursor"], "1700000000000");

        let latest_empty = build_comment_list_params("R_SO_4_1", CommentSort::Latest, 1, "", 20);
        assert_eq!(latest_empty["cursor"], "0");

        // limit clamp
        let tiny = build_comment_list_params("R_SO_4_1", CommentSort::Hot, 1, "0", 0);
        assert_eq!(tiny["pageSize"], 1);
        let huge = build_comment_list_params("R_SO_4_1", CommentSort::Hot, 1, "0", 500);
        assert_eq!(huge["pageSize"], 50);
    }

    #[test]
    fn floor_params_and_legacy_params_shapes() {
        let first = build_comment_floor_params("R_SO_4_1", 888, -1, 20);
        assert_eq!(first["parentCommentId"], 888);
        assert_eq!(first["threadId"], "R_SO_4_1");
        assert_eq!(first["time"], -1);
        assert_eq!(first["limit"], 20);
        let next = build_comment_floor_params("R_SO_4_1", 888, 1700000000000i64, 100);
        assert_eq!(next["time"], 1700000000000i64);
        assert_eq!(next["limit"], 50);

        let legacy = build_legacy_list_params(123, 20, 40, 0);
        assert_eq!(legacy["rid"], 123);
        assert_eq!(legacy["limit"], 20);
        assert_eq!(legacy["offset"], 40);
        assert_eq!(legacy["beforeTime"], 0);
    }

    #[test]
    fn cursor_encode_decode_roundtrip_and_page_priority() {
        let encoded = encode_cursor(3, "abc");
        assert_eq!(encoded, "p3|abc");
        assert_eq!(decode_cursor(Some(&encoded), None), (3, "abc".to_string()));
        // explicit page wins
        assert_eq!(decode_cursor(Some(&encoded), Some(7)), (7, "abc".to_string()));
        // missing / empty cursor
        assert_eq!(decode_cursor(None, None), (1, "0".to_string()));
        assert_eq!(decode_cursor(Some("  "), None), (1, "0".to_string()));
        // unparsable cursor: page 1, raw string as upstream
        assert_eq!(decode_cursor(Some("raw-cursor"), None), (1, "raw-cursor".to_string()));
        assert_eq!(
            decode_cursor(Some("p0|xyz"), None),
            (1, "p0|xyz".to_string())
        );
        // upstream containing '|' is preserved after the first separator
        let weird = encode_cursor(2, "a|b");
        assert_eq!(weird, "p2|a|b");
        assert_eq!(decode_cursor(Some(&weird), None), (2, "a|b".to_string()));
    }

    #[test]
    fn floor_cursor_accepts_encoded_and_bare_time() {
        assert_eq!(
            decode_floor_cursor(Some("p3|1700000000000"), None),
            (3, "1700000000000".to_string())
        );
        assert_eq!(
            decode_floor_cursor(Some("1700000000000"), None),
            (1, "1700000000000".to_string())
        );
        assert_eq!(decode_floor_cursor(None, None), (1, "-1".to_string()));
        assert_eq!(
            decode_floor_cursor(Some("p2|-1"), Some(5)),
            (5, "-1".to_string())
        );
    }

    #[test]
    fn maps_new_unified_structure() {
        let resp = json!({
            "code": 200,
            "data": {
                "totalCount": 123,
                "hasMore": true,
                "cursor": "cursor-2",
                "comments": [
                    {
                        "commentId": 1001,
                        "content": "很好听[大哭]",
                        "time": 1700000000000i64,
                        "likedCount": 12,
                        "liked": true,
                        "replyCount": 3,
                        "ipLocation": {"location": "广东", "userId": 1},
                        "user": {
                            "userId": 42,
                            "nickname": "旅行者",
                            "avatarUrl": "http://example.com/a.png",
                            "vipType": 11
                        },
                        "beReplied": []
                    }
                ]
            }
        });
        let page = map_comment_list(&resp, CommentSort::Recommend, 1, 20, Some("0")).unwrap();
        assert_eq!(page.total_count, 123);
        assert!(page.has_more);
        assert_eq!(page.cursor.as_deref(), Some("p2|cursor-2"));
        assert_eq!(page.comments.len(), 1);
        let c = &page.comments[0];
        assert_eq!(c.comment_id, 1001);
        assert_eq!(c.content, "很好听[大哭]");
        assert_eq!(c.time, 1700000000000);
        assert_eq!(c.time_str.len(), 16); // "YYYY-MM-DD HH:mm" in local tz
        assert_eq!(c.liked_count, 12);
        assert!(c.liked);
        assert_eq!(c.reply_count, 3);
        assert_eq!(c.ip_location, "广东");
        assert_eq!(c.user.user_id, 42);
        assert_eq!(c.user.nickname, "旅行者");
        assert_eq!(c.user.avatar_url, "https://example.com/a.png");
        assert_eq!(c.user.vip_type, 11);
        assert!(c.be_replied.is_empty());

        // serde camelCase contract
        let v = serde_json::to_value(&page).unwrap();
        assert_eq!(v["totalCount"], 123);
        assert_eq!(v["hasMore"], true);
        assert_eq!(v["cursor"], "p2|cursor-2");
        assert_eq!(v["comments"][0]["commentId"], 1001);
        assert_eq!(v["comments"][0]["timeStr"].as_str().unwrap().len(), 16);
        assert_eq!(v["comments"][0]["likedCount"], 12);
        assert_eq!(v["comments"][0]["replyCount"], 3);
        assert_eq!(v["comments"][0]["ipLocation"], "广东");
        assert_eq!(v["comments"][0]["beReplied"], json!([]));
        assert_eq!(v["comments"][0]["user"]["avatarUrl"], "https://example.com/a.png");
        assert_eq!(v["comments"][0]["user"]["vipType"], 11);
    }

    #[test]
    fn maps_old_root_structure_and_legacy_without_code() {
        // Root-level comments / total / more, no `code`.
        let resp = json!({
            "comments": [comment(1, 1000), comment(2, 2000)],
            "total": 5,
            "more": true
        });
        let page = map_legacy_comment_list(&resp, CommentSort::Hot, 1, 20, None).unwrap();
        assert_eq!(page.total_count, 5);
        assert!(page.has_more);
        assert_eq!(page.cursor.as_deref(), Some("p2|0"));
        assert_eq!(page.comments.len(), 2);

        // hotComments fallback when comments is absent.
        let hot_only = json!({
            "hotComments": [comment(3, 3000)],
            "total": 1,
            "more": false
        });
        let page = map_legacy_comment_list(&hot_only, CommentSort::Recommend, 1, 20, None).unwrap();
        assert_eq!(page.comments.len(), 1);
        assert_eq!(page.comments[0].comment_id, 3);
        assert!(!page.has_more);
        assert!(page.cursor.is_none());

        // new unified path also tolerates root shape when data is missing.
        let with_code = json!({
            "code": 200,
            "comments": [comment(4, 4000)],
            "total": 1,
            "more": false
        });
        let page = map_comment_list(&with_code, CommentSort::Hot, 1, 20, None).unwrap();
        assert_eq!(page.comments.len(), 1);
        assert!(!page.has_more);

        // new path needs a code.
        assert!(map_comment_list(&resp, CommentSort::Hot, 1, 20, None).is_err());

        // legacy with explicit non-200 code -> error.
        let bad = json!({"code": 400, "comments": [], "msg": "参数错误"});
        let err = map_legacy_comment_list(&bad, CommentSort::Hot, 1, 20, None).unwrap_err();
        assert!(err.contains("内容或资源参数无效"));
        assert!(err.contains("参数错误"));

        // legacy without any comments array -> format error.
        let empty = json!({"total": 0, "more": false});
        let err = map_legacy_comment_list(&empty, CommentSort::Hot, 1, 20, None).unwrap_err();
        assert_eq!(err, "评论列表响应格式异常：缺少 comments");
    }

    #[test]
    fn missing_user_and_ip_location_variants_never_fail() {
        // user missing, ipLocation object without location
        let item = map_comment_item(&json!({
            "commentId": 1,
            "content": "hi",
            "ipLocation": {"userId": 5}
        }));
        assert_eq!(item.user.user_id, 0);
        assert_eq!(item.user.nickname, "未知用户");
        assert_eq!(item.user.avatar_url, "");
        assert_eq!(item.user.vip_type, 0);
        assert_eq!(item.ip_location, "");
        assert_eq!(item.time, 0);
        assert_eq!(item.time_str, "");
        assert!(!item.liked);
        assert!(item.be_replied.is_empty());

        // ipLocation as plain string is kept verbatim
        let item = map_comment_item(&json!({"commentId": "7", "ipLocation": "浙江"}));
        assert_eq!(item.comment_id, 7);
        assert_eq!(item.ip_location, "浙江");

        // ipLocation abnormal type -> empty, no panic
        let item = map_comment_item(&json!({"commentId": 8, "ipLocation": 123}));
        assert_eq!(item.ip_location, "");

        // non-object input -> defaults
        let item = map_comment_item(&json!("not an object"));
        assert_eq!(item.comment_id, 0);
        assert_eq!(item.content, "");
        assert_eq!(item.user.nickname, "未知用户");

        // empty nickname -> 未知用户
        let item = map_comment_item(&json!({"commentId": 9, "user": {"userId": 3, "nickname": "  "}}));
        assert_eq!(item.user.nickname, "未知用户");
        assert_eq!(item.user.user_id, 3);
    }

    #[test]
    fn reply_count_falls_back_through_show_floor_comment() {
        let top = map_comment_item(&json!({
            "commentId": 1,
            "replyCount": 5,
            "showFloorComment": {"replyCount": 7, "showReplyCount": 9}
        }));
        assert_eq!(top.reply_count, 5);

        let floor_reply = map_comment_item(&json!({
            "commentId": 2,
            "showFloorComment": {"replyCount": "7", "showReplyCount": 9}
        }));
        assert_eq!(floor_reply.reply_count, 7);

        let show_reply = map_comment_item(&json!({
            "commentId": 3,
            "replyCount": null,
            "showFloorComment": {"replyCount": null, "showReplyCount": "9"}
        }));
        assert_eq!(show_reply.reply_count, 9);

        let none = map_comment_item(&json!({"commentId": 4}));
        assert_eq!(none.reply_count, 0);

        // negative / non-numeric replyCount falls back, never panics
        let weird = map_comment_item(&json!({
            "commentId": 5,
            "replyCount": -1,
            "showFloorComment": {"replyCount": "abc"}
        }));
        assert_eq!(weird.reply_count, 0);
    }

    #[test]
    fn be_replied_deleted_rules_and_emoji_content_preserved() {
        let item = map_comment_item(&json!({
            "commentId": 100,
            "content": "[大哭][爱心] 原样保留 [微笑]",
            "beReplied": [
                {
                    "beRepliedCommentId": 11,
                    "user": {"userId": 21, "nickname": "甲"},
                    "content": "被回复内容",
                    "status": 0
                },
                {
                    "beRepliedCommentId": 12,
                    "user": {"userId": 22, "nickname": "乙"},
                    "content": "已删除但仍有文本",
                    "status": -5
                },
                {
                    "beRepliedCommentId": 13,
                    "user": {"userId": 23, "nickname": "丙"},
                    "content": "   ",
                    "status": "0"
                },
                {
                    "commentId": 14,
                    "content": "用 commentId 字段",
                    "status": "0"
                },
                "not-an-object",
                null
            ]
        }));
        assert_eq!(item.content, "[大哭][爱心] 原样保留 [微笑]");
        assert_eq!(item.be_replied.len(), 4);
        let r0 = &item.be_replied[0];
        assert_eq!(r0.comment_id, 11);
        assert_eq!(r0.user_id, 21);
        assert_eq!(r0.nickname, "甲");
        assert_eq!(r0.content, "被回复内容");
        assert!(!r0.deleted);
        assert!(item.be_replied[1].deleted); // status == -5
        assert!(item.be_replied[2].deleted); // empty content
        assert_eq!(item.be_replied[3].comment_id, 14); // commentId fallback
        assert_eq!(item.be_replied[3].user_id, 0);
        assert_eq!(item.be_replied[3].nickname, "");
        assert!(!item.be_replied[3].deleted);
    }

    #[test]
    fn mistyped_fields_and_nulls_are_tolerated() {
        let item = map_comment_item(&json!({
            "commentId": "9007199254740993",
            "content": null,
            "richContent": "{\"raw\":true}",
            "time": "1700000000000",
            "timeStr": "",
            "likedCount": "12",
            "liked": "true",
            "replyCount": "3",
            "ipLocation": null,
            "user": {
                "userId": "42",
                "nickname": "字符串数字",
                "avatarUrl": null,
                "vipType": "11"
            }
        }));
        assert_eq!(item.comment_id, 9007199254740993u64);
        assert_eq!(item.content, "{\"raw\":true}");
        assert_eq!(item.time, 1700000000000);
        assert_eq!(item.time_str.len(), 16);
        assert_eq!(item.liked_count, 12);
        assert!(item.liked);
        assert_eq!(item.reply_count, 3);
        assert_eq!(item.user.user_id, 42);
        assert_eq!(item.user.vip_type, 11);
        assert_eq!(item.user.avatar_url, "");

        // both content and richContent missing
        let empty = map_comment_item(&json!({"commentId": 1.0, "likedCount": null, "liked": "maybe"}));
        assert_eq!(empty.comment_id, 1);
        assert_eq!(empty.content, "");
        assert_eq!(empty.liked_count, 0);
        assert!(!empty.liked);
        assert_eq!(empty.time_str, "");

        // float time / float counts tolerated
        let floaty = map_comment_item(&json!({"commentId": 1.0, "time": 1700000000000.0, "likedCount": 3.0}));
        assert_eq!(floaty.time, 1700000000000);
        assert_eq!(floaty.liked_count, 3);

        // vipRights fallback
        let rights = map_comment_item(&json!({
            "commentId": 2,
            "user": {"userId": 5, "nickname": "n", "vipRights": {"vipType": 2}}
        }));
        assert_eq!(rights.user.vip_type, 2);
    }

    #[test]
    fn sequence_code_validation_is_strict() {
        // missing code
        let err = map_comment_list(&json!({"data": {"comments": []}}), CommentSort::Hot, 1, 20, None)
            .unwrap_err();
        assert!(err.contains("缺少业务码 code"), "{err}");
        // unparsable code
        let err = map_comment_list(&json!({"code": "abc", "data": {"comments": []}}), CommentSort::Hot, 1, 20, None)
            .unwrap_err();
        assert!(err.contains("业务码无法解析"), "{err}");
        // string "200" is accepted
        let ok = map_comment_list(
            &json!({"code": "200", "data": {"comments": [comment(1, 1000)], "totalCount": 1, "hasMore": false}}),
            CommentSort::Hot,
            1,
            20,
            None,
        )
        .unwrap();
        assert_eq!(ok.comments.len(), 1);
        assert!(!ok.has_more);
        assert!(ok.cursor.is_none());
        // 400 -> readable error
        let err = map_comment_list(
            &json!({"code": 400, "msg": "invalid", "data": {"comments": []}}),
            CommentSort::Hot,
            1,
            20,
            None,
        )
        .unwrap_err();
        assert!(err.contains("内容或资源参数无效"));
        assert!(err.contains("code=400"));
        assert!(err.contains("评论列表"));
        assert!(err.contains("：invalid"));
        // code 200 but no comments arrays anywhere -> format error
        let err = map_comment_list(&json!({"code": 200, "data": {}}), CommentSort::Hot, 1, 20, None)
            .unwrap_err();
        assert_eq!(err, "评论列表响应格式异常：缺少 comments");
        // non-object response -> format error
        assert!(map_comment_list(&json!(null), CommentSort::Hot, 1, 20, None).is_err());
    }

    #[test]
    fn risk_and_auth_codes_have_readable_messages() {
        for code in [250i64, -460, 460, 405, 503] {
            assert!(is_risk_code(code), "code {code} should be a risk code");
        }
        assert!(!is_risk_code(301));
        assert!(!is_risk_code(400));
        assert!(!is_risk_code(404));
        assert!(!is_risk_code(200));

        let e301 = comment_code_error(301, "", "评论列表");
        assert!(e301.contains("登录状态已失效或需要登录，请重新登录后再试"), "{e301}");
        assert!(e301.contains("code=301"));

        let e250 = comment_code_error(250, "", "评论列表");
        assert!(e250.contains("请求触发风控或操作过于频繁，已停止自动加载"), "{e250}");
        assert!(e250.contains("code=250"));

        let e_neg = comment_code_error(-460, "", "楼层回复");
        assert!(e_neg.contains("请求触发风控或操作过于频繁"), "{e_neg}");
        assert!(e_neg.contains("code=-460"), "{e_neg}");
        assert!(e_neg.contains("楼层回复"), "{e_neg}");

        let e405 = comment_code_error(405, "", "评论列表");
        assert!(e405.contains("请求被限流或触发风控"), "{e405}");
        assert!(e405.contains("code=405"));

        let e503 = comment_code_error(503, "", "评论列表");
        assert!(e503.contains("服务繁忙或访问过于频繁，请稍后手动重试"), "{e503}");
        assert!(e503.contains("code=503"));

        let e404 = comment_code_error(404, "not found", "评论列表");
        assert!(e404.contains("评论资源不存在或不可见"), "{e404}");
        assert!(e404.contains("：not found"), "{e404}");

        // generic code: message included only when non-empty
        assert_eq!(comment_code_error(999, "", "评论列表"), "评论列表失败（code=999）");
        assert_eq!(
            comment_code_error(999, "boom", "评论列表"),
            "评论列表失败（code=999）：boom"
        );
        // known code with upstream msg appends it
        let e400 = comment_code_error(400, "bad param", "评论列表");
        assert!(e400.contains("内容或资源参数无效（评论列表，code=400）：bad param"), "{e400}");
    }

    #[test]
    fn latest_cursor_stall_and_empty_page_stop() {
        // page 2 with upstream "900"; response returns the same cursor "900" -> stop
        let resp = json!({
            "code": 200,
            "data": {
                "comments": [comment(10, 5000), comment(11, 4000)],
                "cursor": "900",
                "hasMore": true,
                "totalCount": 100
            }
        });
        let page = map_comment_list(&resp, CommentSort::Latest, 2, 20, Some("900")).unwrap();
        assert!(!page.has_more);
        assert!(page.cursor.is_none());

        // moving cursor -> next encoded cursor
        let page = map_comment_list(&resp, CommentSort::Latest, 2, 20, Some("800")).unwrap();
        assert!(page.has_more);
        assert_eq!(page.cursor.as_deref(), Some("p3|900"));

        // no cursor in response: last comment time is used as upstream
        let resp_no_cursor = json!({
            "code": 200,
            "data": {
                "comments": [comment(20, 7000), comment(21, 6000)],
                "hasMore": true
            }
        });
        let page =
            map_comment_list(&resp_no_cursor, CommentSort::Latest, 1, 20, Some("0")).unwrap();
        assert!(page.has_more);
        assert_eq!(page.cursor.as_deref(), Some("p2|6000"));
        // feeding that back with the same upstream stalls on the next equal time
        let same = map_comment_list(&resp_no_cursor, CommentSort::Latest, 2, 20, Some("6000")).unwrap();
        assert!(!same.has_more);
        assert!(same.cursor.is_none());

        // empty page with no explicit hasMore -> stop
        let empty_resp = json!({
            "code": 200,
            "data": {"comments": [], "hasMore": true, "totalCount": 100, "cursor": "777"}
        });
        // explicit hasMore=true for Latest with a fresh cursor is allowed to continue
        let page = map_comment_list(&empty_resp, CommentSort::Latest, 1, 20, Some("0")).unwrap();
        assert!(page.has_more);
        assert_eq!(page.cursor.as_deref(), Some("p2|777"));

        let empty_no_cursor = json!({
            "code": 200,
            "data": {"comments": [], "hasMore": true, "totalCount": 100}
        });
        let page =
            map_comment_list(&empty_no_cursor, CommentSort::Latest, 1, 20, Some("0")).unwrap();
        assert!(!page.has_more);
        assert!(page.cursor.is_none());

        // explicit hasMore=false always stops even with a fresh cursor
        let stop = json!({
            "code": 200,
            "data": {"comments": [comment(30, 8000)], "cursor": "123456", "hasMore": false}
        });
        let page = map_comment_list(&stop, CommentSort::Latest, 1, 20, Some("0")).unwrap();
        assert!(!page.has_more);
        assert!(page.cursor.is_none());

        // Recommend/Hot: upstream missing -> "0", hasMore controls cursor
        let rec = json!({
            "code": 200,
            "data": {"comments": [comment(40, 9000)], "totalCount": 50}
        });
        let page = map_comment_list(&rec, CommentSort::Recommend, 1, 20, None).unwrap();
        assert!(page.has_more); // 1*20 < 50
        assert_eq!(page.cursor.as_deref(), Some("p2|0"));
        let page = map_comment_list(&rec, CommentSort::Hot, 3, 20, None).unwrap();
        assert!(!page.has_more); // 60 >= 50
        assert!(page.cursor.is_none());

        // Recommend with response cursor keeps that cursor
        let rec_cursor = json!({
            "code": 200,
            "data": {"comments": [comment(41, 9000)], "cursor": "next-rec", "hasMore": true}
        });
        let page = map_comment_list(&rec_cursor, CommentSort::Recommend, 2, 20, None).unwrap();
        assert_eq!(page.cursor.as_deref(), Some("p3|next-rec"));
    }

    #[test]
    fn has_more_accepts_bool_number_and_strings() {
        for (value, expected) in [
            (json!(true), true),
            (json!(false), false),
            (json!(1), true),
            (json!(0), false),
            (json!("true"), true),
            (json!("TRUE"), true),
            (json!("false"), false),
            (json!("1"), true),
            (json!("0"), false),
        ] {
            let resp = json!({
                "code": 200,
                "data": {"comments": [comment(1, 1000)], "hasMore": value, "totalCount": 100}
            });
            let page = map_comment_list(&resp, CommentSort::Hot, 1, 20, None).unwrap();
            assert_eq!(page.has_more, expected, "hasMore value {value}");
        }
        // unparsable hasMore string falls back to totalCount computation (1*20 < 100)
        let resp = json!({
            "code": 200,
            "data": {"comments": [comment(1, 1000)], "hasMore": "maybe", "totalCount": 100}
        });
        let page = map_comment_list(&resp, CommentSort::Hot, 1, 20, None).unwrap();
        assert!(page.has_more);
    }

    #[test]
    fn comments_are_deduplicated_by_comment_id_preserving_order() {
        let resp = json!({
            "code": 200,
            "data": {
                "comments": [
                    comment(3, 1000),
                    comment(1, 2000),
                    comment(3, 1000),
                    comment(2, 3000),
                    comment(1, 2000)
                ],
                "hasMore": false,
                "totalCount": 3
            }
        });
        let page = map_comment_list(&resp, CommentSort::Hot, 1, 20, None).unwrap();
        let ids: Vec<u64> = page.comments.iter().map(|c| c.comment_id).collect();
        assert_eq!(ids, vec![3, 1, 2]);
        assert_eq!(page.total_count, 3);
    }

    #[test]
    fn total_count_uses_data_then_root_then_total_fallback() {
        let resp = json!({
            "code": 200,
            "data": {"comments": [comment(1, 1000)]},
            "totalCount": 8,
            "total": 9
        });
        let page = map_comment_list(&resp, CommentSort::Hot, 1, 20, None).unwrap();
        assert_eq!(page.total_count, 8);

        let resp = json!({
            "code": 200,
            "data": {"comments": [comment(1, 1000)]},
            "total": "77"
        });
        let page = map_comment_list(&resp, CommentSort::Hot, 1, 20, None).unwrap();
        assert_eq!(page.total_count, 77);

        // no total anywhere -> 0, hasMore falls back to false
        let resp = json!({"code": 200, "data": {"comments": [comment(1, 1000)]}});
        let page = map_comment_list(&resp, CommentSort::Hot, 1, 20, None).unwrap();
        assert_eq!(page.total_count, 0);
        assert!(!page.has_more);
        assert!(page.cursor.is_none());
    }

    #[test]
    fn floor_mapping_more_has_more_and_time_compatibility() {
        let base_comments = json!([
            {"commentId": 501, "content": "回复一", "time": 1000, "user": {"userId": 1, "nickname": "a"}},
            {"commentId": 502, "content": "回复二", "time": 2000, "user": {"userId": 2, "nickname": "b"}}
        ]);

        // data.comments + data.more + data.time + totalCount
        let resp = json!({
            "code": 200,
            "data": {"comments": base_comments, "more": true, "time": 12345, "totalCount": 100}
        });
        let page = map_comment_floor(&resp, 1, 20, None).unwrap();
        assert_eq!(page.comments.len(), 2);
        assert_eq!(page.total_count, 100);
        assert!(page.has_more);
        assert_eq!(page.cursor.as_deref(), Some("p2|12345"));

        // data.time as string
        let resp = json!({
            "code": 200,
            "data": {"comments": base_comments, "more": "1", "time": "12345"}
        });
        let page = map_comment_floor(&resp, 1, 20, None).unwrap();
        assert!(page.has_more);
        assert_eq!(page.cursor.as_deref(), Some("p2|12345"));
        assert_eq!(page.total_count, 0); // totalCount may be absent

        // data.cursor used when time is missing / null
        let resp = json!({
            "code": 200,
            "data": {"comments": base_comments, "hasMore": 1, "time": null, "cursor": "c9"}
        });
        let page = map_comment_floor(&resp, 2, 20, None).unwrap();
        assert!(page.has_more);
        assert_eq!(page.cursor.as_deref(), Some("p3|c9"));

        // root comments fallback (no data object)
        let resp = json!({"code": "200", "comments": base_comments, "more": false});
        let page = map_comment_floor(&resp, 1, 20, None).unwrap();
        assert_eq!(page.comments.len(), 2);
        assert!(!page.has_more);
        assert!(page.cursor.is_none());

        // missing more/hasMore and totalCount: comments.len() == limit -> has_more
        let resp = json!({"code": 200, "data": {"comments": base_comments, "time": 12345}});
        let page = map_comment_floor(&resp, 1, 2, None).unwrap();
        assert!(page.has_more);
        assert_eq!(page.cursor.as_deref(), Some("p2|12345"));
        let page = map_comment_floor(&resp, 1, 20, None).unwrap();
        assert!(!page.has_more); // 2 != 20 and total unknown
        assert!(page.cursor.is_none());

        // missing everything and no totalCount -> has_more based on page*limit<total only when total known;
        // here totalCount 0 and len==limit
        let resp = json!({"code": 200, "data": {"comments": []}});
        let page = map_comment_floor(&resp, 1, 20, None).unwrap();
        assert!(!page.has_more);
        assert!(page.cursor.is_none());
        assert!(page.comments.is_empty());
    }

    #[test]
    fn floor_cursor_stall_and_validation_errors() {
        let resp = json!({
            "code": 200,
            "data": {
                "comments": [{"commentId": 1, "content": "x", "time": 5000}],
                "more": true,
                "time": 5000
            }
        });
        // same time as the one we sent -> stop
        let page = map_comment_floor(&resp, 2, 20, Some(5000)).unwrap();
        assert!(!page.has_more);
        assert!(page.cursor.is_none());
        // different prev time -> continue
        let page = map_comment_floor(&resp, 2, 20, Some(4000)).unwrap();
        assert!(page.has_more);
        assert_eq!(page.cursor.as_deref(), Some("p3|5000"));

        // missing code -> strict error
        let err = map_comment_floor(&json!({"data": {"comments": []}}), 1, 20, None).unwrap_err();
        assert!(err.contains("缺少业务码 code"), "{err}");
        // non-200 code -> readable risk error
        let err = map_comment_floor(&json!({"code": 405, "msg": "too fast"}), 1, 20, None).unwrap_err();
        assert!(err.contains("请求被限流或触发风控"), "{err}");
        assert!(err.contains("楼层回复"), "{err}");
        assert!(err.contains("：too fast"), "{err}");
        // code 200 but no comments -> format error
        let err = map_comment_floor(&json!({"code": 200, "data": {}}), 1, 20, None).unwrap_err();
        assert_eq!(err, "楼层回复响应格式异常：缺少 comments");

        // comments empty always stops even with explicit more=true
        let resp = json!({"code": 200, "data": {"comments": [], "more": true, "time": 123}});
        let page = map_comment_floor(&resp, 1, 20, None).unwrap();
        assert!(!page.has_more);
        assert!(page.cursor.is_none());

        // time missing -> last comment time used as cursor
        let resp = json!({
            "code": 200,
            "data": {"comments": [{"commentId": 1, "content": "x", "time": 777}], "more": true}
        });
        let page = map_comment_floor(&resp, 1, 20, None).unwrap();
        assert_eq!(page.cursor.as_deref(), Some("p2|777"));

        // dedup inside floor too
        let resp = json!({
            "code": 200,
            "data": {
                "comments": [
                    {"commentId": 1, "content": "x", "time": 777},
                    {"commentId": 1, "content": "x", "time": 777}
                ],
                "more": false
            }
        });
        let page = map_comment_floor(&resp, 1, 20, None).unwrap();
        assert_eq!(page.comments.len(), 1);
    }

    #[test]
    fn dto_defaults_and_enum_serialization_contract() {
        let page = CommentPage::default();
        let v = serde_json::to_value(&page).unwrap();
        assert_eq!(
            v,
            json!({"totalCount": 0, "hasMore": false, "cursor": null, "comments": []})
        );
        assert_eq!(
            serde_json::to_string(&CommentResourceKind::Song).unwrap(),
            "\"song\""
        );
        assert_eq!(
            serde_json::to_string(&CommentResourceKind::Playlist).unwrap(),
            "\"playlist\""
        );
        assert_eq!(
            serde_json::to_string(&CommentResourceKind::Album).unwrap(),
            "\"album\""
        );
        assert_eq!(
            serde_json::to_string(&CommentSort::Recommend).unwrap(),
            "\"recommend\""
        );
        assert_eq!(serde_json::to_string(&CommentSort::Hot).unwrap(), "\"hot\"");
        assert_eq!(
            serde_json::to_string(&CommentSort::Latest).unwrap(),
            "\"latest\""
        );
        let kind: CommentResourceKind = serde_json::from_str("\"album\"").unwrap();
        assert_eq!(kind, CommentResourceKind::Album);
        let sort: CommentSort = serde_json::from_str("\"latest\"").unwrap();
        assert_eq!(sort, CommentSort::Latest);
    }
}

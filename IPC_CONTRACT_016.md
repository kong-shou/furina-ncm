# IPC_CONTRACT_016.md · v0.1.6 后端契约（淡入淡出 + 歌单管理）

> 供前端直接对齐。所有返回结构字段为 **snake_case**；Tauri 2 会把 JS 侧
> **camelCase** 参数键映射到 Rust **snake_case** 形参。所有命令已注册进
> `src-tauri/src/main.rs` 的 `generate_handler![]`。

---

## 一、音频淡入淡出

### 1.1 持久化设置字段（`AppSettings` / `get_settings` / `save_settings`）

| 字段 | 类型 | 默认 | 范围 / 说明 |
|---|---|---|---|
| `fade_play_pause_enabled` | `bool` | `true` | 播放/恢复淡入、暂停淡出开关 |
| `fade_play_pause_ms` | `u32` | `250` | 播放/暂停淡变时长（ms），钳制 `0..=3000` |
| `fade_track_switch_enabled` | `bool` | `true` | 切歌淡出+淡入开关 |
| `fade_track_switch_ms` | `u32` | `400` | 切歌淡变时长（ms），钳制 `0..=3000` |

- 缺失键按默认值加载（兼容旧 `furina.db`）。
- `save_settings` 保存时自动 `sanitize()`，越界值钳制到 `0..=3000`。
- 保存后 `apply_effects` 会立即把新配置应用到播放引擎，无需重启。
- 独立命令（可选，方便设置页即时生效）：

```ts
invoke("get_fade_config") -> FadeConfig

invoke("set_fade_config", {
  playPauseEnabled: boolean,   // 默认 true
  playPauseMs: number,         // 默认 250，钳制 0..=3000
  trackSwitchEnabled: boolean, // 默认 true
  trackSwitchMs: number,       // 默认 400，钳制 0..=3000
}) -> FadeConfig                // 返回实际生效（已钳制）的配置，并已写入 settings
```

```ts
interface FadeConfig {
  play_pause_enabled: boolean;
  play_pause_ms: number;
  track_switch_enabled: boolean;
  track_switch_ms: number;
}
```

错误：SQLite 持久化失败时 `set_fade_config` / `save_settings` 返回中文错误字符串。

### 1.2 行为语义（引擎侧，前端无需额外调用）

- **播放 / 恢复**：mpv 音量从 `0` 平滑淡入到逻辑目标音量（smoothstep 曲线，默认 250ms）。
  暂停时逻辑目标音量始终保留，不会被写成 0。
- **暂停**：从当前实际音量平滑淡出到 `0`，完成后才 `pause(true)` 并把 mpv 内部音量恢复到逻辑目标值，
  因此下次播放/拖动音量不会卡在 0。
- **切歌**（`player_next_track` / `player_prev_track` / `player_select_track` / `player_play_tracks` /
  `player_play_heart` / 自然播完自动下一首）：旧曲淡出到 `0` → 新曲加载时从 `0` 淡入到目标音量
  （开关/时长取 `fade_track_switch_*`，与播放/暂停配置独立）。
- **取消与防竞态**：每次淡变分配单调递增 generation token（`AtomicU64`）。快速连续暂停/播放/切歌、
  淡变期间调用 `player_set_volume` 都会立即取消旧渐变并以最新目标为准；`player_set_volume`
  同时清除待执行的切歌淡入标记，绝不出现音量永久卡 0 或爆音。
- 开关关闭或时长为 `0`：跳过淡变，直接跳到目标音量。
- 不使用 `src/` 任何前端文件。

### 1.3 纯逻辑模块（Rust 侧已带单测）

`src-tauri/src/audio/fade.rs`：`FadeConfig`、`clamp_fade_ms`、`fade_gain`、`fade_volume`、
`next_generation` / `cancel_generation` / `is_current`。

---

## 二、歌单管理

登录 gate：未登录时所有写命令返回 `"请先扫码登录网易云音乐"`；
其余错误文案与既有写接口一致（`301 / 250 / 405 / -460 / 460 / -447 / 400 / 403 / 404 / 502 / 512 / 503 / 网络错误`）。

### 2.1 命令总表

| 命令名 | JS 参数键 | 返回 | 上游端点 |
|---|---|---|---|
| `library_playlists`（既有） | 无 | `Playlist[]` | `POST /weapi/user/playlist`（含创建 + 收藏；失败回落本地缓存） |
| `playlist_list_created`（新增） | 无 | `Playlist[]` | `POST /weapi/user/playlist`，过滤 `subscribed === false`（仅当前用户创建） |
| `playlist_create`（既有） | `{ name, privacy?, kind? }` | `Playlist` | `POST /weapi/playlist/create` |
| `playlist_update`（新增） | `{ playlistId, name?, description? }` | `PlaylistUpdateResult` | `POST /weapi/playlist/update/name` + `POST /weapi/playlist/desc/update` |
| `playlist_delete`（新增） | `{ playlistId }` | `void` | `POST /weapi/playlist/remove`（`ids` 为字符串 `"[123]"`） |
| `playlist_tracks_add`（既有） | `{ playlistId, trackIds }` | `void` | `POST /weapi/playlist/manipulate/tracks`（`op=add`） |
| `playlist_tracks_del`（既有） | `{ playlistId, trackIds }` | `void` | 同上（`op=del`） |
| `playlist_subscribe`（既有） | `{ playlistId, subscribed }` | `void` | `/weapi/playlist/subscribe` 或 `/unsubscribe` |
| `album_sub`（既有） | `{ albumId, subscribed }` | `void` | `/weapi/album/sub` 或 `/unsub` |
| `album_sublist`（既有） | `{ limit?, offset? }` | `AlbumSummary[]` | `POST /weapi/album/sublist` |

### 2.2 详细结构

```ts
interface Playlist {
  id: number;
  name: string;
  cover_url: string;
  track_count: number;
  creator: string;
  description: string;
  subscribed: boolean;
  special_type: number;   // 5 = "我喜欢的音乐"
  update_time: number;
}

interface PlaylistUpdateResult {
  playlist_id: number;
  name: string | null;        // 实际发送（已 trim / 截断至 40 字）
  description: string | null; // 实际发送（已 trim / 截断至 1000 字）
}
```

- `playlist_create`：`privacy` 仅接受 `0`（公开）/ `10`（私密），其他值归一为 `0`；`kind` 归一为
  `NORMAL` / `VIDEO` / `SHARED`；名称 trim 后为空返回 `"歌单名不能为空"`，超过 40 字截断。
- `playlist_update`：`name` 与 `description` 至少提供一个，否则返回
  `"没有需要更新的字段（name / description 至少提供一个）"`。`playlist_id === 0` 返回 `"歌单 id 无效"`。
  先校验两个字段再顺序提交，避免半个更新。`description` 允许空字符串（清空简介）。
  返回实际生效的规范化值。
- `playlist_delete`：`playlist_id === 0` 返回 `"歌单 id 无效"`。上游对删除非本人歌单也可能返回
  `200` 但实际不生效，**前端必须先用 `!subscribed && special_type !== 5`（或 creator 校验）拦截**。
  成功后前端需重新调用 `library_playlists` / `library_playlist_detail(force=true)` 刷新。
- `playlist_tracks_add` / `playlist_tracks_del`：`track_ids` 为 `number[]`，天然支持单首
  （`[id]`）与批量；`playlist_id === 0` 返回 `"歌单 id 无效"`，空数组返回 `"曲目列表为空"`。
  `add` 遇 `code=502`（已存在）视为成功；`512` 自动双倍 `trackIds` 重放一次；`del` 幂等。
- 写接口统一走 `post_weapi_write` 护栏（登录/csrf 预检、800ms 同键去抖、2000ms 跨写间隔、
  连续失败 60s 熔断、仅网络/5xx 退避重试最多 2 次）。

---

## 三、验证

- `cd src-tauri && cargo test`：**373 passed / 0 failed / 3 ignored**
  （新增 `audio::fade::tests::*` 6 项 + `api::music::tests::playlist_remove_and_update_params_are_strings_and_validated`）。
- 未执行发布打包。

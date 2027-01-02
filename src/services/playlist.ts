/**
 * 歌单写入 / 读取的薄封装：只负责「参数校验 + invoke 命令名与键名」，不含任何状态。
 *
 * 约定：JS 侧参数一律 camelCase，Tauri 2 会自动映射到 Rust 的 snake_case 形参。
 * 返回值一律给出明确 TS 类型，下游 store 不再做类型猜测。
 */
import { invoke } from "@tauri-apps/api/core";
import type {
  AlbumSummary,
  Playlist,
  PlaylistCreateInput,
  PlaylistDetail,
  PlaylistKind,
  PlaylistPrivacy,
  PlaylistUpdateResult,
} from "../lib/models";

/** `PlaylistPrivacy` → 网易云 wire 数值：公开 `0`、隐私 `10`（不是 1/0）。 */
export const PLAYLIST_PRIVACY_WIRE: Record<PlaylistPrivacy, number> = {
  public: 0,
  private: 10,
};

/** 网易云歌单名约为 40 字上限，超长会被服务端直接拒。 */
export const PLAYLIST_NAME_MAX = 40;

/** 已收藏专辑列表的单页上限（服务端 1..100）。 */
export const ALBUM_SUBLIST_LIMIT_MAX = 100;
export const ALBUM_SUBLIST_LIMIT_DEFAULT = 25;

/**
 * 可见性 → wire 值。未知/缺省一律按「普通歌单 0」处理，与「不传按 0」的服务端语义一致，
 * 避免 UI 传错一个字符串就让新建歌单整个抛错。
 */
export function privacyToWire(privacy: PlaylistPrivacy): number {
  return privacy === "private" ? PLAYLIST_PRIVACY_WIRE.private : PLAYLIST_PRIVACY_WIRE.public;
}

function requirePositiveInt(value: number, label: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${label} 无效：需要正整数（收到 ${String(value)}）`);
  }
  return value;
}

/** 空数组 / 非法 id 直接拒，不发请求；顺带按首次出现顺序去重。 */
function requireTrackIds(trackIds: number[]): number[] {
  if (!Array.isArray(trackIds) || trackIds.length === 0) {
    throw new Error("曲目列表为空：至少需要 1 首歌");
  }
  const seen = new Set<number>();
  const out: number[] = [];
  for (const id of trackIds) {
    requirePositiveInt(id, "曲目 ID");
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function clamp(value: number, min: number, max: number, fallback: number): number {
  const n = Math.trunc(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** 我的歌单列表（含「我喜欢的音乐」）。 */
export async function listPlaylists(): Promise<Playlist[]> {
  return invoke<Playlist[]>("library_playlists");
}

/** 仅当前用户创建的歌单（过滤 subscribed === false）。 */
export async function listCreatedPlaylists(): Promise<Playlist[]> {
  return invoke<Playlist[]>("playlist_list_created");
}

/** 更新歌单名称 / 简介（至少提供一个字段）。 */
export async function updatePlaylistRemote(
  playlistId: number,
  patch: { name?: string; description?: string }
): Promise<PlaylistUpdateResult> {
  const pid = requirePositiveInt(playlistId, "歌单 ID");
  const hasName = typeof patch.name === "string";
  const hasDescription = typeof patch.description === "string";
  if (!hasName && !hasDescription) {
    throw new Error("没有需要更新的字段（name / description 至少提供一个）");
  }
  const payload: Record<string, unknown> = { playlistId: pid };
  if (hasName) payload.name = patch.name;
  if (hasDescription) payload.description = patch.description;
  return invoke<PlaylistUpdateResult>("playlist_update", payload);
}

/** 删除自建歌单（调用方必须先拦截「我喜欢的音乐」与收藏歌单）。 */
export async function deletePlaylistRemote(playlistId: number): Promise<void> {
  const pid = requirePositiveInt(playlistId, "歌单 ID");
  await invoke("playlist_delete", { playlistId: pid });
}

/** 歌单详情（`playlist` + 全量 `tracks`）。走上游缓存优先通道，详情页首屏用它。 */
export async function loadPlaylistDetail(playlistId: number): Promise<PlaylistDetail> {
  const id = requirePositiveInt(playlistId, "歌单 ID");
  return invoke<PlaylistDetail>("library_playlist_detail", { id });
}

/**
 * 写后回读专用：`force: true` 绕过本地歌单快照。
 *
 * 后端 `library_playlist_detail` 在不带 `force` 时会直接返回 SQLite 里写入前落库的快照
 * （写入只打到上游 API，不重写本地快照），拿它做回读会把**成功**的写入误判成「未生效」。
 */
export async function reloadPlaylistDetail(playlistId: number): Promise<PlaylistDetail> {
  const id = requirePositiveInt(playlistId, "歌单 ID");
  return invoke<PlaylistDetail>("library_playlist_detail", { id, force: true });
}

/** 加入歌单。`trackIds` 为空直接 throw，不发请求。 */
export async function addTracksToPlaylist(
  playlistId: number,
  trackIds: number[]
): Promise<void> {
  const pid = requirePositiveInt(playlistId, "歌单 ID");
  const ids = requireTrackIds(trackIds);
  await invoke("playlist_tracks_add", { playlistId: pid, trackIds: ids });
}

/** 移出歌单。注意 `del` 对不存在的曲目也可能返回 200，调用方必须写后回读。 */
export async function removeTracksFromPlaylist(
  playlistId: number,
  trackIds: number[]
): Promise<void> {
  const pid = requirePositiveInt(playlistId, "歌单 ID");
  const ids = requireTrackIds(trackIds);
  await invoke("playlist_tracks_del", { playlistId: pid, trackIds: ids });
}

/** 新建歌单。名称去空白后不能为空、不能超过 40 字。 */
export async function createPlaylist(input: PlaylistCreateInput): Promise<Playlist> {
  const name = typeof input?.name === "string" ? input.name.trim() : "";
  if (!name) throw new Error("歌单名称不能为空");
  if (name.length > PLAYLIST_NAME_MAX) {
    throw new Error(`歌单名称过长：最多 ${PLAYLIST_NAME_MAX} 字`);
  }
  const kind: PlaylistKind = input.kind ?? "NORMAL";
  return invoke<Playlist>("playlist_create", {
    name,
    privacy: privacyToWire(input.privacy),
    kind,
  });
}

/** 收藏 / 取消收藏他人歌单（服务端不回传 `subscribed`，本地自维护）。 */
export async function setPlaylistSubscribed(
  playlistId: number,
  subscribed: boolean
): Promise<void> {
  const pid = requirePositiveInt(playlistId, "歌单 ID");
  await invoke("playlist_subscribe", { playlistId: pid, subscribed: subscribed === true });
}

/** 收藏 / 取消收藏专辑。 */
export async function setAlbumSubscribed(albumId: number, subscribed: boolean): Promise<void> {
  const aid = requirePositiveInt(albumId, "专辑 ID");
  await invoke("album_sub", { albumId: aid, subscribed: subscribed === true });
}

/** 已收藏专辑列表（单页，`limit` 夹在 1..100）。 */
export async function loadAlbumSubscriptions(
  limit: number = ALBUM_SUBLIST_LIMIT_DEFAULT,
  offset = 0
): Promise<AlbumSummary[]> {
  const safeLimit = clamp(limit, 1, ALBUM_SUBLIST_LIMIT_MAX, ALBUM_SUBLIST_LIMIT_DEFAULT);
  const safeOffset = Math.max(0, Math.trunc(offset) || 0);
  return invoke<AlbumSummary[]>("album_sublist", { limit: safeLimit, offset: safeOffset });
}

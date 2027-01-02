/**
 * 播放队列 / 快进快退 / 歌词偏移的 Tauri 命令薄封装。
 *
 * 约定：JS 侧参数键名一律 camelCase，Tauri 2 会映射到 Rust 侧 snake_case
 * （`trackId` → `track_id`、`deltaSec` → `delta_sec`、`offsetMs` → `offset_ms`）。
 * 本文件不做业务判断，只做入参防御 + 类型化返回值。
 */

import { invoke } from "@tauri-apps/api/core";
import type { PlayerQueueSnapshot, PlayerSnapshot, Track } from "../lib/models";
import { clampLyricOffset } from "../lib/lyricOffset";

/** 队列插入「下一首播放」；空列表直接拒绝，不发 IPC。 */
export async function insertNext(tracks: Track[]): Promise<PlayerQueueSnapshot> {
  if (!Array.isArray(tracks) || tracks.length === 0) {
    throw new Error("insertNext 需要至少一首曲目");
  }
  return invoke<PlayerQueueSnapshot>("player_insert_next", { tracks });
}

/** 从队列移除单曲，返回覆盖用的队列快照。 */
export async function removeFromQueue(trackId: number): Promise<PlayerQueueSnapshot> {
  return invoke<PlayerQueueSnapshot>("player_remove_from_queue", { trackId });
}

/** 清空队列，返回覆盖用的队列快照。 */
export async function clearQueue(): Promise<PlayerQueueSnapshot> {
  return invoke<PlayerQueueSnapshot>("player_clear_queue");
}

/** 切换「播完当前曲目后停止」；真值以后端返回的快照为准。 */
export async function setStopAfterCurrent(on: boolean): Promise<PlayerSnapshot> {
  return invoke<PlayerSnapshot>("player_set_stop_after_current", { on: Boolean(on) });
}

/** 相对快进/快退（秒，负数后退）；非有限数归一为 0。 */
export async function seekBy(deltaSec: number): Promise<PlayerSnapshot> {
  const delta = typeof deltaSec === "number" && Number.isFinite(deltaSec) ? deltaSec : 0;
  return invoke<PlayerSnapshot>("player_seek_by", { deltaSec: delta });
}

/** 设置全局歌词偏移（ms）；非法值归一为 0，越界钳到 ±10000 后再发。 */
export async function setLyricOffset(offsetMs: number): Promise<number> {
  const value = clampLyricOffset(offsetMs);
  const stored = await invoke<number>("player_set_lyric_offset", { offsetMs: value });
  return typeof stored === "number" && Number.isFinite(stored) ? clampLyricOffset(stored) : value;
}

/** 读取后端保存的全局歌词偏移（ms）；异常值归一为 0。 */
export async function getLyricOffset(): Promise<number> {
  const stored = await invoke<number>("player_get_lyric_offset");
  return typeof stored === "number" && Number.isFinite(stored) ? clampLyricOffset(stored) : 0;
}

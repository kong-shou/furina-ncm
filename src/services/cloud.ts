/**
 * 云盘写操作薄封装。
 *
 * 「取消匹配」不复用 `cloud_match`：后端在 `target_song_id == 0` 时会直接报错，
 * 所以单独走 `cloud_unmatch`（内部即 `match(cloud_song_id, 0)`）。
 */
import { invoke } from "@tauri-apps/api/core";

function requirePositiveInt(value: number, label: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${label} 无效：需要正整数（收到 ${String(value)}）`);
  }
  return value;
}

/** 取消云盘曲目与官方曲库的匹配（`adjustSongId = 0`）。 */
export async function unmatchCloudSong(cloudSongId: number): Promise<void> {
  const id = requirePositiveInt(cloudSongId, "云盘曲目 ID");
  await invoke("cloud_unmatch", { cloudSongId: id });
}

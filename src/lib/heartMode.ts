import { invoke } from "@tauri-apps/api/core";
import { DEMO_LIKED_TRACKS } from "./demo";
import { isTauri } from "./env";
import type { PlaylistSummary, Track } from "./models";
import type { AuthStatus } from "../stores/library";
import { usePlayerStore } from "../stores/player";

export const HEART_MODE_INFO = {
  title: "心动模式来源说明",
  short: "来源：网易云心动智能推荐（我喜欢 + 相似风格混排），离线/受限时回退至「我喜欢的音乐」",
  detail:
    "心动模式优先调用网易云官方 /playmode/intelligence/list 接口，以「我喜欢的音乐」歌单与当前曲目作为种子，生成「红心收藏 + 相似风格推荐」混排的独立心动队列（与普通播放队列完全隔离）；若离线或接口暂不可用，则自动回退播放「我喜欢的音乐」红心列表。",
} as const;

export interface LaunchHeartModeParams {
  playlists: PlaylistSummary[];
  likedTracks: Track[];
  fallbackSeedTracks?: Track[];
  authStatus: AuthStatus;
  openLoginModal: () => void;
}

export interface LaunchHeartModeResult {
  ok: boolean;
  source: "intelligence" | "liked_fallback" | "demo" | "auth_required" | "empty";
  count: number;
  message: string;
  sourceNote: string | null;
}

/**
 * Unified Heart Mode launcher shared across DailyRec, Playlist (我喜欢), and PlayerBar.
 * Populates `usePlayerStore.heartSourceNote` so users always know where the heart queue came from.
 */
export async function launchHeartMode(
  params: LaunchHeartModeParams
): Promise<LaunchHeartModeResult> {
  const { playlists, likedTracks, fallbackSeedTracks = [], authStatus, openLoginModal } = params;
  if (isTauri() && authStatus !== "logged_in") {
    openLoginModal();
    return {
      ok: false,
      source: "auth_required",
      count: 0,
      message: "请先扫码登录网易云音乐后开启心动模式",
      sourceNote: null,
    };
  }

  const player = usePlayerStore.getState();
  const cur = player.currentTrack;

  if (isTauri()) {
    const likedPlaylist = playlists.find((p) => /喜欢/.test(p.name));
    const seedTrack =
      cur.id > 0
        ? cur
        : (likedTracks[0] ?? fallbackSeedTracks[0] ?? null);
    const seedTrackId = seedTrack?.id ?? 0;

    if (seedTrackId > 0 && likedPlaylist) {
      try {
        const list = await invoke<Track[]>("intelligence_list", {
          currentTrackId: seedTrackId,
          playlistId: likedPlaylist.id,
        });
        if (list.length > 0) {
          const seedLabel = seedTrack?.title ? `《${seedTrack.title}》` : "当前红心种子";
          const sourceNote = `来源：网易云心动智能推荐（种子 ${seedLabel} · 「${likedPlaylist.name}」+ 相似推荐，共 ${list.length} 首）`;
          await player.playHeart(list, seedTrackId, sourceNote);
          return {
            ok: true,
            source: "intelligence",
            count: list.length,
            message: sourceNote,
            sourceNote,
          };
        }
      } catch {
        // Fallback smoothly to local/synced liked playlist below.
      }
    }

    if (likedTracks.length > 0) {
      const targetId = seedTrackId > 0 ? seedTrackId : likedTracks[0]!.id;
      const sourceNote = `来源：「我喜欢的音乐」红心歌单（共 ${likedTracks.length} 首 · 官方智能推荐暂不可用时自动回退）`;
      await player.playHeart(likedTracks, targetId, sourceNote);
      return {
        ok: true,
        source: "liked_fallback",
        count: likedTracks.length,
        message: sourceNote,
        sourceNote,
      };
    }

    return {
      ok: false,
      source: "empty",
      count: 0,
      message: "「我喜欢的音乐」暂无曲目，请先点亮红心再开启心动模式",
      sourceNote: null,
    };
  }

  const pool = likedTracks.length > 0 ? likedTracks : DEMO_LIKED_TRACKS;
  const idx = Math.max(0, pool.findIndex((t) => t.id === cur.id));
  const rotated = [...pool.slice(idx), ...pool.slice(0, idx)];
  const seedTitle = cur.id > 0 ? cur.title : (rotated[0]?.title ?? "轻涟");
  const sourceNote = `来源：演示红心队列（从《${seedTitle}》续播，共 ${rotated.length} 首；桌面端登录将接入网易云官方心动推荐）`;
  await player.playHeart(rotated, cur.id > 0 ? cur.id : rotated[0]?.id, sourceNote);
  return {
    ok: true,
    source: "demo",
    count: rotated.length,
    message: sourceNote,
    sourceNote,
  };
}

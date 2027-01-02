import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { DEMO_TRACKS } from "../lib/demo";
import { isTauri } from "../lib/env";
import {
  QUALITY_CYCLE,
  QUALITY_LABEL,
  QUALITY_LEVEL_OF_LABEL,
  type PlayerQueueSnapshot,
  type PlayerSnapshot,
  type QualityLevel,
  type SleepTimerSnapshot,
  type Track,
  type TrackSummary,
} from "../lib/models";
import { interpolatePositionMs } from "../lib/lyric";
import { stepLyricOffset, loadLyricOffset, saveLyricOffset, type LyricOffsetStep } from "../lib/lyricOffset";
import { clampSeekTarget } from "../lib/queueShortcuts";
import { clampPlaybackSpeed } from "../lib/settings";
import {
  clampSleepMinutes,
  computeRemainingSleepMs,
  DEFAULT_SLEEP_TIMER,
  SLEEP_TIMER_MAX_MINUTES,
} from "../lib/sleepTimer";
import { webAudioFallback } from "../lib/webAudio";
import {
  clearQueue as clearQueueService,
  insertNext as insertNextService,
  removeFromQueue as removeFromQueueService,
  seekBy as seekByService,
  setLyricOffset as setLyricOffsetService,
  setStopAfterCurrent as setStopAfterCurrentService,
} from "../services/player";

export type { TrackSummary };
export type PlayMode = "sequential" | "single" | "shuffle";
export type QueueKind = "normal" | "heart";
export type AudioEngineKind = "libmpv" | "webaudio" | "demo";

export const PLAY_MODE_ORDER: PlayMode[] = ["sequential", "single", "shuffle"];
export const PLAY_MODE_LABEL: Record<PlayMode, string> = {
  sequential: "顺序播放",
  single: "单曲循环",
  shuffle: "随机播放",
};

interface TrackUrlResult {
  id: number;
  url: string | null;
  level: string;
  br: number;
}

export const IDLE_TRACK: Track = {
  id: 0,
  title: "未在播放",
  artist: "选择一首歌曲开始聆听",
  artists: [],
  album: "",
  album_id: 0,
  cover_url: "/assets/default_cover.webp",
  duration_ms: 0,
  quality_label: "标准",
  liked: false,
  fee: 0,
};

interface PlayerState {
  playing: boolean;
  /** 正在起播/解析音源（仅 libmpv 后端有效）：进度冻结，playing 被强制为 false。 */
  loading: boolean;
  positionMs: number;
  hostTimestampMs: number;
  durationMs: number;
  mpvLoaded: boolean;
  audioEngine: AudioEngineKind;
  streamError: string | null;
  streamLevel: string | null;
  /** 当前曲目实际取流返回的码率（bps）；0 表示尚无/已清空。 */
  streamBr: number;
  streamEncodeType: string | null;
  streamSampleRate: number | null;
  streamCodec: string | null;
  volume: number;
  playbackRate: number;
  currentTrack: Track;
  /**
   * Mirror of the library's `likedIds` — the single source of truth for every
   * heart shown by the player. `null` means "not hydrated yet": incoming
   * tracks keep whatever `liked` flag they arrived with.
   */
  likedIds: ReadonlySet<number> | null;
  /** Active queue mirror (shuffled when mode === "shuffle", original order otherwise). */
  queue: Track[];
  /** Original unshuffled queue backup (used in browser/demo preview mode). */
  originalQueue: Track[];
  queueKind: QueueKind;
  /** Human-readable provenance note for the active Heart Mode queue. */
  heartSourceNote: string | null;
  mode: PlayMode;
  quality: QualityLevel;
  sleepTimer: SleepTimerSnapshot;
  sleepTimerSyncedAtMs: number;
  /** 「播完当前曲目后停止」：以后端快照的 `stop_after_current` 为真值。 */
  stopAfterCurrent: boolean;
  /** 全局歌词偏移（ms）：只影响歌词行匹配时间，不影响真实播放进度与进度条。 */
  lyricOffsetMs: number;
  /** 队列写操作（插入下一首 / 移除单曲 / 清空）进行中。 */
  queueBusy: boolean;
  hydrateFromCore: () => Promise<void>;
  syncQueueFromCore: () => Promise<void>;
  syncSleepTimerFromCore: () => Promise<void>;
  togglePlay: () => Promise<void>;
  selectTrack: (track: Track) => Promise<void>;
  playQueue: (tracks: Track[], startIndex?: number, kind?: QueueKind) => Promise<void>;
  appendToQueue: (tracks: Track[]) => Promise<number>;
  insertNext: (tracks: Track[]) => Promise<boolean>;
  removeQueueItem: (trackId: number) => Promise<boolean>;
  clearQueue: () => Promise<boolean>;
  toggleStopAfterCurrent: () => Promise<boolean>;
  seekBy: (deltaSec: number) => Promise<void>;
  setLyricOffset: (offsetMs: number) => void;
  nudgeLyricOffset: (step: LyricOffsetStep) => void;
  resetLyricOffset: () => void;
  playHeart: (tracks: Track[], currentTrackId?: number, sourceNote?: string) => Promise<void>;
  nextTrack: () => Promise<void>;
  prevTrack: () => Promise<void>;
  seekTo: (positionMs: number) => Promise<void>;
  setVolume: (volume: number) => Promise<void>;
  setPlaybackRate: (rate: number) => Promise<void>;
  setSleepTimer: (opts: {
    enabled: boolean;
    minutes?: number;
    finishCurrentTrack?: boolean;
    extendMinutes?: number;
  }) => Promise<void>;
  cancelSleepTimer: () => Promise<void>;
  setMode: (mode: PlayMode) => void;
  cycleMode: () => void;
  setQuality: (quality: QualityLevel) => Promise<void>;
  cycleQuality: () => Promise<void>;
  applySnapshot: (snap: PlayerSnapshot) => void;
  applyQueueSnapshot: (snap: PlayerQueueSnapshot) => void;
  setLikedIds: (ids: ReadonlySet<number> | null) => void;
  clearStreamError: () => void;
  syncTrackLike: (trackId: number, liked: boolean) => void;
}

const DESKTOP = isTauri();
const INITIAL_TRACK = DESKTOP ? IDLE_TRACK : (DEMO_TRACKS[2] ?? DEMO_TRACKS[0]);

function clampPosition(pos: number, duration: number): number {
  if (duration > 0) return Math.min(duration, Math.max(0, pos));
  return Math.max(0, pos);
}

/** Order-sensitive equality for playable quality lists (undefined/null treated as empty). */
function sameQualityList(
  a: readonly string[] | null | undefined,
  b: readonly string[] | null | undefined
): boolean {
  const al = a ?? [];
  const bl = b ?? [];
  if (al.length !== bl.length) return false;
  for (let i = 0; i < al.length; i += 1) {
    if (al[i] !== bl[i]) return false;
  }
  return true;
}

/** Recompute a single track's `liked` flag from the library's likedIds overlay. */
function overlayLiked(track: Track, likedIds: ReadonlySet<number> | null): Track {
  if (!likedIds) return track;
  const liked = likedIds.has(track.id);
  return track.liked === liked ? track : { ...track, liked };
}

/** Recompute `liked` flags of a track list from likedIds, keeping references when unchanged. */
function overlayLikedTracks(
  tracks: Track[],
  likedIds: ReadonlySet<number> | null
): Track[] {
  if (!likedIds) return tracks;
  let changed = false;
  const next = tracks.map((track) => {
    const liked = likedIds.has(track.id);
    if (track.liked === liked) return track;
    changed = true;
    return { ...track, liked };
  });
  return changed ? next : tracks;
}

function shuffleTracksKeepingCurrent(tracks: Track[], currentId: number): Track[] {
  if (tracks.length <= 1) return [...tracks];
  const curIdx = tracks.findIndex((t) => t.id === currentId);
  const anchorIdx = curIdx >= 0 ? curIdx : 0;
  const anchor = tracks[anchorIdx]!;
  const rest = tracks.filter((_, i) => i !== anchorIdx);
  for (let i = rest.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = rest[i]!;
    rest[i] = rest[j]!;
    rest[j] = tmp;
  }
  const result = [anchor, ...rest];
  if (result.length >= 3) {
    const isSeq = result.every(
      (t, pos) => t.id === tracks[(anchorIdx + pos) % tracks.length]?.id
    );
    if (isSeq) {
      const last = result.length - 1;
      const tmp = result[1]!;
      result[1] = result[last]!;
      result[last] = tmp;
    }
  }
  return result;
}

function demoNextTrack(state: Pick<PlayerState, "queue" | "currentTrack" | "mode">, dir: 1 | -1): Track | null {
  const { queue, currentTrack, mode } = state;
  if (queue.length === 0) return null;
  const idx = queue.findIndex((t) => t.id === currentTrack.id);
  if (mode === "single") return currentTrack;
  if (idx < 0) return queue[0] ?? null;
  // In shuffle mode `queue` is already Fisher-Yates shuffled, so stepping by dir follows the shuffled list.
  const next = ((idx + dir) % queue.length + queue.length) % queue.length;
  return queue[next] ?? null;
}

let fallbackResolveSeq = 0;
let demoSleepTimeout: ReturnType<typeof setTimeout> | null = null;

/** 预览模式：挑出真正要进队列的曲目（id 合法且与当前队列不重复）。 */
function pickQueueInsertions(tracks: Track[], incoming: Track[]): Track[] {
  const seen = new Set(tracks.map((t) => t.id));
  const fresh: Track[] = [];
  for (const track of incoming) {
    if (!track || track.id <= 0 || seen.has(track.id)) continue;
    seen.add(track.id);
    fresh.push(track);
  }
  return fresh;
}

/** 预览模式：把曲目插到当前曲目之后（找不到当前曲目则追加到末尾）。 */
function insertAfterCurrentIndex(tracks: Track[], currentId: number, fresh: Track[]): Track[] {
  if (fresh.length === 0) return tracks;
  const idx = tracks.findIndex((t) => t.id === currentId);
  const at = idx >= 0 ? idx + 1 : tracks.length;
  return [...tracks.slice(0, at), ...fresh, ...tracks.slice(at)];
}

function clearDemoSleepTimeout() {
  if (demoSleepTimeout !== null) {
    clearTimeout(demoSleepTimeout);
    demoSleepTimeout = null;
  }
}

export const usePlayerStore = create<PlayerState>((set, get) => {
  const scheduleDemoSleepExpiry = (remainingMs: number) => {
    clearDemoSleepTimeout();
    if (remainingMs <= 0) return;
    // Clamp JS setTimeout delay to 2^31 - 1 safety bound.
    const delay = Math.min(remainingMs, 2_147_000_000);
    demoSleepTimeout = setTimeout(() => {
      demoSleepTimeout = null;
      const cur = get();
      if (!cur.sleepTimer.active || cur.sleepTimer.waiting_track_end) return;
      const left = computeRemainingSleepMs(cur.sleepTimer, cur.sleepTimerSyncedAtMs);
      if (left > 250) {
        scheduleDemoSleepExpiry(left);
        return;
      }
      if (cur.sleepTimer.finish_current_track && cur.playing && cur.currentTrack.id > 0) {
        set({
          sleepTimer: {
            ...cur.sleepTimer,
            waiting_track_end: true,
            target_timestamp_ms: null,
            remaining_ms: 0,
          },
          sleepTimerSyncedAtMs: Date.now(),
        });
      } else {
        set({
          playing: false,
          hostTimestampMs: Date.now(),
          sleepTimer: { ...DEFAULT_SLEEP_TIMER },
          sleepTimerSyncedAtMs: Date.now(),
        });
      }
    }, delay);
  };

  webAudioFallback.setOnEnded(() => {
    const s = get();
    if (s.mpvLoaded) return;
    if (s.sleepTimer.active && s.sleepTimer.waiting_track_end) {
      webAudioFallback.setPlaying(false);
      set({
        playing: false,
        positionMs: 0,
        hostTimestampMs: Date.now(),
        sleepTimer: { ...DEFAULT_SLEEP_TIMER },
        sleepTimerSyncedAtMs: Date.now(),
      });
      return;
    }
    if (s.mode === "single") {
      webAudioFallback.seekMs(0);
      webAudioFallback.setPlaying(true);
      set({ positionMs: 0, hostTimestampMs: Date.now(), playing: true });
    } else {
      void s.nextTrack();
    }
  });

  const syncWebAudioForTrack = async (track: Track) => {
    const s = get();
    if (!isTauri() || s.mpvLoaded) {
      if (s.mpvLoaded) webAudioFallback.stop();
      return;
    }
    if (track.id <= 0) return;
    const seq = ++fallbackResolveSeq;
    try {
      const res = await invoke<TrackUrlResult>("get_song_url", {
        trackId: track.id,
        level: s.quality,
      });
      if (seq !== fallbackResolveSeq) return;
      const latest = get();
      if (latest.mpvLoaded || latest.currentTrack.id !== track.id) return;
      if (res?.url && webAudioFallback.loadAndPlay(track.id, res.url, latest.volume, latest.playing)) {
        webAudioFallback.setPlaybackRate(latest.playbackRate);
        if (latest.positionMs > 1500) {
          webAudioFallback.seekMs(latest.positionMs);
        }
        set({ audioEngine: "webaudio", streamError: null, streamLevel: res.level });
      } else {
        set({ playing: false, streamError: "版权受限或当前账号无权播放该曲目" });
      }
    } catch (err) {
      if (seq !== fallbackResolveSeq) return;
      set({
        playing: false,
        streamError: typeof err === "string" ? err : "音源解析失败，请检查网络连接",
      });
    }
  };

  return {
    playing: !DESKTOP,
    loading: false,
    positionMs: DESKTOP ? 0 : 2600,
    hostTimestampMs: Date.now(),
    durationMs: INITIAL_TRACK.duration_ms,
    mpvLoaded: false,
    audioEngine: DESKTOP ? "libmpv" : "demo",
    streamError: null,
    streamLevel: null,
    streamBr: 0,
    streamEncodeType: null,
    streamSampleRate: null,
    streamCodec: null,
    volume: DESKTOP ? 0.85 : 0.72,
    playbackRate: 1.0,
    currentTrack: INITIAL_TRACK,
    likedIds: null,
    queue: DESKTOP ? [] : DEMO_TRACKS,
    originalQueue: DESKTOP ? [] : DEMO_TRACKS,
    queueKind: "normal",
    heartSourceNote: null,
    mode: "sequential",
    quality: "jymaster",
    sleepTimer: { ...DEFAULT_SLEEP_TIMER },
    sleepTimerSyncedAtMs: Date.now(),

    stopAfterCurrent: false,
    lyricOffsetMs: loadLyricOffset(),
    queueBusy: false,

    clearStreamError: () => set({ streamError: null }),

    applySnapshot: (snap) => {
      const current = get().currentTrack;
      const incomingRaw = snap.current_track;
      // The backend snapshot may carry a stale `liked` flag captured when the
      // track entered the Rust queue; library likedIds is the truth.
      const incoming = incomingRaw ? overlayLiked(incomingRaw, get().likedIds) : incomingRaw;
      const sameTrack =
        !incoming ||
        (incoming.id === current.id &&
          incoming.title === current.title &&
          incoming.artist === current.artist &&
          incoming.album === current.album &&
          incoming.album_id === current.album_id &&
          incoming.cover_url === current.cover_url &&
          incoming.liked === current.liked &&
          incoming.quality_label === current.quality_label &&
          incoming.duration_ms === current.duration_ms &&
          incoming.fee === current.fee &&
          (incoming.max_playable_quality ?? null) === (current.max_playable_quality ?? null) &&
          sameQualityList(incoming.playable_qualities, current.playable_qualities));
      const nextTrack = sameTrack ? current : incoming;
      const switchedTrack = Boolean(incoming) && incoming!.id !== current.id;
      const audioEngine: AudioEngineKind = snap.mpv_loaded
        ? "libmpv"
        : isTauri()
          ? "webaudio"
          : "demo";
      // 只有 libmpv 后端的 loading 才生效；WebAudio 兜底/演示模式忽略。
      const backendLoading = Boolean(snap.loading) && snap.mpv_loaded;
      // 切歌且仍在加载：不沿用上一首实际取流的音质信息。
      const clearStream = backendLoading && switchedTrack;
      if (snap.mpv_loaded) {
        webAudioFallback.stop();
      } else if (isTauri() && !snap.playing) {
        webAudioFallback.setPlaying(false);
      }
      const receivedAt = Date.now();
      set((prev) => {
        const incTimer = snap.sleep_timer;
        const prevTimer = prev.sleepTimer;
        const sameTimer =
          !incTimer ||
          (incTimer.active === prevTimer.active &&
            incTimer.duration_minutes === prevTimer.duration_minutes &&
            incTimer.finish_current_track === prevTimer.finish_current_track &&
            incTimer.waiting_track_end === prevTimer.waiting_track_end &&
            incTimer.target_timestamp_ms === prevTimer.target_timestamp_ms &&
            incTimer.remaining_ms === prevTimer.remaining_ms);
        return {
          // 起播期间（后端 playing=true & loading=true）把对外 playing 置为 false，
          // 让现有 rAF 的 interpolatePositionMs 自动冻结，不再出现假进度。
          playing: backendLoading ? false : snap.playing,
          loading: backendLoading,
          positionMs: snap.position_ms,
          hostTimestampMs: receivedAt,
          durationMs: snap.duration_ms || nextTrack.duration_ms || 0,
          mpvLoaded: snap.mpv_loaded,
          audioEngine,
          streamError: snap.stream_error ?? null,
          streamLevel: clearStream ? null : (snap.stream_level ?? null),
          streamBr: clearStream ? 0 : (snap.stream_br ?? 0),
          streamEncodeType: clearStream ? null : (snap.stream_encode_type ?? null),
          streamSampleRate: clearStream ? null : (snap.stream_sample_rate ?? null),
          streamCodec: clearStream ? null : (snap.stream_codec ?? null),
          volume: typeof snap.volume === "number" ? snap.volume : prev.volume,
          playbackRate:
            typeof snap.playback_rate === "number"
              ? clampPlaybackSpeed(snap.playback_rate)
              : prev.playbackRate,
          mode: snap.mode ?? prev.mode,
          queueKind: snap.queue_kind ?? prev.queueKind,
          // 后端在一次性停止后会复位 stop_after_current：快照带该字段就以它为准，
          // 缺省（老快照）时保留本地值，保证 UI 不会一直停在「播完停止」高亮态。
          stopAfterCurrent:
            typeof snap.stop_after_current === "boolean"
              ? snap.stop_after_current
              : prev.stopAfterCurrent,
          currentTrack: nextTrack,
          sleepTimer: sameTimer ? prevTimer : incTimer,
          sleepTimerSyncedAtMs: !sameTimer ? receivedAt : prev.sleepTimerSyncedAtMs,
        };
      });
    },

    applyQueueSnapshot: (queueSnap) => {
      set((prev) => ({
        queue: overlayLikedTracks(queueSnap.queue, prev.likedIds),
        queueKind: queueSnap.queue_kind ?? prev.queueKind,
        mode: queueSnap.mode ?? prev.mode,
      }));
    },

    setLikedIds: (ids) => {
      set((prev) => ({
        likedIds: ids,
        currentTrack: overlayLiked(prev.currentTrack, ids),
        queue: overlayLikedTracks(prev.queue, ids),
        originalQueue: overlayLikedTracks(prev.originalQueue, ids),
      }));
    },

    syncSleepTimerFromCore: async () => {
      if (!isTauri()) return;
      try {
        const timer = await invoke<SleepTimerSnapshot>("player_get_sleep_timer");
        if (timer) {
          set({ sleepTimer: timer, sleepTimerSyncedAtMs: Date.now() });
        }
      } catch {
        // Keep current state on transient IPC error
      }
    },

    syncQueueFromCore: async () => {
      if (!isTauri()) return;
      try {
        const queueSnap = await invoke<PlayerQueueSnapshot>("get_player_queue");
        if (queueSnap) {
          set((prev) => ({
            queue: overlayLikedTracks(queueSnap.queue, prev.likedIds),
            queueKind: queueSnap.queue_kind ?? prev.queueKind,
            mode: queueSnap.mode ?? prev.mode,
          }));
        }
      } catch {
        // Keep current mirror on transient IPC error
      }
    },

    hydrateFromCore: async () => {
      if (!isTauri()) return;
      try {
        const [snap, queueSnap] = await Promise.all([
          invoke<PlayerSnapshot>("get_player_snapshot"),
          invoke<PlayerQueueSnapshot>("get_player_queue").catch(() => null),
        ]);
        if (queueSnap) {
          set((prev) => ({
            queue:
              queueSnap.queue.length > 0
                ? overlayLikedTracks(queueSnap.queue, prev.likedIds)
                : prev.queue,
            queueKind: queueSnap.queue_kind ?? prev.queueKind,
            mode: queueSnap.mode ?? prev.mode,
          }));
        }
        get().applySnapshot(snap);
        if (!snap.mpv_loaded && snap.current_track && snap.current_track.id > 0 && snap.playing) {
          void syncWebAudioForTrack(snap.current_track);
        }
      } catch {
        // Keep clean idle state if core is temporarily unreachable
      }
    },

    togglePlay: async () => {
      const state = get();
      if (state.currentTrack.id <= 0) return;
      const desktop = isTauri();
      if (desktop && state.loading) {
        // 正在起播：不乐观把 playing 置 true，交给后端取消/暂停并回传快照。
        try {
          const snap = await invoke<PlayerSnapshot>("player_toggle_play");
          get().applySnapshot(snap);
          if (!snap.mpv_loaded) {
            webAudioFallback.setPlaying(snap.playing);
          }
        } catch (err) {
          set({
            playing: false,
            loading: false,
            streamError: typeof err === "string" ? err : "播放状态切换失败",
          });
        }
        return;
      }
      const next = !state.playing;
      if (!desktop) {
        // 浏览器演示模式：没有后端 loading，维持原有乐观逻辑。
        set({
          playing: next,
          loading: false,
          hostTimestampMs: Date.now(),
          streamError: next ? null : state.streamError,
        });
        return;
      }
      if (next) {
        // 开始/恢复播放可能要解析 URL / loadfile：保持 positionMs 不动，等后端推送真实进度。
        set({
          loading: true,
          playing: false,
          hostTimestampMs: Date.now(),
          streamError: null,
        });
        if (!state.mpvLoaded) {
          webAudioFallback.setPlaying(next);
        }
      } else {
        set({ playing: false, loading: false, hostTimestampMs: Date.now() });
        if (!state.mpvLoaded) {
          webAudioFallback.setPlaying(false);
        }
      }
      try {
        const snap = await invoke<PlayerSnapshot>("player_toggle_play");
        get().applySnapshot(snap);
        if (!snap.mpv_loaded) {
          webAudioFallback.setPlaying(snap.playing);
        }
      } catch (err) {
        set({
          playing: false,
          loading: false,
          streamError: typeof err === "string" ? err : "播放状态切换失败",
        });
      }
    },

    selectTrack: async (track) => {
      if (track.id <= 0) return;
      const state = get();
      const target = overlayLiked(track, state.likedIds);
      const inQueue = state.queue.some((t) => t.id === track.id);
      const queue = inQueue ? state.queue : [target];
      const originalQueue = inQueue ? state.originalQueue : [target];
      const desktop = isTauri();
      set({
        currentTrack: target,
        queue,
        originalQueue,
        durationMs: target.duration_ms,
        positionMs: 0,
        hostTimestampMs: Date.now(),
        playing: !desktop,
        loading: desktop,
        streamError: null,
        streamLevel: null,
        streamBr: 0,
        streamEncodeType: null,
        streamSampleRate: null,
        streamCodec: null,
      });
      if (desktop) {
        try {
          const snap = await invoke<PlayerSnapshot>("player_select_track", { track: target });
          get().applySnapshot(snap);
          if (!snap.mpv_loaded) {
            void syncWebAudioForTrack(target);
          }
        } catch (err) {
          set({
            playing: false,
            loading: false,
            streamError: typeof err === "string" ? err : "无法启动曲目播放",
          });
        }
      }
    },

    playQueue: async (tracks, startIndex = 0, kind = "normal") => {
      if (tracks.length === 0) return;
      const index = Math.min(Math.max(0, startIndex), tracks.length - 1);
      // Entry point for every playback source (search, daily, album, artist,
      // heart mode, private FM …): stamp the authoritative liked flag here.
      const normalized = overlayLikedTracks(tracks, get().likedIds);
      const track = normalized[index];
      if (!track || track.id <= 0) return;
      const curMode = get().mode;
      const nextQueue =
        !isTauri() && curMode === "shuffle"
          ? shuffleTracksKeepingCurrent(normalized, track.id)
          : normalized;
      const desktop = isTauri();
      set((prev) => ({
        queue: nextQueue,
        originalQueue: normalized,
        queueKind: kind,
        heartSourceNote: kind === "heart" ? prev.heartSourceNote : null,
        currentTrack: track,
        durationMs: track.duration_ms,
        positionMs: 0,
        hostTimestampMs: Date.now(),
        playing: !desktop,
        loading: desktop,
        streamError: null,
        streamLevel: null,
        streamBr: 0,
        streamEncodeType: null,
        streamSampleRate: null,
        streamCodec: null,
      }));
      if (desktop) {
        try {
          const snap = await invoke<PlayerSnapshot>(
            kind === "heart" ? "player_play_heart" : "player_play_tracks",
            kind === "heart"
              ? { tracks: normalized, currentTrackId: track.id }
              : { tracks: normalized, startIndex: index }
          );
          get().applySnapshot(snap);
          await get().syncQueueFromCore();
          if (!snap.mpv_loaded) {
            void syncWebAudioForTrack(track);
          }
        } catch (err) {
          set({
            playing: false,
            loading: false,
            streamError: typeof err === "string" ? err : "无法启动队列播放",
          });
        }
      }
    },

    appendToQueue: async (tracks) => {
      const valid = tracks.filter((t) => t.id > 0);
      if (valid.length === 0) return 0;
      const before = get().queue;
      const existing = new Set(before.map((t) => t.id));
      const fresh = overlayLikedTracks(
        valid.filter((t) => !existing.has(t.id)),
        get().likedIds
      );
      if (fresh.length === 0) return 0;

      if (isTauri()) {
        try {
          const queueSnap = await invoke<PlayerQueueSnapshot>("player_append_to_queue", {
            tracks: fresh,
          });
          if (queueSnap) {
            set((prev) => ({
              queue: overlayLikedTracks(queueSnap.queue, prev.likedIds),
              queueKind: queueSnap.queue_kind ?? prev.queueKind,
              mode: queueSnap.mode ?? prev.mode,
            }));
          }
          return fresh.length;
        } catch {
          return 0;
        }
      }

      set((prev) => ({
        queue: [...prev.queue, ...fresh],
        originalQueue: [...prev.originalQueue, ...fresh],
      }));
      return fresh.length;
    },

    insertNext: async (tracks) => {
      const valid = (Array.isArray(tracks) ? tracks : []).filter((t) => t && t.id > 0);
      if (valid.length === 0) return false;

      if (!isTauri()) {
        // 预览模式没有 Rust 队列：本地近似（插到当前曲目之后，按 id 去重）。
        const prev = get();
        const fresh = pickQueueInsertions(prev.queue, valid);
        if (fresh.length === 0) return false;
        const freshOriginal = pickQueueInsertions(prev.originalQueue, valid);
        set({
          queue: insertAfterCurrentIndex(
            prev.queue,
            prev.currentTrack.id,
            overlayLikedTracks(fresh, prev.likedIds)
          ),
          originalQueue: insertAfterCurrentIndex(
            prev.originalQueue,
            prev.currentTrack.id,
            overlayLikedTracks(freshOriginal, prev.likedIds)
          ),
        });
        return true;
      }

      set({ queueBusy: true });
      try {
        const queueSnap = await insertNextService(overlayLikedTracks(valid, get().likedIds));
        get().applyQueueSnapshot(queueSnap);
        return true;
      } catch {
        return false;
      } finally {
        set({ queueBusy: false });
      }
    },

    removeQueueItem: async (trackId) => {
      if (!Number.isFinite(trackId) || trackId <= 0) return false;

      if (!isTauri()) {
        const prev = get();
        if (!prev.queue.some((t) => t.id === trackId)) return false;
        set({
          queue: prev.queue.filter((t) => t.id !== trackId),
          originalQueue: prev.originalQueue.filter((t) => t.id !== trackId),
        });
        return true;
      }

      set({ queueBusy: true });
      try {
        const queueSnap = await removeFromQueueService(trackId);
        get().applyQueueSnapshot(queueSnap);
        return true;
      } catch {
        return false;
      } finally {
        set({ queueBusy: false });
      }
    },

    clearQueue: async () => {
      if (!isTauri()) {
        set({ queue: [], originalQueue: [] });
        return true;
      }

      set({ queueBusy: true });
      try {
        const queueSnap = await clearQueueService();
        get().applyQueueSnapshot(queueSnap);
        return true;
      } catch {
        return false;
      } finally {
        set({ queueBusy: false });
      }
    },

    toggleStopAfterCurrent: async () => {
      const previous = get().stopAfterCurrent;
      const next = !previous;

      if (!isTauri()) {
        set({ stopAfterCurrent: next });
        return true;
      }

      // 乐观置位，失败再回滚；成功时以后端快照里的 stop_after_current 为真值。
      set({ stopAfterCurrent: next });
      try {
        const snap = await setStopAfterCurrentService(next);
        get().applySnapshot(snap);
        return true;
      } catch {
        set({ stopAfterCurrent: previous });
        return false;
      }
    },

    seekBy: async (deltaSec) => {
      const state = get();
      if (state.currentTrack.id <= 0) return;
      const delta = Number.isFinite(deltaSec) ? deltaSec : 0;
      const now = Date.now();
      const rawPosition = interpolatePositionMs(
        {
          playing: state.playing,
          positionMs: state.positionMs,
          hostTimestampMs: state.hostTimestampMs,
          durationMs: state.durationMs,
          playbackRate: state.playbackRate,
          loading: state.loading,
        },
        now
      );
      const hasDuration = Number.isFinite(state.durationMs) && state.durationMs > 0;
      // 时长未知时不猜目标（clampSeekTarget 会归 0），交给后端算真实进度。
      if (hasDuration) {
        const target = clampSeekTarget(rawPosition, state.durationMs, delta);
        set({ positionMs: target, hostTimestampMs: now });
        if (!state.mpvLoaded && isTauri()) {
          webAudioFallback.seekMs(target);
        }
      }
      if (!isTauri()) return;
      try {
        const snap = await seekByService(delta);
        get().applySnapshot(snap);
      } catch {
        // 瞬时 IPC 失败：保留本地乐观进度
      }
    },

    setLyricOffset: (offsetMs) => {
      // saveLyricOffset 内部已 clamp；localStorage 写失败不影响内存值。
      const value = saveLyricOffset(offsetMs);
      set({ lyricOffsetMs: value });
      if (isTauri()) {
        // 后端同步是可选的：失败只影响 SMTC / LumenBar 侧的歌词相位，不影响本地值。
        void setLyricOffsetService(value).catch(() => {});
      }
    },

    nudgeLyricOffset: (step) => {
      get().setLyricOffset(stepLyricOffset(get().lyricOffsetMs, step));
    },

    resetLyricOffset: () => {
      get().setLyricOffset(0);
    },

    playHeart: async (tracks, currentTrackId, sourceNote) => {
      if (sourceNote !== undefined) {
        set({ heartSourceNote: sourceNote });
      }
      if (tracks.length === 0) {
        if (!isTauri()) {
          await get().playQueue(DEMO_TRACKS, 0, "heart");
        }
        return;
      }
      const idx = currentTrackId
        ? Math.max(0, tracks.findIndex((t) => t.id === currentTrackId))
        : 0;
      await get().playQueue(tracks, idx, "heart");
    },

    nextTrack: async () => {
      if (isTauri()) {
        try {
          const snap = await invoke<PlayerSnapshot>("player_next_track");
          if (snap.current_track) {
            get().applySnapshot(snap);
            if (!snap.mpv_loaded) {
              void syncWebAudioForTrack(snap.current_track);
            }
          }
        } catch {
          // ignore when queue empty
        }
        return;
      }
      const next = demoNextTrack(get(), 1);
      if (!next) return;
      set({
        currentTrack: next,
        durationMs: next.duration_ms,
        positionMs: 0,
        hostTimestampMs: Date.now(),
        playing: true,
      });
    },

    prevTrack: async () => {
      if (isTauri()) {
        try {
          const snap = await invoke<PlayerSnapshot>("player_prev_track");
          if (snap.current_track) {
            get().applySnapshot(snap);
            if (!snap.mpv_loaded) {
              void syncWebAudioForTrack(snap.current_track);
            }
          }
        } catch {
          // ignore when queue empty
        }
        return;
      }
      const prev = demoNextTrack(get(), -1);
      if (!prev) return;
      set({
        currentTrack: prev,
        durationMs: prev.duration_ms,
        positionMs: 0,
        hostTimestampMs: Date.now(),
        playing: true,
      });
    },

    seekTo: async (positionMs) => {
      const state = get();
      if (state.currentTrack.id <= 0) return;
      const pos = clampPosition(positionMs, state.durationMs);
      set({ positionMs: pos, hostTimestampMs: Date.now() });
      if (!state.mpvLoaded && isTauri()) {
        webAudioFallback.seekMs(pos);
      }
      if (isTauri()) {
        try {
          const snap = await invoke<PlayerSnapshot>("player_seek", { positionMs: Math.round(pos) });
          get().applySnapshot(snap);
        } catch {
          // ignore transient seek error
        }
      }
    },

    setVolume: async (volume) => {
      const v = Math.min(1, Math.max(0, volume));
      set({ volume: v });
      if (!get().mpvLoaded && isTauri()) {
        webAudioFallback.setVolume(v);
      }
      if (isTauri()) {
        try {
          await invoke("player_set_volume", { volume: v });
        } catch {
          // ignore
        }
      }
    },

    setPlaybackRate: async (rate) => {
      const clean = clampPlaybackSpeed(rate);
      const now = Date.now();
      const s = get();
      const curPos = interpolatePositionMs(
        {
          playing: s.playing,
          loading: s.loading,
          positionMs: s.positionMs,
          hostTimestampMs: s.hostTimestampMs,
          durationMs: s.durationMs,
          playbackRate: s.playbackRate,
        },
        now
      );
      set({
        playbackRate: clean,
        positionMs: curPos,
        hostTimestampMs: now,
      });
      if (!s.mpvLoaded && isTauri()) {
        webAudioFallback.setPlaybackRate(clean);
      }
      if (isTauri()) {
        try {
          const snap = await invoke<PlayerSnapshot>("player_set_speed", { speed: clean });
          get().applySnapshot(snap);
        } catch {
          // ignore transient speed error
        }
      }
    },

    setSleepTimer: async (opts) => {
      if (isTauri()) {
        try {
          const snap = await invoke<PlayerSnapshot>("player_set_sleep_timer", {
            enabled: opts.enabled,
            minutes: opts.minutes ?? null,
            finishCurrentTrack: opts.finishCurrentTrack ?? null,
            extendMinutes: opts.extendMinutes ?? null,
          });
          get().applySnapshot(snap);
        } catch {
          // ignore transient IPC error
        }
        return;
      }

      const now = Date.now();
      const prev = get();
      if (!opts.enabled) {
        clearDemoSleepTimeout();
        set({
          sleepTimer: { ...DEFAULT_SLEEP_TIMER },
          sleepTimerSyncedAtMs: now,
        });
        return;
      }

      if (opts.extendMinutes !== undefined) {
        const extra = clampSleepMinutes(opts.extendMinutes);
        const extraMs = extra * 60_000;
        const maxMs = SLEEP_TIMER_MAX_MINUTES * 60_000;
        const curRem = prev.sleepTimer.active && !prev.sleepTimer.waiting_track_end
          ? computeRemainingSleepMs(prev.sleepTimer, prev.sleepTimerSyncedAtMs, now)
          : 0;
        const nextRem = Math.min(maxMs, curRem + extraMs);
        const nextFinish =
          opts.finishCurrentTrack ??
          (prev.sleepTimer.active ? prev.sleepTimer.finish_current_track : false);
        const nextDuration = Math.min(
          SLEEP_TIMER_MAX_MINUTES,
          (prev.sleepTimer.active ? prev.sleepTimer.duration_minutes : 0) + extra
        );
        const nextTimer: SleepTimerSnapshot = {
          active: true,
          duration_minutes: nextDuration,
          finish_current_track: nextFinish,
          waiting_track_end: false,
          target_timestamp_ms: now + nextRem,
          remaining_ms: nextRem,
        };
        set({ sleepTimer: nextTimer, sleepTimerSyncedAtMs: now });
        scheduleDemoSleepExpiry(nextRem);
        return;
      }

      if (opts.minutes !== undefined) {
        const finish = opts.finishCurrentTrack ?? prev.sleepTimer.finish_current_track;
        if (opts.minutes <= 0) {
          clearDemoSleepTimeout();
          if (finish) {
            set({
              sleepTimer: {
                active: true,
                duration_minutes: 0,
                finish_current_track: true,
                waiting_track_end: true,
                target_timestamp_ms: null,
                remaining_ms: 0,
              },
              sleepTimerSyncedAtMs: now,
            });
          } else {
            set({ sleepTimer: { ...DEFAULT_SLEEP_TIMER }, sleepTimerSyncedAtMs: now });
          }
          return;
        }
        const mins = clampSleepMinutes(opts.minutes);
        const remMs = mins * 60_000;
        set({
          sleepTimer: {
            active: true,
            duration_minutes: mins,
            finish_current_track: finish,
            waiting_track_end: false,
            target_timestamp_ms: now + remMs,
            remaining_ms: remMs,
          },
          sleepTimerSyncedAtMs: now,
        });
        scheduleDemoSleepExpiry(remMs);
        return;
      }

      if (opts.finishCurrentTrack !== undefined) {
        const finish = opts.finishCurrentTrack;
        if (!prev.sleepTimer.active) {
          if (finish) {
            clearDemoSleepTimeout();
            set({
              sleepTimer: {
                active: true,
                duration_minutes: 0,
                finish_current_track: true,
                waiting_track_end: true,
                target_timestamp_ms: null,
                remaining_ms: 0,
              },
              sleepTimerSyncedAtMs: now,
            });
          }
          return;
        }
        if (prev.sleepTimer.waiting_track_end && !finish) {
          clearDemoSleepTimeout();
          set({
            playing: false,
            hostTimestampMs: now,
            sleepTimer: { ...DEFAULT_SLEEP_TIMER },
            sleepTimerSyncedAtMs: now,
          });
          return;
        }
        const remMs = computeRemainingSleepMs(prev.sleepTimer, prev.sleepTimerSyncedAtMs, now);
        set({
          sleepTimer: {
            ...prev.sleepTimer,
            finish_current_track: finish,
            remaining_ms: remMs,
          },
          sleepTimerSyncedAtMs: now,
        });
      }
    },

    cancelSleepTimer: async () => {
      await get().setSleepTimer({ enabled: false });
    },

    setMode: (mode) => {
      if (isTauri()) {
        set({ mode });
        void invoke<PlayerSnapshot>("player_set_mode", { mode })
          .then(async (snap) => {
            get().applySnapshot(snap);
            await get().syncQueueFromCore();
          })
          .catch(() => {});
        return;
      }
      set((prev) => {
        if (mode === "shuffle" && prev.mode !== "shuffle") {
          const base = prev.originalQueue.length > 0 ? prev.originalQueue : prev.queue;
          return {
            mode,
            originalQueue: base,
            queue: shuffleTracksKeepingCurrent(base, prev.currentTrack.id),
          };
        }
        if (mode !== "shuffle" && prev.mode === "shuffle") {
          return {
            mode,
            queue: prev.originalQueue.length > 0 ? prev.originalQueue : prev.queue,
          };
        }
        return { mode };
      });
    },

    cycleMode: () => {
      const cur = get().mode;
      const idx = PLAY_MODE_ORDER.indexOf(cur);
      const next = PLAY_MODE_ORDER[(idx + 1) % PLAY_MODE_ORDER.length] ?? "sequential";
      get().setMode(next);
    },

    setQuality: async (quality) => {
      set({ quality });
      if (isTauri()) {
        try {
          const normalized = await invoke<string>("player_set_quality", { quality });
          if (normalized in QUALITY_LABEL) {
            set({ quality: normalized as QualityLevel });
          }
        } catch {
          // ignore
        }
      }
    },

    cycleQuality: async () => {
      const cur = get().quality;
      const idx = QUALITY_CYCLE.indexOf(cur);
      const next = QUALITY_CYCLE[(idx + 1) % QUALITY_CYCLE.length] ?? "exhigh";
      await get().setQuality(next);
    },

    syncTrackLike: (trackId, liked) => {
      set((s) => {
        let likedIds = s.likedIds;
        if (likedIds) {
          const next = new Set(likedIds);
          if (liked) next.add(trackId);
          else next.delete(trackId);
          likedIds = next;
        }
        return {
          likedIds,
          currentTrack:
            s.currentTrack.id === trackId ? { ...s.currentTrack, liked } : s.currentTrack,
          queue: s.queue.map((t) => (t.id === trackId ? { ...t, liked } : t)),
          originalQueue: s.originalQueue.map((t) => (t.id === trackId ? { ...t, liked } : t)),
        };
      });
    },
  };
});

/** Convert any quality label to a cycle key (used when hydrating UI badges). */
export function qualityLevelFromLabel(label: string): QualityLevel {
  return QUALITY_LEVEL_OF_LABEL[label] ?? "exhigh";
}

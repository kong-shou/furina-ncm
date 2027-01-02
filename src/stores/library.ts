import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import QRCode from "qrcode";
import {
  DEFAULT_COVER_URL,
  DEMO_DAILY_TRACKS,
  DEMO_LIKED_TRACKS,
  DEMO_PLAYLISTS,
  DEMO_TRACKS,
  demoPlaylistTracks,
  lyricForDemoTrack,
} from "../lib/demo";
import { isTauri } from "../lib/env";
import {
  findLikedPlaylist,
  isLikedPlaylist,
  todayISO,
  type DailyRec,
  type LyricData,
  type Playlist,
  type PlaylistCreateInput,
  type PlaylistDetail,
  type PlaylistSummary,
  type PlaylistTrackOp,
  type QrSession,
  type QrStatus,
  type Track,
  type UserProfile,
} from "../lib/models";
import {
  addTracksToPlaylist,
  createPlaylist as createPlaylistRemote,
  deletePlaylistRemote,
  listPlaylists,
  loadAlbumSubscriptions as loadAlbumSubscriptionsRemote,
  reloadPlaylistDetail,
  removeTracksFromPlaylist,
  setAlbumSubscribed,
  setPlaylistSubscribed,
  updatePlaylistRemote,
} from "../services/playlist";
import { usePlayerStore } from "./player";
import { useUiStore } from "./ui";

export type AuthStatus = "demo" | "logged_out" | "loading" | "logged_in";

export interface QrView {
  key: string;
  url: string;
  dataUrl: string;
  placeholder: boolean;
}

const EMPTY_LYRIC: LyricData = {
  lines: [],
  source: "lrc",
  has_translation: false,
  instrumental: false,
  provider: "none",
  has_phonetics: false,
};

interface LibraryState {
  authStatus: AuthStatus;
  profile: UserProfile | null;
  /** True ONLY in standalone browser preview (!isTauri); always false in desktop Tauri runtime. */
  demoMode: boolean;
  playlists: PlaylistSummary[];
  activePlaylistId: number;
  playlistTracks: Track[];
  dailyTracks: Track[];
  dailyDate: string;
  dailyFromCache: boolean;
  likedIds: Set<number>;
  likedTracks: Track[];
  lyric: LyricData;
  lyricTrackId: number | null;
  loginOpen: boolean;
  qr: QrView | null;
  qrStatus: QrStatus | null;
  qrLoading: boolean;
  error: string | null;
  /** playlistId → 是否正有一次曲目写入进行中（同歌单写入串行化）。 */
  playlistWritePending: Record<number, boolean>;
  /** 已收藏专辑 id 列表（服务端不回传单条状态，本地自维护）。 */
  albumSubscribedIds: number[];
  /** `playlist:<id>` / `album:<id>` → 收藏类请求是否在飞。 */
  subscriptionPending: Record<string, boolean>;

  hydrate: () => Promise<void>;
  loadDaily: (force?: boolean) => Promise<void>;
  dislikeDaily: (trackId: number) => Promise<void>;
  loadPlaylist: (id: number, force?: boolean) => Promise<void>;
  refreshPlaylist: (id?: number) => Promise<void>;
  toggleLike: (trackId: number) => Promise<void>;
  loadLyricFor: (track: Track) => Promise<void>;
  applyLyricUpdate: (trackId: number, data: LyricData) => void;
  openLoginModal: () => void;
  closeLoginModal: () => void;
  createQr: () => Promise<void>;
  pollQr: () => Promise<void>;
  createPlaylist: (input: PlaylistCreateInput) => Promise<Playlist | null>;
  updatePlaylist: (
    playlistId: number,
    patch: { name?: string; description?: string }
  ) => Promise<boolean>;
  deletePlaylist: (playlistId: number) => Promise<boolean>;
  refreshPlaylists: () => Promise<boolean>;
  addToPlaylist: (playlistId: number, trackIds: number[]) => Promise<boolean>;
  removeFromPlaylist: (playlistId: number, trackIds: number[]) => Promise<boolean>;
  togglePlaylistSubscribe: (playlistId: number) => Promise<boolean>;
  toggleAlbumSubscribe: (albumId: number) => Promise<boolean>;
  loadAlbumSubscriptions: () => Promise<void>;
  isPlaylistSubscribed: (playlistId: number) => boolean;
  isAlbumSubscribed: (albumId: number) => boolean;
  logout: () => Promise<void>;
}

function withLikes(tracks: Track[], liked: Set<number>): Track[] {
  return tracks.map((t) => ({ ...t, liked: liked.has(t.id) }));
}

function initialLiked(): Set<number> {
  return new Set(DEMO_TRACKS.filter((t) => t.liked).map((t) => t.id));
}

type PlaylistDetailPayload = PlaylistDetail & { from_cache?: boolean };

function restoreTrackIndex<T extends { id: number }>(
  list: T[],
  trackId: number,
  previousIndex: number
): T[] {
  if (previousIndex < 0) return list;
  const current = list.findIndex((t) => t.id === trackId);
  if (current < 0 || current === previousIndex) return list;
  const next = list.slice();
  const [item] = next.splice(current, 1);
  if (item) next.splice(Math.min(previousIndex, next.length), 0, item);
  return next;
}

/** 歌单曲目写入前的本地快照：失败时按原索引恢复，而不是简单增删。 */
interface PlaylistTrackSnapshot {
  /** 目标歌单是否正被展示（只有被展示时才动 `playlistTracks`）。 */
  active: boolean;
  /** 原曲目顺序（含 liked 标记）。 */
  tracks: Track[];
  /** 原 `track_count`。 */
  trackCount: number;
  /** 原曲目 id 顺序；非展示中的歌单拿不到全量时为 null。 */
  beforeIds: number[] | null;
}

function upsertPlaylistSummary(
  list: PlaylistSummary[],
  next: PlaylistSummary
): PlaylistSummary[] {
  return list.some((p) => p.id === next.id)
    ? list.map((p) => (p.id === next.id ? { ...p, ...next } : p))
    : [...list, next];
}

/** 入参防御：非正整数丢弃、重复按首次出现去重。 */
function normalizePlaylistTrackIds(trackIds: number[]): number[] {
  if (!Array.isArray(trackIds)) return [];
  const seen = new Set<number>();
  const out: number[] = [];
  for (const id of trackIds) {
    if (!Number.isInteger(id) || id <= 0) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * 按原索引回滚：快照里有、当前列表里没有的曲目插回它原来的位置，
 * 乐观新增进来的曲目被丢弃，其余曲目的相对顺序保持不变。
 */
function restorePlaylistTracks(current: Track[], snapshot: Track[]): Track[] {
  const keep = new Set(snapshot.map((t) => t.id));
  const next = current.filter((t) => keep.has(t.id));
  snapshot.forEach((track, index) => {
    if (next.some((t) => t.id === track.id)) return;
    next.splice(Math.min(index, next.length), 0, { ...track });
  });
  return next;
}

function sameIdOrder(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

// Monotonic per-key write sequence: a newer write on the same key supersedes the
// response of an older one, so a slow failure can never roll back a fresher edit.
let writeSeqCounter = 0;
const writeSeqByKey = new Map<string, number>();

/** 取该 key 的写入代次（导出以便单测直接验证取代规则）。 */
export function nextWriteSeq(key: string): number {
  writeSeqCounter += 1;
  writeSeqByKey.set(key, writeSeqCounter);
  return writeSeqCounter;
}

/** 该代次是否已被同 key 的更新写入取代（导出以便单测）。 */
export function isWriteSeqStale(key: string, seq: number): boolean {
  return writeSeqByKey.get(key) !== seq;
}

/**
 * 歌单可编辑判定（UI 用 selector 做前置禁用，数据层不硬拒）：
 * 「我喜欢的音乐」（`special_type === 5`，旧后端按名字兜底）与已收藏的他人歌单不可编辑。
 */
export function canEditPlaylist(playlist: PlaylistSummary | null | undefined): boolean {
  if (!playlist) return false;
  if (playlist.special_type === 5) return false;
  if (playlist.subscribed) return false;
  return !isLikedPlaylist(playlist);
}

const DESKTOP = isTauri();
const INITIAL_PLAYER_TRACK = usePlayerStore.getState().currentTrack;
// Monotonic id: rapidly switching playlists (or logging out mid-load) must not
// let an older `library_playlist_detail` response overwrite the active one.
let playlistRequestId = 0;

function safeUnrefError(err: unknown): string {
  return typeof err === "string" ? err : err instanceof Error ? err.message : "未知错误";
}

export const useLibraryStore = create<LibraryState>((set, get) => {
  // Local like edits recorded in order: a slow `liked_ids` hydrate replays the
  // edits that landed while its request was in flight instead of erasing them.
  const likeEditLog: Array<{ id: number; liked: boolean }> = [];
  const likeSeqByTrack = new Map<number, number>();
  let likeSeq = 0;

  const applyLikeLocal = (trackId: number, liked: boolean) => {
    likeSeq += 1;
    likeEditLog.push({ id: trackId, liked });
    likeSeqByTrack.set(trackId, likeSeq);
    set((s) => {
      const likedIds = new Set(s.likedIds);
      if (liked) likedIds.add(trackId);
      else likedIds.delete(trackId);
      const dailyTracks = s.dailyTracks.map((t) =>
        t.id === trackId ? { ...t, liked } : t
      );
      let playlistTracks = s.playlistTracks.map((t) =>
        t.id === trackId ? { ...t, liked } : t
      );
      const likedPlaylistId = s.demoMode
        ? 9001
        : (findLikedPlaylist(s.playlists)?.id ?? -1);
      if (s.activePlaylistId === likedPlaylistId && !liked) {
        playlistTracks = playlistTracks.filter((t) => t.id !== trackId);
      }
      if (s.activePlaylistId === likedPlaylistId && liked) {
        const fromSources =
          s.dailyTracks.find((t) => t.id === trackId) ??
          s.playlistTracks.find((t) => t.id === trackId) ??
          usePlayerStore.getState().currentTrack;
        if (
          fromSources &&
          fromSources.id === trackId &&
          !playlistTracks.some((t) => t.id === trackId)
        ) {
          playlistTracks = [{ ...fromSources, liked: true }, ...playlistTracks];
        }
      }
      const sourceTrack =
        s.dailyTracks.find((t) => t.id === trackId) ??
        s.playlistTracks.find((t) => t.id === trackId) ??
        s.likedTracks.find((t) => t.id === trackId) ??
        usePlayerStore.getState().queue.find((t) => t.id === trackId) ??
        (usePlayerStore.getState().currentTrack.id === trackId
          ? usePlayerStore.getState().currentTrack
          : undefined);
      let likedTracks = s.likedTracks
        .map((t) => (t.id === trackId ? { ...t, liked } : t))
        .filter((t) => t.liked);
      if (liked && sourceTrack && !likedTracks.some((t) => t.id === trackId)) {
        likedTracks = [{ ...sourceTrack, liked: true }, ...likedTracks];
      }
      const playlists = s.playlists.map((p) =>
        p.id === likedPlaylistId
          ? {
              ...p,
              track_count: Math.max(0, p.track_count + (liked ? 1 : -1)),
            }
          : p
      );
      return { likedIds, likedTracks, dailyTracks, playlistTracks, playlists };
    });
    // Player mirrors (current track + queues) derive their hearts from likedIds.
    usePlayerStore.getState().setLikedIds(get().likedIds);
  };

  const applyPlaylistDetail = (detail: PlaylistDetailPayload, requestId: number) => {
    if (requestId !== playlistRequestId) return;
    const liked = get().likedIds;
    let tracks = withLikes(detail.tracks, liked);
    const isLikedPl = isLikedPlaylist(detail.playlist, get().playlists);
    // `from_cache === false` marks an authoritative cloud snapshot. Legacy
    // payloads without the flag keep the old merge behavior so an in-flight
    // stale detail cannot drop a just-confirmed local heart.
    const authoritative = detail.from_cache === false;
    let reconciledLikedIds: Set<number> | null = null;
    let syncPlayerLikes = false;
    set((s) => {
      let nextLikedIds = s.likedIds;
      if (isLikedPl && authoritative) {
        syncPlayerLikes = true;
        // The liked playlist is the authoritative membership list: its full
        // 1005+ trackIds also repair a lagging/truncated likelist snapshot.
        if (tracks.some((t) => !nextLikedIds.has(t.id))) {
          nextLikedIds = new Set(nextLikedIds);
          for (const t of tracks) nextLikedIds.add(t.id);
          reconciledLikedIds = nextLikedIds;
        }
        tracks = tracks.map((t) => ({ ...t, liked: true }));
      }
      const knownLiked = s.likedTracks.filter((t) => nextLikedIds.has(t.id));
      const detailIds = new Set(tracks.map((t) => t.id));
      // A cached "liked" playlist detail may lag behind a just-confirmed like.
      // Only the cached placeholder merges still-liked local tracks missing
      // from the detail; an authoritative cloud snapshot must win completely.
      const extras =
        isLikedPl && !authoritative
          ? knownLiked
              .filter((t) => !detailIds.has(t.id))
              .map((t) => ({ ...t, liked: true }))
          : [];
      const playlistTracks = isLikedPl ? [...extras, ...tracks] : tracks;
      const likedTracks = isLikedPl
        ? [
            ...extras,
            ...tracks
              .filter((t) => nextLikedIds.has(t.id))
              .map((t) => ({ ...t, liked: true })),
          ]
        : knownLiked;
      const incoming = detail.playlist;
      const playlist =
        isLikedPl && !authoritative
          ? { ...incoming, track_count: Math.max(incoming.track_count, nextLikedIds.size) }
          : incoming;
      return {
        ...(nextLikedIds !== s.likedIds ? { likedIds: nextLikedIds } : {}),
        playlistTracks,
        likedTracks,
        playlists: s.playlists.some((p) => p.id === playlist.id)
          ? s.playlists.map((p) => (p.id === playlist.id ? playlist : p))
          : [...s.playlists, playlist],
        error: null,
      };
    });
    if (syncPlayerLikes || reconciledLikedIds) {
      usePlayerStore.getState().setLikedIds(get().likedIds);
    }
  };

  /** 从已加载的各路列表里找一首歌的完整信息（找不到就交给写后回读补齐）。 */
  const resolveKnownTrack = (trackId: number): Track | undefined => {
    const s = get();
    const player = usePlayerStore.getState();
    return (
      s.dailyTracks.find((t) => t.id === trackId) ??
      s.playlistTracks.find((t) => t.id === trackId) ??
      s.likedTracks.find((t) => t.id === trackId) ??
      player.queue.find((t) => t.id === trackId) ??
      (player.currentTrack.id === trackId ? player.currentTrack : undefined)
    );
  };

  /** 本地乐观增删：返回回滚所需的快照。 */
  const applyPlaylistTrackOpLocal = (
    op: PlaylistTrackOp,
    playlistId: number,
    trackIds: number[]
  ): PlaylistTrackSnapshot => {
    const s = get();
    const target = s.playlists.find((p) => p.id === playlistId);
    const trackCount = target?.track_count ?? 0;
    const active = s.activePlaylistId === playlistId;
    const tracks = s.playlistTracks.slice();
    const beforeIds = active ? tracks.map((t) => t.id) : null;
    const snapshot: PlaylistTrackSnapshot = { active, tracks, trackCount, beforeIds };
    const withCount = (count: number) =>
      s.playlists.map((p) => (p.id === playlistId ? { ...p, track_count: count } : p));

    if (op === "add") {
      if (!active) {
        set({ playlists: withCount(trackCount + trackIds.length) });
        return snapshot;
      }
      const present = new Set<number>(beforeIds ?? []);
      const liked = s.likedIds;
      const added: Track[] = [];
      for (const id of trackIds) {
        if (present.has(id)) continue;
        present.add(id);
        const known = resolveKnownTrack(id);
        // 本地没有这首歌的信息时先不上屏，写后回读会把它带回来。
        if (!known) continue;
        added.push({ ...known, liked: liked.has(id) });
      }
      const nextTracks = [...tracks, ...added];
      set({ playlistTracks: nextTracks, playlists: withCount(nextTracks.length) });
      return snapshot;
    }

    if (!active) {
      set({ playlists: withCount(Math.max(0, trackCount - trackIds.length)) });
      return snapshot;
    }
    const drop = new Set(trackIds);
    const nextTracks = tracks.filter((t) => !drop.has(t.id));
    set({ playlistTracks: nextTracks, playlists: withCount(nextTracks.length) });
    return snapshot;
  };

  const rollbackPlaylistTrackOp = (playlistId: number, snapshot: PlaylistTrackSnapshot) => {
    set((s) => ({
      ...(snapshot.active && s.activePlaylistId === playlistId
        ? { playlistTracks: restorePlaylistTracks(s.playlistTracks, snapshot.tracks) }
        : {}),
      playlists: s.playlists.map((p) =>
        p.id === playlistId ? { ...p, track_count: snapshot.trackCount } : p
      ),
    }));
  };

  /** 写后回读：远端为准，静默失败则按原索引回滚。 */
  const reconcilePlaylistWrite = (
    op: PlaylistTrackOp,
    playlistId: number,
    requestedIds: number[],
    snapshot: PlaylistTrackSnapshot,
    expectedIds: number[] | null,
    remote: PlaylistDetail
  ): boolean => {
    const remoteIds = remote.tracks.map((t) => t.id);
    const remoteSet = new Set(remoteIds);
    const applied =
      op === "add"
        ? requestedIds.every((id) => remoteSet.has(id))
        : requestedIds.every((id) => !remoteSet.has(id));
    if (!applied) {
      // 200 但远端未变（del 不存在的曲目也会返回 200）：按失败回滚，不留假成功。
      rollbackPlaylistTrackOp(playlistId, snapshot);
      set({ error: "歌单写入未生效：写后回读与本地结果不一致，已回滚" });
      return false;
    }
    const summary = remote.playlist;
    const trackCount = summary.track_count > 0 ? summary.track_count : remote.tracks.length;
    const drifted = expectedIds !== null && !sameIdOrder(remoteIds, expectedIds);
    const tracks = withLikes(remote.tracks, get().likedIds);
    set((s) => ({
      ...(s.activePlaylistId === playlistId ? { playlistTracks: tracks } : {}),
      playlists: upsertPlaylistSummary(s.playlists, { ...summary, track_count: trackCount }),
      error: drifted ? "歌单已在远端变化：已按远端结果刷新列表" : null,
    }));
    return true;
  };

  const applyPlaylistTrackWrite = async (
    op: PlaylistTrackOp,
    playlistId: number,
    trackIds: number[]
  ): Promise<boolean> => {
    if (!Number.isInteger(playlistId) || playlistId <= 0) {
      set({ error: "歌单 ID 无效：需要正整数" });
      return false;
    }
    const ids = normalizePlaylistTrackIds(trackIds);
    if (ids.length === 0) {
      set({ error: "曲目列表为空：至少需要选择 1 首歌" });
      return false;
    }
    if (!isTauri()) {
      // 演示环境：只在本地做乐观增删，不触达后端。
      applyPlaylistTrackOpLocal(op, playlistId, ids);
      set({ error: null });
      return true;
    }
    const s = get();
    if (s.authStatus !== "logged_in") {
      set({ error: "请先扫码登录网易云音乐以同步歌单" });
      return false;
    }
    if (s.playlistWritePending[playlistId]) {
      set({ error: "该歌单正有一次写入进行中，请稍后再试" });
      return false;
    }
    const seqKey = `playlist:${playlistId}`;
    const snapshot = applyPlaylistTrackOpLocal(op, playlistId, ids);
    const beforeIds = snapshot.beforeIds;
    const expectedIds = beforeIds
      ? op === "add"
        ? [...beforeIds, ...ids.filter((id) => !beforeIds.includes(id))]
        : beforeIds.filter((id) => !ids.includes(id))
      : null;
    const seq = nextWriteSeq(seqKey);
    set((st) => ({
      playlistWritePending: { ...st.playlistWritePending, [playlistId]: true },
    }));
    try {
      if (op === "add") await addTracksToPlaylist(playlistId, ids);
      else await removeTracksFromPlaylist(playlistId, ids);
      if (isWriteSeqStale(seqKey, seq)) return false;
      let remote: PlaylistDetail;
      try {
        // 必须绕过本地快照：缓存里是写入前的落库结果。
        remote = await reloadPlaylistDetail(playlistId);
      } catch (err) {
        if (isWriteSeqStale(seqKey, seq)) return false;
        // 写已提交但无法确认远端：保留乐观结果，如实说明未校验。
        set({ error: `歌单已提交，但回读校验失败：${safeUnrefError(err)}` });
        return true;
      }
      if (isWriteSeqStale(seqKey, seq)) return false;
      return reconcilePlaylistWrite(op, playlistId, ids, snapshot, expectedIds, remote);
    } catch (err) {
      if (isWriteSeqStale(seqKey, seq)) return false;
      rollbackPlaylistTrackOp(playlistId, snapshot);
      set({ error: `歌单写入失败：${safeUnrefError(err)}` });
      return false;
    } finally {
      set((st) => {
        const next = { ...st.playlistWritePending };
        delete next[playlistId];
        return { playlistWritePending: next };
      });
    }
  };

  const isSubscriptionInFlight = (key: string): boolean =>
    get().subscriptionPending[key] === true;

  const setSubscriptionPending = (key: string, pending: boolean) => {
    set((s) => {
      const next = { ...s.subscriptionPending };
      if (pending) next[key] = true;
      else delete next[key];
      return { subscriptionPending: next };
    });
  };

  /** 演示环境用的自增歌单 id，避开演示曲库里已有的一段。 */
  const nextDemoPlaylistId = (list: readonly PlaylistSummary[]): number => {
    const maxId = list.reduce((max, p) => (p.id > max ? p.id : max), 9000);
    return maxId + 1;
  };

  const loadRemoteLibrary = async () => {
    try {
      const playlists = await invoke<PlaylistSummary[]>("library_playlists");
      set({ playlists });
      if (playlists.length > 0) {
        const likedPl = findLikedPlaylist(playlists);
        const first = likedPl ?? playlists[0];
        if (first) {
          set({ activePlaylistId: first.id });
          await get().loadPlaylist(first.id);
          if (likedPl && first.id === likedPl.id) {
            set((s) => {
              const fromPlaylist = s.playlistTracks
                .filter((t) => s.likedIds.has(t.id))
                .map((t) => ({ ...t, liked: true }));
              const ids = new Set(fromPlaylist.map((t) => t.id));
              return {
                likedTracks: [
                  ...s.likedTracks.filter((t) => s.likedIds.has(t.id) && !ids.has(t.id)),
                  ...fromPlaylist,
                ],
              };
            });
          }
        }
      }
    } catch (err) {
      set({ error: `同步歌单失败：${safeUnrefError(err)}` });
    }
    try {
      const daily = await invoke<DailyRec>("daily_recommend", { force: false });
      const liked = get().likedIds;
      set({
        dailyTracks: withLikes(daily.tracks, liked),
        dailyDate: daily.date,
        dailyFromCache: daily.from_cache,
      });
    } catch (err) {
      set((s) => ({ error: s.error ?? `同步每日推荐失败：${safeUnrefError(err)}` }));
    }
  };

  const placeholderQr = async (message: string): Promise<QrView> => {
    const key = `demo-${Date.now().toString(36)}`;
    const url = `https://music.163.com/login?codekey=${key}`;
    let dataUrl = "";
    try {
      dataUrl = await QRCode.toDataURL(url, {
        width: 360,
        margin: 1,
        color: { dark: "#0E2A47", light: "#FFFFFF" },
      });
    } catch {
      dataUrl = "";
    }
    set({
      qrStatus: {
        code: 801,
        status: "等待扫码",
        message,
        logged_in: false,
        profile: null,
      },
    });
    return { key, url, dataUrl, placeholder: true };
  };

  return {
    authStatus: DESKTOP ? "loading" : "demo",
    profile: null,
    demoMode: !DESKTOP,
    playlists: DESKTOP ? [] : DEMO_PLAYLISTS,
    activePlaylistId: DESKTOP ? 0 : 9001,
    playlistTracks: DESKTOP ? [] : demoPlaylistTracks(9001),
    dailyTracks: DESKTOP ? [] : DEMO_DAILY_TRACKS,
    dailyDate: todayISO(),
    dailyFromCache: false,
    likedIds: DESKTOP ? new Set<number>() : initialLiked(),
    likedTracks: DESKTOP ? [] : DEMO_LIKED_TRACKS,
    lyric: DESKTOP ? EMPTY_LYRIC : lyricForDemoTrack(INITIAL_PLAYER_TRACK.id),
    lyricTrackId: DESKTOP ? null : INITIAL_PLAYER_TRACK.id,
    loginOpen: false,
    qr: null,
    qrStatus: null,
    qrLoading: false,
    error: null,
    playlistWritePending: {},
    albumSubscribedIds: [],
    subscriptionPending: {},

    hydrate: async () => {
      if (!isTauri()) {
        set({
          authStatus: "demo",
          demoMode: true,
          profile: null,
          playlists: DEMO_PLAYLISTS,
          dailyTracks: DEMO_DAILY_TRACKS,
          dailyDate: todayISO(),
          likedIds: initialLiked(),
          likedTracks: DEMO_LIKED_TRACKS,
          playlistTracks: demoPlaylistTracks(get().activePlaylistId || 9001),
        });
        usePlayerStore.getState().setLikedIds(get().likedIds);
        return;
      }
      const likeEditStart = likeEditLog.length;
      set({ authStatus: "loading", demoMode: false, error: null });
      let profile: UserProfile | null = null;
      try {
        profile = await invoke<UserProfile | null>("auth_profile");
      } catch {
        profile = null;
      }
      if (profile && profile.user_id > 0) {
        let likedIds: Set<number>;
        try {
          const ids = await invoke<number[]>("liked_ids");
          likedIds = new Set(ids);
        } catch {
          // A transient likelist failure must not wipe every heart to unliked:
          // fall back to the locally known set.
          likedIds = new Set(get().likedIds);
        }
        // Replay toggles made while `liked_ids` was in flight; the snapshot can
        // predate them (and the server endpoint may lag behind a just-confirmed like).
        for (const edit of likeEditLog.slice(likeEditStart)) {
          if (edit.liked) likedIds.add(edit.id);
          else likedIds.delete(edit.id);
        }
        set({
          authStatus: "logged_in",
          demoMode: false,
          profile,
          likedIds,
          likedTracks: [],
          error: null,
        });
        usePlayerStore.getState().setLikedIds(likedIds);
        await loadRemoteLibrary();
        return;
      }
      // Production desktop logged-out state: clean empty collections, ZERO fake demo data.
      playlistRequestId += 1;
      set({
        authStatus: "logged_out",
        demoMode: false,
        profile: null,
        playlists: [],
        activePlaylistId: 0,
        playlistTracks: [],
        dailyTracks: [],
        dailyDate: todayISO(),
        dailyFromCache: false,
        likedIds: new Set<number>(),
        likedTracks: [],
        playlistWritePending: {},
        albumSubscribedIds: [],
        subscriptionPending: {},
        error: null,
      });
      usePlayerStore.getState().setLikedIds(get().likedIds);
    },

    loadDaily: async (force = false) => {
      if (!isTauri() && get().demoMode) {
        const rotated = force
          ? [...DEMO_DAILY_TRACKS.slice(3), ...DEMO_DAILY_TRACKS.slice(0, 3)]
          : DEMO_DAILY_TRACKS;
        set({ dailyTracks: rotated, dailyDate: todayISO(), dailyFromCache: !force });
        return;
      }
      if (get().authStatus !== "logged_in") {
        set({ error: "请先扫码登录网易云音乐以获取每日推荐" });
        return;
      }
      try {
        const daily = await invoke<DailyRec>("daily_recommend", { force });
        set({
          dailyTracks: withLikes(daily.tracks, get().likedIds),
          dailyDate: daily.date,
          dailyFromCache: daily.from_cache,
          error: null,
        });
      } catch (err) {
        set({ error: safeUnrefError(err) });
      }
    },

    dislikeDaily: async (trackId) => {
      const removeLocal = () => {
        set((s) => ({
          dailyTracks: s.dailyTracks.filter((t) => t.id !== trackId),
        }));
        const player = usePlayerStore.getState();
        if (player.queueKind === "normal") {
          const filtered = player.queue.filter((t) => t.id !== trackId);
          if (filtered.length !== player.queue.length && filtered.length > 0) {
            usePlayerStore.setState({ queue: filtered });
          }
        }
      };
      if (isTauri()) {
        if (get().authStatus !== "logged_in") {
          set({ error: "请先扫码登录网易云音乐" });
          return;
        }
        try {
          await invoke("daily_dislike", { trackId });
          removeLocal();
          return;
        } catch (err) {
          set({ error: safeUnrefError(err) });
          return;
        }
      }
      removeLocal();
    },

    loadPlaylist: async (id, force = false) => {
      const requestId = (playlistRequestId += 1);
      // 本次 load 是否已经成功上屏过（缓存快照或云端快照）。
      // 只有「一次都没上屏」时才允许在失败分支清空列表，避免离线/重验失败
      // 把已经渲染好的缓存曲目擦掉。
      let applied = false;
      set({ activePlaylistId: id });
      if (!isTauri() && get().demoMode) {
        const tracks = demoPlaylistTracks(id);
        const s = get();
        const known = s.playlists.some((p) => p.id === id);
        // 演示环境没有真实歌单详情：未收录的歌单补一条占位摘要进 playlists，
        // 让「收藏 / 取消收藏」与头部回显都能按 id 命中，而不是回落到别的歌单。
        set({
          playlistTracks: tracks,
          error: null,
          ...(known
            ? {}
            : {
                playlists: [
                  ...s.playlists,
                  {
                    id,
                    name: `演示歌单 ${id}`,
                    cover_url: DEFAULT_COVER_URL,
                    track_count: tracks.length,
                    creator: "演示曲库",
                    description: "演示环境占位歌单（未收藏）",
                    subscribed: false,
                  },
                ],
              }),
        });
        return;
      }
      try {
        if (!force) {
          // Instant placeholder from the local SQLite snapshot.
          const cached = await invoke<PlaylistDetailPayload>("library_playlist_detail", {
            id,
            force: false,
          });
          if (requestId !== playlistRequestId) return;
          applyPlaylistDetail(cached, requestId);
          applied = true;
          // Cache is only a placeholder: whenever it was actually served from
          // SQLite, immediately revalidate against the cloud in the background
          // of this same load (latest response still guarded by requestId).
          if (cached.from_cache !== true || get().authStatus !== "logged_in") return;
        }
        const fresh = await invoke<PlaylistDetailPayload>("library_playlist_detail", {
          id,
          force: true,
        });
        if (requestId !== playlistRequestId) return;
        applyPlaylistDetail(fresh, requestId);
        applied = true;
      } catch (err) {
        if (requestId !== playlistRequestId) return;
        // 一次都没上屏却失败了：清掉上一个歌单的曲目，避免头部占位与列表张冠李戴。
        set({
          error: safeUnrefError(err),
          ...(applied ? {} : { playlistTracks: [] }),
        });
      }
    },

    refreshPlaylist: async (id) => {
      await get().loadPlaylist(id ?? get().activePlaylistId, true);
    },

    toggleLike: async (trackId) => {
      if (trackId <= 0) return;
      const s = get();
      if (isTauri() && s.authStatus !== "logged_in") {
        set({ error: "请先扫码登录网易云音乐以同步红心", loginOpen: true });
        return;
      }
      // likedIds is the single source of truth: a stale copy in a list or in the
      // player queue can never flip the direction of the request.
      const liked = !s.likedIds.has(trackId);
      const previousLikedIndex = s.likedTracks.findIndex((t) => t.id === trackId);
      const previousPlaylistIndex = s.playlistTracks.findIndex((t) => t.id === trackId);
      applyLikeLocal(trackId, liked);
      const seq = likeSeqByTrack.get(trackId);
      if (liked) {
        useUiStore.getState().bumpLikePulse();
      }
      if (isTauri()) {
        try {
          const result = await invoke<boolean>("toggle_like", { trackId, liked });
          // A newer click on the same track superseded this request; let it win.
          if (likeSeqByTrack.get(trackId) !== seq) return;
          if (typeof result === "boolean" && result !== liked) {
            applyLikeLocal(trackId, result);
          }
        } catch (err) {
          if (likeSeqByTrack.get(trackId) !== seq) return;
          applyLikeLocal(trackId, !liked);
          // Restore the exact previous position of this track in both lists
          // (rollback must also undo the "prepend newest heart" ordering).
          set((st) => ({
            likedTracks: restoreTrackIndex(st.likedTracks, trackId, previousLikedIndex),
            playlistTracks: restoreTrackIndex(st.playlistTracks, trackId, previousPlaylistIndex),
            error: safeUnrefError(err),
          }));
        }
      }
    },

    loadLyricFor: async (track) => {
      if (track.id <= 0) {
        set({ lyric: EMPTY_LYRIC, lyricTrackId: null });
        return;
      }
      if (
        get().lyricTrackId === track.id &&
        (get().lyric.lines.length > 0 || Boolean(get().lyric.instrumental))
      ) {
        return;
      }
      if (isTauri()) {
        set({ lyricTrackId: track.id, lyric: EMPTY_LYRIC });
        try {
          const data = await invoke<LyricData>("get_lyric", {
            trackId: track.id,
            title: track.title,
            artist: track.artist,
            album: track.album,
            durationMs: track.duration_ms,
          });
          if (usePlayerStore.getState().currentTrack.id !== track.id) return;
          set({ lyric: data, lyricTrackId: track.id });
        } catch {
          if (usePlayerStore.getState().currentTrack.id === track.id) {
            set({ lyric: EMPTY_LYRIC, lyricTrackId: track.id });
          }
        }
        return;
      }
      set({ lyric: lyricForDemoTrack(track.id), lyricTrackId: track.id });
    },

    applyLyricUpdate: (trackId, data) => {
      if (trackId <= 0) return;
      if (usePlayerStore.getState().currentTrack.id !== trackId) return;
      set({ lyric: data, lyricTrackId: trackId });
    },

    openLoginModal: () => {
      set({ loginOpen: true });
      const { qr, qrLoading, qrStatus, authStatus } = get();
      if (authStatus === "logged_in") return;
      if ((!qr || qrStatus?.code === 800 || qrStatus?.code === -1) && !qrLoading) {
        void get().createQr();
      }
    },

    closeLoginModal: () => set({ loginOpen: false }),

    createQr: async () => {
      set({ qrLoading: true, qrStatus: null });
      if (isTauri()) {
        try {
          const session = await invoke<QrSession>("auth_qr_create");
          let dataUrl = "";
          try {
            dataUrl = await QRCode.toDataURL(session.url, {
              width: 360,
              margin: 1,
              color: { dark: "#0E2A47", light: "#FFFFFF" },
            });
          } catch {
            dataUrl = "";
          }
          set({
            qr: { ...session, dataUrl, placeholder: false },
            qrLoading: false,
            qrStatus: {
              code: 801,
              status: "等待扫码",
              message: "请打开网易云音乐 App，扫描二维码登录。",
              logged_in: false,
              profile: null,
            },
          });
          return;
        } catch (err) {
          set({
            qr: null,
            qrLoading: false,
            qrStatus: {
              code: -1,
              status: "获取二维码失败",
              message: `无法连接网易云登录接口：${safeUnrefError(err)}`,
              logged_in: false,
              profile: null,
            },
          });
          return;
        }
      }
      const placeholder = await placeholderQr(
        "演示环境：占位二维码，桌面端将连接官方登录接口。"
      );
      set({ qr: placeholder, qrLoading: false });
    },

    pollQr: async () => {
      const { qr, qrStatus } = get();
      if (!qr || qrStatus?.logged_in) return;
      if (qr.placeholder || !isTauri()) {
        set({
          qrStatus: {
            code: 801,
            status: "等待扫码",
            message: "演示环境：占位二维码，桌面端将连接官方登录接口。",
            logged_in: false,
            profile: null,
          },
        });
        return;
      }
      try {
        const status = await invoke<QrStatus>("auth_qr_check", { key: qr.key });
        set({ qrStatus: status });
        if (status.logged_in) {
          await get().hydrate();
          set({ loginOpen: false, qr: null });
        } else if (status.code === 800) {
          set({ qr: null, qrStatus: status });
        }
      } catch (err) {
        set({
          qrStatus: {
            code: -1,
            status: "等待超时",
            message: `登录状态查询失败：${safeUnrefError(err)}`,
            logged_in: false,
            profile: null,
          },
        });
      }
    },

    createPlaylist: async (input) => {
      const name = typeof input?.name === "string" ? input.name.trim() : "";
      if (!name) {
        set({ error: "歌单名称不能为空" });
        return null;
      }
      const s = get();
      if (!isTauri()) {
        // 演示环境：本地建一个占位歌单，让「新建并加入」流程在预览里也能走通。
        const created: Playlist = {
          id: nextDemoPlaylistId(s.playlists),
          name,
          cover_url: "",
          track_count: 0,
          creator: s.profile?.nickname || "我",
          description: "",
          subscribed: false,
        };
        set((st) => ({ playlists: [...st.playlists, created], error: null }));
        return created;
      }
      if (s.authStatus !== "logged_in") {
        set({ error: "请先扫码登录网易云音乐以新建歌单" });
        return null;
      }
      try {
        const created = await createPlaylistRemote({ ...input, name });
        // 本地 upsert 优先：避免为了一个新歌单整表重拉。
        set((st) => ({
          playlists: upsertPlaylistSummary(st.playlists, created),
          error: null,
        }));
        return created;
      } catch (err) {
        set({ error: `新建歌单失败：${safeUnrefError(err)}` });
        return null;
      }
    },

    updatePlaylist: async (playlistId, patch) => {
      if (!Number.isInteger(playlistId) || playlistId <= 0) {
        set({ error: "歌单 ID 无效：需要正整数" });
        return false;
      }
      const payload: { name?: string; description?: string } = {};
      if (typeof patch.name === "string") {
        const name = patch.name.trim();
        if (!name) {
          set({ error: "歌单名不能为空" });
          return false;
        }
        payload.name = Array.from(name).slice(0, 40).join("");
      }
      if (typeof patch.description === "string") {
        payload.description = Array.from(patch.description.trim()).slice(0, 1000).join("");
      }
      if (payload.name === undefined && payload.description === undefined) {
        set({ error: "没有需要更新的字段（name / description 至少提供一个）" });
        return false;
      }
      const s = get();
      if (!isTauri()) {
        set((st) => ({
          playlists: st.playlists.map((p) =>
            p.id === playlistId
              ? {
                  ...p,
                  ...(payload.name !== undefined ? { name: payload.name } : {}),
                  ...(payload.description !== undefined
                    ? { description: payload.description }
                    : {}),
                }
              : p
          ),
          error: null,
        }));
        return true;
      }
      if (s.authStatus !== "logged_in") {
        set({ error: "请先扫码登录网易云音乐" });
        return false;
      }
      try {
        const res = await updatePlaylistRemote(playlistId, payload);
        set((st) => ({
          playlists: st.playlists.map((p) =>
            p.id === playlistId
              ? {
                  ...p,
                  ...(res.name !== null ? { name: res.name } : {}),
                  ...(res.description !== null ? { description: res.description } : {}),
                }
              : p
          ),
          error: null,
        }));
        await get().refreshPlaylists();
        return true;
      } catch (err) {
        set({ error: `更新歌单失败：${safeUnrefError(err)}` });
        return false;
      }
    },

    deletePlaylist: async (playlistId) => {
      if (!Number.isInteger(playlistId) || playlistId <= 0) {
        set({ error: "歌单 ID 无效：需要正整数" });
        return false;
      }
      const s = get();
      const target = s.playlists.find((p) => p.id === playlistId);
      if (!target) {
        set({ error: "歌单不存在，无法删除" });
        return false;
      }
      if (
        target.subscribed ||
        target.special_type === 5 ||
        isLikedPlaylist(target, s.playlists) ||
        !canEditPlaylist(target)
      ) {
        set({ error: "仅支持删除自建歌单（「我喜欢的音乐」与他人收藏歌单不可删除）" });
        return false;
      }
      if (!isTauri()) {
        const remaining = s.playlists.filter((p) => p.id !== playlistId);
        set({ playlists: remaining, error: null });
        if (s.activePlaylistId === playlistId) {
          const next = remaining.find((p) => p.special_type === 5) ?? remaining[0];
          if (next) await get().loadPlaylist(next.id);
          else set({ activePlaylistId: 0, playlistTracks: [] });
        }
        return true;
      }
      if (s.authStatus !== "logged_in") {
        set({ error: "请先扫码登录网易云音乐" });
        return false;
      }
      try {
        await deletePlaylistRemote(playlistId);
      } catch (err) {
        set({ error: `删除歌单失败：${safeUnrefError(err)}` });
        return false;
      }
      const refreshed = await get().refreshPlaylists();
      if (!refreshed) {
        set((st) => ({
          playlists: st.playlists.filter((p) => p.id !== playlistId),
        }));
      }
      if (get().activePlaylistId === playlistId) {
        const list = get().playlists;
        const next = findLikedPlaylist(list) ?? list[0];
        if (next) await get().loadPlaylist(next.id);
        else set({ activePlaylistId: 0, playlistTracks: [] });
      }
      set({ error: null });
      return true;
    },

    refreshPlaylists: async () => {
      if (!isTauri()) return true;
      try {
        const list = await listPlaylists();
        set({ playlists: list, error: null });
        return true;
      } catch (err) {
        set({ error: `同步歌单列表失败：${safeUnrefError(err)}` });
        return false;
      }
    },

    addToPlaylist: async (playlistId, trackIds) =>
      applyPlaylistTrackWrite("add", playlistId, trackIds),

    removeFromPlaylist: async (playlistId, trackIds) =>
      applyPlaylistTrackWrite("del", playlistId, trackIds),

    togglePlaylistSubscribe: async (playlistId) => {
      if (!Number.isInteger(playlistId) || playlistId <= 0) {
        set({ error: "歌单 ID 无效：需要正整数" });
        return false;
      }
      const s = get();
      if (isTauri() && s.authStatus !== "logged_in") {
        set({ error: "请先扫码登录网易云音乐以收藏歌单" });
        return false;
      }
      const target = s.playlists.find((p) => p.id === playlistId);
      if (!target) {
        set({ error: "歌单不存在，无法收藏" });
        return false;
      }
      const key = `playlist:${playlistId}`;
      if (isSubscriptionInFlight(key)) {
        set({ error: "该歌单的收藏操作进行中，请稍后再试" });
        return false;
      }
      const next = !target.subscribed;
      const seqKey = `subscribe:${key}`;
      const seq = nextWriteSeq(seqKey);
      setSubscriptionPending(key, true);
      set((st) => ({
        playlists: st.playlists.map((p) =>
          p.id === playlistId ? { ...p, subscribed: next } : p
        ),
        error: null,
      }));
      try {
        if (isTauri()) await setPlaylistSubscribed(playlistId, next);
        if (isWriteSeqStale(seqKey, seq)) return false;
        return true;
      } catch (err) {
        if (isWriteSeqStale(seqKey, seq)) return false;
        set((st) => ({
          playlists: st.playlists.map((p) =>
            p.id === playlistId ? { ...p, subscribed: target.subscribed } : p
          ),
          error: `收藏歌单失败：${safeUnrefError(err)}`,
        }));
        return false;
      } finally {
        setSubscriptionPending(key, false);
      }
    },

    toggleAlbumSubscribe: async (albumId) => {
      if (!Number.isInteger(albumId) || albumId <= 0) {
        set({ error: "专辑 ID 无效：需要正整数" });
        return false;
      }
      const s = get();
      if (isTauri() && s.authStatus !== "logged_in") {
        set({ error: "请先扫码登录网易云音乐以收藏专辑" });
        return false;
      }
      const key = `album:${albumId}`;
      if (isSubscriptionInFlight(key)) {
        set({ error: "该专辑的收藏操作进行中，请稍后再试" });
        return false;
      }
      const wasSubscribed = s.albumSubscribedIds.includes(albumId);
      const next = !wasSubscribed;
      const seqKey = `subscribe:${key}`;
      const seq = nextWriteSeq(seqKey);
      setSubscriptionPending(key, true);
      set((st) => ({
        albumSubscribedIds: next
          ? [...st.albumSubscribedIds.filter((id) => id !== albumId), albumId]
          : st.albumSubscribedIds.filter((id) => id !== albumId),
        error: null,
      }));
      try {
        if (isTauri()) await setAlbumSubscribed(albumId, next);
        if (isWriteSeqStale(seqKey, seq)) return false;
        return true;
      } catch (err) {
        if (isWriteSeqStale(seqKey, seq)) return false;
        set((st) => ({
          albumSubscribedIds: wasSubscribed
            ? [...st.albumSubscribedIds.filter((id) => id !== albumId), albumId]
            : st.albumSubscribedIds.filter((id) => id !== albumId),
          error: `收藏专辑失败：${safeUnrefError(err)}`,
        }));
        return false;
      } finally {
        setSubscriptionPending(key, false);
      }
    },

    loadAlbumSubscriptions: async () => {
      if (!isTauri()) return;
      if (get().authStatus !== "logged_in") {
        set({ error: "请先扫码登录网易云音乐以同步收藏专辑" });
        return;
      }
      try {
        const albums = await loadAlbumSubscriptionsRemote();
        set({
          albumSubscribedIds: albums.map((a) => a.id),
          error: null,
        });
      } catch (err) {
        set({ error: `同步收藏专辑失败：${safeUnrefError(err)}` });
      }
    },

    isPlaylistSubscribed: (playlistId) =>
      get().playlists.find((p) => p.id === playlistId)?.subscribed === true,

    isAlbumSubscribed: (albumId) => get().albumSubscribedIds.includes(albumId),

    logout: async () => {
      if (isTauri()) {
        try {
          await invoke("auth_logout");
        } catch {
          // ignore
        }
        playlistRequestId += 1;
        set({
          authStatus: "logged_out",
          demoMode: false,
          profile: null,
          playlists: [],
          activePlaylistId: 0,
          playlistTracks: [],
          dailyTracks: [],
          dailyDate: todayISO(),
          dailyFromCache: false,
          likedIds: new Set<number>(),
          likedTracks: [],
          qr: null,
          qrStatus: null,
          loginOpen: false,
          playlistWritePending: {},
          albumSubscribedIds: [],
          subscriptionPending: {},
          error: null,
        });
        usePlayerStore.getState().setLikedIds(get().likedIds);
        return;
      }
      set({
        authStatus: "demo",
        demoMode: true,
        profile: null,
        playlists: DEMO_PLAYLISTS,
        activePlaylistId: 9001,
        playlistTracks: demoPlaylistTracks(9001),
        dailyTracks: DEMO_DAILY_TRACKS,
        dailyDate: todayISO(),
        likedIds: initialLiked(),
        likedTracks: DEMO_LIKED_TRACKS,
        lyric: lyricForDemoTrack(usePlayerStore.getState().currentTrack.id),
        lyricTrackId: usePlayerStore.getState().currentTrack.id,
        loginOpen: false,
        playlistWritePending: {},
        albumSubscribedIds: [],
        subscriptionPending: {},
      });
      usePlayerStore.getState().setLikedIds(get().likedIds);
    },
  };
});

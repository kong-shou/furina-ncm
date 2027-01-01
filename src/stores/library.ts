import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import QRCode from "qrcode";
import {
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
  type PlaylistDetail,
  type PlaylistSummary,
  type QrSession,
  type QrStatus,
  type Track,
  type UserProfile,
} from "../lib/models";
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
      set({ activePlaylistId: id });
      if (!isTauri() && get().demoMode) {
        set({ playlistTracks: demoPlaylistTracks(id) });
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
      } catch (err) {
        if (requestId !== playlistRequestId) return;
        set({ error: safeUnrefError(err) });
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
      });
      usePlayerStore.getState().setLikedIds(get().likedIds);
    },
  };
});

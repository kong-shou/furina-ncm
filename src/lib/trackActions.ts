import type { DownloadTask, PlaylistSummary, Track } from "./models";
import { matchesAnyNormalizedField } from "./searchNormalize";

export type TrackDownloadStatus = "idle" | "active" | "done";
export type PlaylistFilterTab = "all" | "created" | "subscribed";

const ACTIVE_DOWNLOAD_STATES = new Set(["queued", "running", "tagging"]);

/** Build a fast lookup map from track_id to current download status. */
export function buildDownloadStatusMap(tasks: DownloadTask[]): Map<number, TrackDownloadStatus> {
  const map = new Map<number, TrackDownloadStatus>();
  for (const task of tasks) {
    if (task.state === "done") {
      map.set(task.track_id, "done");
    } else if (ACTIVE_DOWNLOAD_STATES.has(task.state)) {
      if (map.get(task.track_id) !== "done") {
        map.set(task.track_id, "active");
      }
    }
  }
  return map;
}

export function getTrackDownloadStatus(
  trackId: number,
  statusMap: ReadonlyMap<number, TrackDownloadStatus>
): TrackDownloadStatus {
  return statusMap.get(trackId) ?? "idle";
}

/** Return unique tracks that are neither already cached (`done`) nor actively downloading. */
export function filterDownloadableTracks(
  tracks: Track[],
  tasks: DownloadTask[]
): Track[] {
  const statusMap = buildDownloadStatusMap(tasks);
  const seen = new Set<number>();
  const out: Track[] = [];
  for (const t of tracks) {
    if (t.id <= 0 || seen.has(t.id)) continue;
    if (statusMap.has(t.id)) continue;
    seen.add(t.id);
    out.push(t);
  }
  return out;
}

/** Filter playlists by ownership tab (`all` | `created` | `subscribed`) and keyword (简繁/罗马音兼容). */
export function filterPlaylists(
  playlists: PlaylistSummary[],
  tab: PlaylistFilterTab,
  query: string
): PlaylistSummary[] {
  const hasQuery = query.trim().length > 0;
  return playlists.filter((pl) => {
    if (tab === "created" && pl.subscribed) return false;
    if (tab === "subscribed" && !pl.subscribed) return false;
    if (!hasQuery) return true;
    return matchesAnyNormalizedField([pl.name, pl.creator, pl.description], query);
  });
}

/** Filter tracks by keyword across title / artist / album (简繁 + 罗马音兼容). */
export function filterTracks(tracks: Track[], query: string): Track[] {
  if (!query.trim()) return tracks;
  return tracks.filter((track) =>
    matchesAnyNormalizedField(
      [track.title, track.artist, track.album, ...(track.artists ?? []).map((a) => a.name)],
      query
    )
  );
}

/** Filter offline/download tasks by keyword across title / artist / album / quality. */
export function filterDownloadTasks(tasks: DownloadTask[], query: string): DownloadTask[] {
  if (!query.trim()) return tasks;
  return tasks.filter((task) =>
    matchesAnyNormalizedField([task.title, task.artist, task.album, task.quality], query)
  );
}

export function countPlaylistGroups(playlists: PlaylistSummary[]): {
  all: number;
  created: number;
  subscribed: number;
} {
  let created = 0;
  let subscribed = 0;
  for (const pl of playlists) {
    if (pl.subscribed) subscribed += 1;
    else created += 1;
  }
  return { all: playlists.length, created, subscribed };
}

export function toggleIdInSet(current: ReadonlySet<number>, id: number): Set<number> {
  const next = new Set(current);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

export interface TrackActionRuntimeContext {
  track: Track;
  source: "daily" | "playlist" | "liked" | "album" | "artist" | "search" | "history" | "cloud" | "queue" | "simi";
  liked: boolean;
  queueBusy: boolean;
  playlistId?: number;
  canEditCurrentPlaylist?: boolean;
  cloudSongId?: number;
  cloudMatchedSongId?: number;
  play: () => void | Promise<void>;
  playNext: () => void | Promise<void>;
  addToPlaylist: () => void;
  toggleLike: () => void | Promise<void>;
  openSimiSongs: () => void;
  openArtist: (artistId: number, name: string) => void;
  openAlbum: (albumId: number, name: string) => void;
  openComments: () => void;
  copyLink: () => void | Promise<void>;
  copyTitleArtist: () => void | Promise<void>;
  copyTitleOnly: () => void | Promise<void>;
  download: () => void | Promise<void>;
  removeFromPlaylist?: () => void | Promise<void>;
  dislikeDaily?: () => void | Promise<void>;
  removeFromQueue?: () => void | Promise<void>;
  unmatchCloud?: () => void | Promise<void>;
}

export interface TrackActionDef {
  id: string;
  label: string;
  group: "playback" | "library" | "navigate" | "utility" | "danger";
  danger?: boolean;
  hint?: string;
  enabled: (ctx: TrackActionRuntimeContext) => boolean;
  run: (ctx: TrackActionRuntimeContext) => void | Promise<void>;
}

export function resolveTrackArtists(track: Track): Array<{ id: number; name: string }> {
  if (Array.isArray(track.artists) && track.artists.length > 0) {
    return track.artists.filter((a) => Boolean(a?.name?.trim())).map((a) => ({ id: Number(a.id) || 0, name: a.name.trim() }));
  }
  const n = track.artist?.trim();
  return n ? [{ id: 0, name: n }] : [];
}

export function formatSongShareUrl(trackId: number): string {
  return `https://music.163.com/song?id=${trackId}`;
}

export function buildTrackMenuActions(ctx: TrackActionRuntimeContext): TrackActionDef[] {
  const list: TrackActionDef[] = [
    { id: "play", label: "立即播放", group: "playback", enabled: (c) => c.track.id > 0, run: (c) => c.play() },
    { id: "play-next", label: "下一首播放", group: "playback", hint: ctx.queueBusy ? "队列忙" : undefined, enabled: (c) => c.track.id > 0 && !c.queueBusy, run: (c) => c.playNext() },
    { id: "add-to-playlist", label: "添加到歌单…", group: "library", enabled: (c) => c.track.id > 0, run: (c) => c.addToPlaylist() },
    { id: "toggle-like", label: ctx.liked ? "取消喜欢" : "喜欢这首歌", group: "library", enabled: (c) => c.track.id > 0, run: (c) => c.toggleLike() },
    { id: "simi-songs", label: "查看相似歌曲", group: "library", enabled: (c) => c.track.id > 0, run: (c) => c.openSimiSongs() },
  ];
  const artists = resolveTrackArtists(ctx.track);
  if (artists.length === 0) {
    list.push({ id: "open-artist-empty", label: "查看歌手", group: "navigate", hint: "无信息", enabled: () => false, run: () => {} });
  } else {
    artists.slice(0, 4).forEach((a, i) => {
      list.push({
        id: `open-artist-${i}-${a.id}`,
        label: artists.length === 1 ? `查看歌手：${a.name}` : `歌手：${a.name}`,
        group: "navigate",
        hint: a.id > 0 ? undefined : "无 ID",
        enabled: () => a.id > 0,
        run: (c) => c.openArtist(a.id, a.name),
      });
    });
  }
  const albumId = Number(ctx.track.album_id) || 0;
  list.push(
    { id: "open-album", label: ctx.track.album ? `查看专辑：${ctx.track.album}` : "查看专辑", group: "navigate", hint: albumId > 0 ? undefined : "无专辑 ID", enabled: () => albumId > 0, run: (c) => c.openAlbum(albumId, c.track.album || "") },
    { id: "comments", label: "查看评论", group: "utility", enabled: (c) => c.track.id > 0, run: (c) => c.openComments() },
    { id: "download", label: "下载到本地", group: "utility", enabled: (c) => c.track.id > 0, run: (c) => c.download() },
    { id: "copy-link", label: "复制歌曲链接", group: "utility", enabled: (c) => c.track.id > 0, run: (c) => c.copyLink() },
    { id: "copy-title-artist", label: "复制「歌名 - 歌手」", group: "utility", enabled: (c) => Boolean(c.track.title), run: (c) => c.copyTitleArtist() },
    { id: "copy-title-only", label: "仅复制歌名", group: "utility", enabled: (c) => Boolean(c.track.title), run: (c) => c.copyTitleOnly() }
  );
  if (ctx.source === "playlist" && (ctx.playlistId ?? 0) > 0 && ctx.removeFromPlaylist) {
    list.push({ id: "remove-from-playlist", label: "从当前歌单移除", group: "danger", danger: true, hint: ctx.canEditCurrentPlaylist ? undefined : "不可编辑", enabled: (c) => Boolean(c.canEditCurrentPlaylist && c.removeFromPlaylist), run: (c) => c.removeFromPlaylist?.() });
  }
  if (ctx.source === "daily" && ctx.dislikeDaily) {
    list.push({ id: "daily-dislike", label: "不感兴趣", group: "danger", danger: true, enabled: (c) => c.track.id > 0 && Boolean(c.dislikeDaily), run: (c) => c.dislikeDaily?.() });
  }
  if (ctx.source === "queue" && ctx.removeFromQueue) {
    list.push({ id: "remove-from-queue", label: "从队列移除", group: "danger", danger: true, hint: ctx.queueBusy ? "队列忙" : undefined, enabled: (c) => c.track.id > 0 && !c.queueBusy && Boolean(c.removeFromQueue), run: (c) => c.removeFromQueue?.() });
  }
  if (ctx.source === "cloud" && (ctx.cloudMatchedSongId ?? 0) > 0 && ctx.unmatchCloud) {
    list.push({ id: "cloud-unmatch", label: "云盘取消匹配", group: "danger", danger: true, enabled: (c) => (c.cloudSongId ?? 0) > 0 && Boolean(c.unmatchCloud), run: (c) => c.unmatchCloud?.() });
  }
  return list;
}

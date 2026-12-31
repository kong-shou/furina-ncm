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

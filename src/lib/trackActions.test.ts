import { describe, expect, it } from "vitest";
import { DEMO_PLAYLISTS, DEMO_TRACKS } from "./demo";
import { HEART_MODE_INFO } from "./heartMode";
import type { DownloadTask, PlaylistSummary, Track } from "./models";
import {
  buildDownloadStatusMap,
  countPlaylistGroups,
  filterDownloadTasks,
  filterDownloadableTracks,
  filterPlaylists,
  filterTracks,
  getTrackDownloadStatus,
  toggleIdInSet,
} from "./trackActions";

function makeTask(trackId: number, state: DownloadTask["state"]): DownloadTask {
  return {
    track_id: trackId,
    title: `Track ${trackId}`,
    artist: "HOYO-MiX",
    album: "Fontaine",
    cover_url: "",
    quality: "Hi-Res",
    state,
    progress: state === "done" ? 1 : 0.4,
    bytes: 1000,
    total_bytes: 2000,
    path: state === "done" ? "D:/Music/test.flac" : "",
    error: null,
    local_priority: state === "done",
    updated_at: 1,
  };
}

describe("trackActions · 下载状态、批量下载过滤与多歌单分组", () => {
  it("maps download states accurately and excludes active/done tracks from batch downloads", () => {
    const t1 = DEMO_TRACKS[0]!;
    const t2 = DEMO_TRACKS[1]!;
    const t3 = DEMO_TRACKS[2]!;
    const t4 = DEMO_TRACKS[3]!;
    const tasks: DownloadTask[] = [
      makeTask(t1.id, "done"),
      makeTask(t2.id, "running"),
      makeTask(t3.id, "failed"),
    ];
    const map = buildDownloadStatusMap(tasks);
    expect(getTrackDownloadStatus(t1.id, map)).toBe("done");
    expect(getTrackDownloadStatus(t2.id, map)).toBe("active");
    expect(getTrackDownloadStatus(t3.id, map)).toBe("idle");
    expect(getTrackDownloadStatus(t4.id, map)).toBe("idle");

    const pending = filterDownloadableTracks([t1, t2, t3, t4, t4], tasks);
    expect(pending.map((t) => t.id)).toEqual([t3.id, t4.id]);
  });

  it("counts and filters created vs subscribed playlists by tab and keyword", () => {
    const counts = countPlaylistGroups(DEMO_PLAYLISTS);
    expect(counts.all).toBe(DEMO_PLAYLISTS.length);
    expect(counts.created + counts.subscribed).toBe(counts.all);

    const created = filterPlaylists(DEMO_PLAYLISTS, "created", "");
    expect(created.every((p) => !p.subscribed)).toBe(true);
    const subscribed = filterPlaylists(DEMO_PLAYLISTS, "subscribed", "");
    expect(subscribed.every((p) => p.subscribed)).toBe(true);

    const searched = filterPlaylists(DEMO_PLAYLISTS, "all", "深海");
    expect(searched.length).toBe(1);
    expect(searched[0]!.name).toContain("深海");
  });

  it("toggles selection ids cleanly and exposes Heart Mode provenance copy", () => {
    const s1 = toggleIdInSet(new Set<number>(), 42);
    expect(s1.has(42)).toBe(true);
    const s2 = toggleIdInSet(s1, 42);
    expect(s2.has(42)).toBe(false);

    expect(HEART_MODE_INFO.short).toContain("网易云");
    expect(HEART_MODE_INFO.detail).toContain("intelligence");
  });

  it("matches playlists across traditional/simplified Chinese and romaji", () => {
    const playlists: PlaylistSummary[] = [
      {
        id: 1,
        name: "星夜獨舞·夢幻",
        cover_url: "",
        track_count: 3,
        creator: "晨露工坊",
        description: "夜色中的星之篇章",
        subscribed: true,
      },
      {
        id: 2,
        name: "きらきら星",
        cover_url: "",
        track_count: 2,
        creator: "教会唱诗班",
        description: "hoshi no uta",
        subscribed: false,
      },
    ];
    // 简体 query hits traditional playlist name/description.
    expect(filterPlaylists(playlists, "subscribed", "星夜独舞").map((p) => p.id)).toEqual([1]);
    expect(filterPlaylists(playlists, "subscribed", "梦幻").map((p) => p.id)).toEqual([1]);
    // Traditional query hits simplified creator.
    expect(filterPlaylists(playlists, "all", "教會唱詩班").map((p) => p.id)).toContain(2);
    // Romaji hits kana title, and hiragana/katakana are interchangeable.
    expect(filterPlaylists(playlists, "all", "kirakira").map((p) => p.id)).toEqual([2]);
    expect(filterPlaylists(playlists, "all", "キラキラ").map((p) => p.id)).toEqual([2]);
    expect(filterPlaylists(playlists, "created", "hoshi").map((p) => p.id)).toEqual([2]);
  });

  it("filters tracks and download tasks with normalized matching", () => {
    const tracks: Track[] = [
      {
        id: 11,
        title: "ほしのうた",
        artist: "Aimer",
        album: "夢幻",
        duration_ms: 200000,
        quality_label: "无损 FLAC",
        liked: false,
      },
      {
        id: 12,
        title: "星夜独舞",
        artist: "晨露工坊",
        album: "Fontaine",
        duration_ms: 180000,
        quality_label: "极高",
        liked: false,
      },
    ];
    expect(filterTracks(tracks, "")).toBe(tracks);
    expect(filterTracks(tracks, "hoshi").map((t) => t.id)).toEqual([11]);
    expect(filterTracks(tracks, "星夜獨舞").map((t) => t.id)).toEqual([12]);
    expect(filterTracks(tracks, "梦幻").map((t) => t.id)).toEqual([11]);
    expect(filterTracks(tracks, "aimer").map((t) => t.id)).toEqual([11]);
    expect(filterTracks(tracks, "不存在")).toEqual([]);

    const tasks = [
      makeTask(11, "done"),
      { ...makeTask(12, "done"), title: "星夜獨舞", artist: "晨露工坊", quality: "无损 FLAC" },
    ];
    expect(filterDownloadTasks(tasks, "星夜独舞").map((t) => t.track_id)).toEqual([12]);
    expect(filterDownloadTasks(tasks, "無損").map((t) => t.track_id)).toEqual([12]);
    expect(filterDownloadTasks(tasks, "fontaine").map((t) => t.track_id)).toEqual([11, 12]);
    expect(filterDownloadTasks(tasks, "")).toBe(tasks);
  });
});

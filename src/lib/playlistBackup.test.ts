import { describe, expect, it } from "vitest";
import {
  BACKUP_VERSION,
  buildImportedPreview,
  defaultBackupFileName,
  formatExportedAt,
  formatImportSummary,
  importedToPlayableTracks,
  parsePlaylistBackupJson,
  parsePlaylistBackupM3u8,
  parsePlaylistBackupText,
  safeBackupFileStem,
  serializePlaylistBackupJson,
  serializePlaylistBackupM3u8,
  type BackupTrackInput,
} from "./playlistBackup";

const sampleTracks: BackupTrackInput[] = [
  {
    id: 1001,
    title: "星夜独舞",
    artist: "晨露工坊",
    album: "Fontaine",
    duration_ms: 245_600,
    quality_label: "无损 FLAC",
  },
  {
    id: 0,
    title: "本地曲目",
    artist: "未知歌手",
    album: "",
    duration_ms: 180_000,
    quality_label: "高码率",
    path: "D:\\Music\\local.flac",
  },
];

describe("playlistBackup serialization", () => {
  it("exports and re-parses a structured JSON backup with matching metadata", () => {
    const exportedAt = "2026-12-30T10:00:00+08:00";
    const raw = serializePlaylistBackupJson("我喜欢的音乐", sampleTracks, exportedAt);
    const doc = JSON.parse(raw) as Record<string, unknown>;
    expect(doc.version).toBe(BACKUP_VERSION);
    expect(doc.playlist_name).toBe("我喜欢的音乐");
    expect(doc.exported_at).toBe(exportedAt);
    const list = doc.tracks as Array<Record<string, unknown>>;
    expect(list).toHaveLength(2);
    expect(list[0]).toEqual({
      id: 1001,
      title: "星夜独舞",
      artist: "晨露工坊",
      album: "Fontaine",
      duration_ms: 245_600,
      quality_label: "无损 FLAC",
    });
    expect(list[1]!.path).toBe("D:\\Music\\local.flac");

    const parsed = parsePlaylistBackupJson(raw);
    expect(parsed.format).toBe("json");
    expect(parsed.skipped).toBe(0);
    expect(parsed.backup).toEqual({
      version: BACKUP_VERSION,
      playlist_name: "我喜欢的音乐",
      exported_at: exportedAt,
      tracks: [
        {
          id: 1001,
          title: "星夜独舞",
          artist: "晨露工坊",
          album: "Fontaine",
          duration_ms: 245_600,
          quality_label: "无损 FLAC",
        },
        {
          id: 0,
          title: "本地曲目",
          artist: "未知歌手",
          album: "",
          duration_ms: 180_000,
          quality_label: "高码率",
          path: "D:\\Music\\local.flac",
        },
      ],
    });
  });

  it("applies fallbacks for blank titles/artists and drops invalid JSON entries", () => {
    const raw = JSON.stringify({
      version: 1,
      playlist_name: "  我的歌单\n",
      exported_at: "",
      tracks: [
        { id: 7, title: "", artist: "", path: "D:/Music/未命名.mp3" },
        { id: 0, title: "", artist: "x" },
        "bad",
        null,
      ],
    });
    const parsed = parsePlaylistBackupJson(raw);
    expect(parsed.backup.playlist_name).toBe("我的歌单");
    expect(parsed.backup.tracks[0]).toMatchObject({
      id: 7,
      title: "未命名",
      artist: "未知歌手",
      path: "D:/Music/未命名.mp3",
    });
    // Entries with neither id nor path are dropped and counted as skipped.
    expect(parsed.skipped).toBe(3);
    expect(parsed.backup.tracks).toHaveLength(1);
  });

  it("rejects invalid JSON, missing version and unsupported versions", () => {
    expect(() => parsePlaylistBackupJson("")).toThrow("备份文件为空");
    expect(() => parsePlaylistBackupJson("{oops")).toThrow("解析 JSON 备份失败");
    expect(() => parsePlaylistBackupJson("[]")).toThrow("根节点必须为对象");
    expect(() => parsePlaylistBackupJson(JSON.stringify({ tracks: [] }))).toThrow("缺少 version 字段");
    expect(() => parsePlaylistBackupJson(JSON.stringify({ version: 2, tracks: [] }))).toThrow(
      "不支持的备份版本：2"
    );
  });

  it("serializes M3U8 with #EXTM3U header, EXTINF lines and local paths / furina URIs", () => {
    const exportedAt = "2026-12-30T10:00:00+08:00";
    const text = serializePlaylistBackupM3u8("我喜欢的音乐", sampleTracks, exportedAt);
    const lines = text.trimEnd().split("\n");
    expect(lines).toEqual([
      "#EXTM3U",
      "#PLAYLIST:我喜欢的音乐",
      "#FURINA-EXPORTED-AT:2026-12-30T10:00:00+08:00",
      "#EXTINF:245,晨露工坊 - 星夜独舞",
      "furina://track/1001",
      "#EXTINF:180,未知歌手 - 本地曲目",
      "D:\\Music\\local.flac",
    ]);
  });

  it("round-trips M3U8 with BOM and CRLF line endings", () => {
    const raw =
      "\uFEFF#EXTM3U\r\n#PLAYLIST:夜间歌单\r\n#EXTINF:200,歌手甲 - 曲目一\r\nfurina://track/42\r\n" +
      "#EXTINF:-1,本地文件\r\nC:\\Music\\song.flac\r\nC:\\Music\\plain.mp3\r\n";
    const parsed = parsePlaylistBackupM3u8(raw, "fallback");
    expect(parsed.format).toBe("m3u8");
    expect(parsed.backup.playlist_name).toBe("夜间歌单");
    expect(parsed.backup.tracks).toEqual([
      {
        id: 42,
        title: "曲目一",
        artist: "歌手甲",
        album: "",
        duration_ms: 200_000,
        quality_label: "",
      },
      {
        id: 0,
        title: "本地文件",
        artist: "未知歌手",
        album: "",
        duration_ms: 0,
        quality_label: "",
        path: "C:\\Music\\song.flac",
      },
      {
        id: 0,
        title: "plain",
        artist: "未知歌手",
        album: "",
        duration_ms: 0,
        quality_label: "",
        path: "C:\\Music\\plain.mp3",
      },
    ]);
    expect(parsed.skipped).toBe(0);
  });

  it("counts orphan EXTINF lines and broken furina URIs as skipped", () => {
    const raw = [
      "#EXTM3U",
      "#EXTINF:10,孤儿条目",
      "#EXTINF:20,有效 - 曲目",
      "furina://track/not-a-number",
      "furina://track/88",
      "#EXTINF:30,后面没有路径",
    ].join("\n");
    const parsed = parsePlaylistBackupM3u8(raw);
    expect(parsed.skipped).toBe(3);
    expect(parsed.backup.tracks).toHaveLength(1);
    // The broken URI consumed the preceding EXTINF; the trailing track has no metadata line.
    expect(parsed.backup.tracks[0]).toMatchObject({
      id: 88,
      title: "曲目 #88",
      artist: "未知歌手",
      duration_ms: 0,
    });
    expect(() => parsePlaylistBackupM3u8("   ")).toThrow("备份文件为空");
    expect(() => parsePlaylistBackupM3u8("not a playlist\njust text")).toThrow(
      "未在 M3U8 文件中找到可导入的曲目"
    );
  });

  it("detects backup format from file extension first, then content", () => {
    const jsonText = serializePlaylistBackupJson("JSON 歌单", sampleTracks);
    const m3uText = serializePlaylistBackupM3u8("M3U 歌单", sampleTracks);
    expect(parsePlaylistBackupText(jsonText, "a.json").format).toBe("json");
    expect(parsePlaylistBackupText(jsonText, "unknown.txt").format).toBe("json");
    expect(parsePlaylistBackupText(m3uText, "list.m3u8").format).toBe("m3u8");
    expect(parsePlaylistBackupText(m3uText, "list.m3u").backup.playlist_name).toBe("M3U 歌单");
    const noName = parsePlaylistBackupText("#EXTM3U\n#EXTINF:1,A - B\nfurina://track/5\n", "我的收藏.m3u8");
    expect(noName.backup.playlist_name).toBe("我的收藏");
  });

  it("builds safe export names and timestamps", () => {
    expect(safeBackupFileStem("  my:list/2026*  ")).toBe("my_list_2026_");
    expect(safeBackupFileStem("...")).toBe("playlist");
    expect(safeBackupFileStem("")).toBe("playlist");
    expect(safeBackupFileStem("a".repeat(100))).toHaveLength(60);
    expect(defaultBackupFileName("我喜欢的音乐", "json")).toBe("我喜欢的音乐.furina-backup.json");
    expect(defaultBackupFileName("我喜欢的音乐", "m3u8")).toBe("我喜欢的音乐.m3u8");
    const stamp = formatExportedAt(new Date(2026, 11, 30, 9, 5, 7));
    expect(stamp).toMatch(/^2026-12-30T09:05:07[+-]\d{2}:\d{2}$/);
  });
});

describe("playlistBackup demo preview", () => {
  it("marks network/ID tracks playable and local-path tracks as non-playable in demo mode", () => {
    const parsed = parsePlaylistBackupJson(
      serializePlaylistBackupJson("混合歌单", sampleTracks, "2026-12-30T10:00:00+08:00")
    );
    const preview = buildImportedPreview(parsed, "D:/backups/mix.furina-backup.json");
    expect(preview.format).toBe("json");
    expect(preview.playlist_name).toBe("混合歌单");
    expect(preview.exported_at).toBe("2026-12-30T10:00:00+08:00");
    expect(preview.tracks).toHaveLength(2);
    expect(preview.tracks[0]).toMatchObject({ kind: "netease", playable: true, resolved_track_id: 1001 });
    expect(preview.tracks[1]).toMatchObject({ kind: "local_path", playable: false, resolved_track_id: 0 });
    expect(preview.warnings).toHaveLength(1);
    expect(preview.warnings[0]).toContain("D:\\Music\\local.flac");

    const playable = importedToPlayableTracks(preview);
    expect(playable).toHaveLength(1);
    expect(playable[0]).toEqual({
      id: 1001,
      title: "星夜独舞",
      artist: "晨露工坊",
      artists: [],
      album: "Fontaine",
      album_id: 0,
      cover_url: "",
      duration_ms: 245_600,
      quality_label: "无损 FLAC",
      liked: false,
      fee: 0,
    });
    expect(formatImportSummary(preview)).toBe("共 2 首 · 可播放 1 首");
  });

  it("summarizes skipped entries, warnings and registered local tracks", () => {
    const preview = {
      format: "json",
      source_path: "D:/backups/a.json",
      playlist_name: "歌单",
      exported_at: "",
      version: 1,
      skipped: 1,
      warnings: [],
      registered_local: 2,
      tracks: [
        {
          id: 1,
          resolved_track_id: 1,
          title: "A",
          artist: "晨露工坊",
          album: "",
          duration_ms: 0,
          quality_label: "",
          path: "",
          kind: "netease",
          playable: true,
        },
        {
          id: 2,
          resolved_track_id: 9_000_000_000_001,
          title: "B",
          artist: "未知歌手",
          album: "",
          duration_ms: 0,
          quality_label: "",
          path: "D:/Music/b.flac",
          kind: "local_library",
          playable: true,
        },
      ],
    };
    expect(formatImportSummary(preview)).toBe("共 2 首 · 可播放 2 首 · 跳过 1 首 · 登记本地曲目 2 首");
    const playable = importedToPlayableTracks(preview);
    expect(playable.map((t) => t.id)).toEqual([1, 9_000_000_000_001]);
  });

  it("turns skipped JSON entries into warnings in demo preview", () => {
    const parsed = parsePlaylistBackupJson(
      JSON.stringify({
        version: 1,
        playlist_name: "坏条目",
        tracks: [
          { id: 0, title: "" },
          { id: 0, title: "无ID无路径" },
        ],
      })
    );
    expect(parsed.skipped).toBe(1);
    expect(parsed.backup.tracks).toHaveLength(1);
    const preview = buildImportedPreview(parsed);
    expect(preview.tracks).toHaveLength(0);
    expect(preview.skipped).toBe(2);
    expect(preview.warnings[0]).toContain("无ID无路径");
    expect(importedToPlayableTracks(preview)).toHaveLength(0);
  });
});
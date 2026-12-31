import { describe, expect, it } from "vitest";
import {
  LOCAL_COVER_DEMO_NOTICE,
  LOCAL_SCAN_DEMO_NOTICE,
  backupKindLabel,
  buildDemoDuplicateReport,
  defaultDuplicateSelection,
  describeScanIssues,
  findDuplicateGroups,
  formatCoverMeta,
  formatRemovalSummary,
  formatScanNotice,
  isLocalScanTask,
  normalizeDedupeArtist,
  normalizeDedupeTitle,
  normalizeTagEditInput,
  qualityScore,
  qualityTier,
  summarizeDuplicateSelection,
  summarizeRemovalPlan,
  type DuplicateInput,
} from "./localLibrary";
import { LOCAL_SCAN_ORIGIN, type DownloadTask, type LocalScanOutcome } from "./models";

function makeTask(overrides: Partial<DownloadTask> = {}): DownloadTask {
  return {
    track_id: 1,
    title: "星夜独舞",
    artist: "晨露工坊",
    album: "Fontaine",
    cover_url: "",
    quality: "无损 FLAC",
    state: "done",
    progress: 1,
    bytes: 1024,
    total_bytes: 1024,
    path: "D:/Music/a.flac",
    error: null,
    local_priority: true,
    updated_at: 1,
    origin: "",
    ...overrides,
  };
}

function makeInput(overrides: Partial<DuplicateInput> = {}): DuplicateInput {
  return {
    track_id: 1,
    title: "星夜独舞",
    artist: "晨露工坊",
    album: "",
    path: "D:/Music/a.flac",
    quality: "无损 FLAC",
    bytes: 30_000_000,
    duration_ms: 240_000,
    origin: "",
    ...overrides,
  };
}

describe("localLibrary helpers", () => {
  it("detects local-scan origin only for local_scan tasks", () => {
    expect(isLocalScanTask(makeTask({ origin: LOCAL_SCAN_ORIGIN }))).toBe(true);
    expect(isLocalScanTask(makeTask({ origin: "" }))).toBe(false);
    expect(isLocalScanTask(makeTask({ origin: undefined }))).toBe(false);
    expect(isLocalScanTask(null)).toBe(false);
  });

  it("formats scan outcomes into a concise summary and per-item issues", () => {
    const outcome: LocalScanOutcome = {
      root: "D:/Music",
      added: 2,
      updated: 1,
      unchanged: 3,
      missing: 1,
      skipped: 1,
      failed: 1,
      items: [
        { path: "D:/Music/a.flac", title: "星夜独舞", track_id: 1, status: "added", reason: "" },
        { path: "D:/Music/b.mp3", title: "", track_id: 0, status: "failed", reason: "标签损坏" },
        { path: "D:/Music/c.part", title: "", track_id: 0, status: "skipped", reason: "临时文件" },
        { path: "D:/Music/gone.flac", title: "旧曲", track_id: 2, status: "missing", reason: "文件已不存在" },
      ],
      scan_dirs: ["D:/Music"],
    };
    expect(formatScanNotice(outcome)).toBe(
      "本地扫描完成（D:/Music）：新增 2 首 · 更新 1 首 · 未变化 3 首 · 移出失效 1 首 · 跳过 1 项 · 失败 1 项"
    );
    const issues = describeScanIssues(outcome, 10);
    expect(issues).toEqual([
      "失败：D:/Music/b.mp3（标签损坏）",
      "跳过：D:/Music/c.part（临时文件）",
      "移出失效：旧曲（文件已不存在）",
    ]);
    expect(describeScanIssues(outcome, 1)).toHaveLength(1);
    expect(
      formatScanNotice({ ...outcome, added: 0, updated: 0, unchanged: 0, missing: 0, skipped: 0, failed: 0 })
    ).toContain("未发现可入库的音频文件");
  });

  it("normalizes titles by removing brackets, feat tails, case and punctuation", () => {
    expect(normalizeDedupeTitle("星夜独舞 (Live)")).toBe("星夜独舞");
    expect(normalizeDedupeTitle("你好，世界！（伴奏）")).toBe("你好世界");
    expect(normalizeDedupeTitle("Light [Remastered] feat. Someone")).toBe("light");
    expect(normalizeDedupeTitle("A/B - C")).toBe("abc");
    expect(normalizeDedupeTitle("（纯括号）")).toBe("纯括号");
    expect(normalizeDedupeTitle("")).toBe("");
  });

  it("normalizes artists to the primary credit and blanks unknown names", () => {
    expect(normalizeDedupeArtist("晨露工坊 / 芙宁娜")).toBe("晨露工坊");
    expect(normalizeDedupeArtist("Unknown Artist")).toBe("");
    expect(normalizeDedupeArtist("未知歌手")).toBe("");
    expect(normalizeDedupeArtist("  周杰伦、方文山 ")).toBe("周杰伦");
  });

  it("ranks lossless > high bitrate > standard and breaks ties by bytes", () => {
    expect(qualityTier("无损 FLAC", "x.flac")).toBe(3);
    expect(qualityTier("", "x.wav")).toBe(3);
    expect(qualityTier("高码率", "x.mp3")).toBe(2);
    expect(qualityTier("", "x.opus")).toBe(2);
    expect(qualityTier("标准", "x.mp3")).toBe(1);
    expect(qualityScore("无损 FLAC", "x.flac", 10)).toBeGreaterThan(qualityScore("高码率", "x.mp3", 99_999));
    expect(qualityScore("", "x.mp3", 100)).toBeGreaterThan(qualityScore("", "x.mp3", 50));
    expect(qualityScore("", "x.mp3", 1e15)).toBe(qualityScore("", "x.mp3", 999_999_999_999));
  });

  it("groups same-title/same-artist copies and recommends the best quality", () => {
    const report = findDuplicateGroups([
      makeInput({ track_id: 1, path: "D:/cache/a.mp3", quality: "标准", bytes: 5_000_000 }),
      makeInput({ track_id: 2, title: "星夜独舞 (Live)", path: "D:/mus/a.flac", quality: "无损 FLAC", bytes: 30_000_000, origin: LOCAL_SCAN_ORIGIN }),
      makeInput({ track_id: 3, title: "别的歌", artist: "晨露工坊", path: "D:/cache/b.mp3", quality: "标准", bytes: 4_000_000 }),
    ]);
    expect(report.scanned).toBe(3);
    expect(report.group_count).toBe(1);
    expect(report.duplicate_count).toBe(1);
    const group = report.groups[0]!;
    expect(group.reason).toBe("同名同歌手");
    expect(group.recommended_track_id).toBe(2);
    expect(group.tracks.map((t) => t.track_id)).toEqual([2, 1]);
    expect(group.tracks[0]!.recommended).toBe(true);
    expect(group.tracks[0]!.is_local_scan).toBe(true);
    expect(group.tracks[1]!.recommended).toBe(false);
    expect(group.tracks[0]!.tier).toBe(3);
    expect(defaultDuplicateSelection(report)).toEqual([1]);
  });

  it("merges same-title tracks only when artists match or durations are close", () => {
    const report = findDuplicateGroups([
      makeInput({ track_id: 10, title: "星尘", artist: "歌手甲", duration_ms: 200_000 }),
      makeInput({ track_id: 11, title: "星尘", artist: "歌手乙", duration_ms: 201_500 }),
      makeInput({ track_id: 12, title: "星尘", artist: "歌手丙", duration_ms: 380_000 }),
      makeInput({ track_id: 13, title: "星尘", artist: "未知歌手", duration_ms: 0 }),
    ]);
    // 10 & 11 share title + close duration; 12 differs in both artist and duration; 13 has no duration/artist.
    const sizes = report.groups.map((g) => g.tracks.map((t) => t.track_id).sort((a, b) => a - b));
    expect(sizes).toContainEqual([10, 11]);
    expect(report.groups.every((g) => g.tracks.filter((t) => t.recommended).length === 1)).toBe(true);
    const closeGroup = report.groups.find((g) => g.tracks.some((t) => t.track_id === 10))!;
    expect(closeGroup.reason).toBe("同名且时长相近");
  });

  it("builds a demo duplicate report from done tasks only", () => {
    const report = buildDemoDuplicateReport([
      makeTask({ track_id: 1, path: "D:/cache/a.mp3", quality: "标准", bytes: 3_000_000, origin: "" }),
      makeTask({ track_id: 2, path: "D:/mus/a.flac", quality: "无损 FLAC", bytes: 28_000_000, origin: LOCAL_SCAN_ORIGIN }),
      makeTask({ track_id: 3, state: "failed", title: "星夜独舞" }),
    ]);
    expect(report.scanned).toBe(2);
    expect(report.group_count).toBe(1);
    expect(report.groups[0]!.recommended_track_id).toBe(2);
  });

  it("summarizes removal plans separately for index removal and cache deletion", () => {
    const tasks = [
      makeTask({ track_id: 1, origin: LOCAL_SCAN_ORIGIN }),
      makeTask({ track_id: 2, origin: "" }),
      makeTask({ track_id: 3, origin: LOCAL_SCAN_ORIGIN }),
    ];
    expect(summarizeRemovalPlan(tasks, [1, 2, 999])).toEqual({
      total: 2,
      localScanCount: 1,
      cacheCount: 1,
    });
    expect(
      formatRemovalSummary({ localScanRemoved: 1, cacheRemoved: 1, failed: 0 })
    ).toBe("已处理：移出本地索引 1 首（已保留原音乐文件） · 删除下载缓存 1 首");
    expect(formatRemovalSummary({ localScanRemoved: 0, cacheRemoved: 0, failed: 2 })).toBe(
      "已处理：失败 2 首"
    );
    expect(formatRemovalSummary({ localScanRemoved: 0, cacheRemoved: 0, failed: 0 })).toBe(
      "未移除任何曲目"
    );
  });

  it("counts selected duplicate candidates by storage kind", () => {
    const report = findDuplicateGroups([
      makeInput({ track_id: 1, path: "D:/cache/a.mp3", quality: "标准", bytes: 5_000_000 }),
      makeInput({ track_id: 2, path: "D:/cache/a2.mp3", quality: "标准", bytes: 4_000_000 }),
      makeInput({ track_id: 3, path: "D:/mus/a.flac", quality: "无损 FLAC", bytes: 30_000_000, origin: LOCAL_SCAN_ORIGIN }),
    ]);
    expect(summarizeDuplicateSelection(report, defaultDuplicateSelection(report))).toEqual({
      count: 2,
      localScanCount: 0,
      cacheCount: 2,
    });
    expect(summarizeDuplicateSelection(report, [3, 1])).toEqual({
      count: 2,
      localScanCount: 1,
      cacheCount: 1,
    });
  });

  it("validates tag edit input with the same fallbacks as the Rust writer", () => {
    expect(normalizeTagEditInput("  ", "x", "y")).toEqual({ error: "歌名不能为空" });
    expect(normalizeTagEditInput(" 新歌 ", "  ", " 新专辑 ")).toEqual({
      title: "新歌",
      artist: "未知歌手",
      album: "新专辑",
    });
    expect(normalizeTagEditInput("新歌", "歌手", "")).toEqual({
      title: "新歌",
      artist: "歌手",
      album: "",
    });
  });

  it("formats cover metadata and demo notices", () => {
    expect(formatCoverMeta("", 0)).toBe("无封面");
    expect(formatCoverMeta("image/png", 40 * 1024)).toBe("PNG · 40 KB");
    expect(formatCoverMeta("image/jpeg", 1.5 * 1024 * 1024)).toBe("JPEG · 1.5 MB");
    expect(LOCAL_SCAN_DEMO_NOTICE).toContain("演示模式");
    expect(LOCAL_COVER_DEMO_NOTICE).toContain("演示模式");
  });

  it("labels backup track kinds for preview badges", () => {
    expect(backupKindLabel("netease")).toBe("网易云曲目");
    expect(backupKindLabel("offline")).toBe("离线缓存");
    expect(backupKindLabel("local_library")).toBe("本地曲库");
    expect(backupKindLabel("local_path")).toBe("本地路径");
    expect(backupKindLabel("missing")).toBe("不可用");
    expect(backupKindLabel("custom")).toBe("custom");
  });
});
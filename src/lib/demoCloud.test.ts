import { describe, expect, it } from "vitest";
import {
  CLOUD_TOTAL_BYTES,
  DEMO_CLOUD_TRACKS,
  DEMO_UPLOAD_SAMPLES,
  advanceDemoUploads,
  applyCloudMatch,
  cloudQualityLabel,
  cloudTrackToTrack,
  cloudUploadStatusLine,
  createDemoCloudPage,
  createDemoCloudUploads,
  createDemoUploadTask,
  demoCloudMatch,
  demoCloudTrackFromUpload,
  demoCloudUsedBytes,
  demoMatchCandidates,
  demoMd5For,
  demoTotalChunks,
  demoUploadModeFor,
  hasActiveCloudUploads,
  isLosslessCloudLabel,
} from "./demoCloud";
import type { CloudTrack, CloudUploadTask } from "./models";

describe("cloud models · 容量 / 映射 / 音质标签", () => {
  it("builds a 60 GiB demo page with capacity, count and has_more=false", () => {
    const page = createDemoCloudPage();
    expect(page.tracks).toHaveLength(DEMO_CLOUD_TRACKS.length);
    expect(page.count).toBe(DEMO_CLOUD_TRACKS.length);
    expect(page.total_bytes).toBe(CLOUD_TOTAL_BYTES);
    expect(page.used_bytes).toBe(demoCloudUsedBytes(DEMO_CLOUD_TRACKS));
    expect(page.used_bytes).toBeGreaterThan(0);
    expect(page.used_bytes).toBeLessThan(page.total_bytes);
    expect(page.has_more).toBe(false);
  });

  it("derives quality labels from bitrate / extension like api/cloud.rs", () => {
    expect(cloudQualityLabel(2_116_800, "wav")).toBe("超清母带");
    expect(cloudQualityLabel(999_000, "flac")).toBe("Hi-Res");
    expect(cloudQualityLabel(740_000, "flac")).toBe("无损 FLAC");
    expect(cloudQualityLabel(320_000, "mp3")).toBe("极高");
    expect(cloudQualityLabel(192_000, "mp3")).toBe("较高");
    expect(cloudQualityLabel(128_000, "mp3")).toBe("标准");
    expect(isLosslessCloudLabel("Hi-Res")).toBe(true);
    expect(isLosslessCloudLabel("无损 FLAC")).toBe(true);
    expect(isLosslessCloudLabel("极高")).toBe(false);
  });

  it("maps matched cloud tracks to official ids and keeps cloud ids for unmatched ones", () => {
    const matched = DEMO_CLOUD_TRACKS.find((t) => t.matched_song_id > 0)!;
    const unmatched = DEMO_CLOUD_TRACKS.find((t) => t.matched_song_id === 0)!;
    expect(cloudTrackToTrack(matched).id).toBe(matched.matched_song_id);
    expect(cloudTrackToTrack(unmatched).id).toBe(unmatched.song_id);
    const bare: CloudTrack = { ...unmatched, cover_url: "", artist: "", album: "" };
    const mapped = cloudTrackToTrack(bare);
    expect(mapped.artist).toBe("未知歌手");
    expect(mapped.album).toBe("音乐云盘");
    expect(mapped.cover_url).toContain("default_cover");
  });
});

describe("cloud match · 曲库匹配（纯函数）", () => {
  it("rejects invalid / unknown target ids with a readable message", () => {
    const track = DEMO_CLOUD_TRACKS.find((t) => t.matched_song_id === 0)!;
    const bad = demoCloudMatch(track, 0);
    expect(bad.matched).toBe(false);
    expect(bad.track).toBeNull();
    expect(bad.message).toContain("有效的官方曲目 ID");

    const missing = demoCloudMatch(track, 999999);
    expect(missing.matched).toBe(false);
    expect(missing.message).toContain("#999999");
    expect(applyCloudMatch(track, missing)).toBe(track);
  });

  it("matches a valid official track and merges cover / album / title", () => {
    const track = DEMO_CLOUD_TRACKS.find((t) => t.matched_song_id === 0)!;
    const res = demoCloudMatch(track, 1);
    expect(res.matched).toBe(true);
    expect(res.matched_song_id).toBe(1);
    expect(res.track?.id).toBe(1);
    const merged = applyCloudMatch(track, res);
    expect(merged.matched_song_id).toBe(1);
    expect(merged.simple_song_id).toBe(1);
    expect(merged.title).toBe(res.track!.title);
    expect(merged.cover_url).toBe(res.track!.cover_url);
    // 云盘文件原始音质标签保留；官方曲库标签单独存放。
    expect(track.quality_label).toBe("极高");
    expect(res.track!.quality_label).toBe("Hi-Res");
    expect(merged.quality_label).toBe("极高");
    expect(merged.catalog_quality_label).toBe("Hi-Res");
    expect(merged.quality_label).not.toBe(merged.catalog_quality_label);
  });

  it("keeps the file quality label when the official catalog label differs", () => {
    const track = DEMO_CLOUD_TRACKS.find((t) => t.matched_song_id === 0)!;
    const official = { ...demoCloudMatch(track, 1).track!, quality_label: "超清母带" };
    const merged = applyCloudMatch(track, {
      cloud_song_id: track.song_id,
      matched_song_id: official.id,
      matched: true,
      message: "ok",
      track: official,
    });
    expect(merged.quality_label).toBe(track.quality_label);
    expect(merged.catalog_quality_label).toBe("超清母带");
  });

  it("binds ids even when matched=true but the official detail track is null", () => {
    const track = DEMO_CLOUD_TRACKS.find((t) => t.matched_song_id === 0)!;
    const result = {
      cloud_song_id: track.song_id,
      matched_song_id: 4321,
      matched: true,
      message: "已绑定，但详情暂不可用",
      track: null,
    };
    const bound = applyCloudMatch(track, result);
    expect(bound).not.toBe(track);
    expect(bound.matched_song_id).toBe(4321);
    expect(bound.simple_song_id).toBe(4321);
    expect(bound.quality_label).toBe(track.quality_label);
    expect(bound.catalog_quality_label).toBe(track.catalog_quality_label);
    expect(bound.title).toBe(track.title);
    expect(bound.song_id).toBe(track.song_id);
  });

  it("filters candidates by id, title, artist and album", () => {
    const all = demoMatchCandidates("");
    expect(all.length).toBeGreaterThan(0);
    expect(all.length).toBeLessThanOrEqual(6);
    const byId = demoMatchCandidates("#1");
    expect(byId[0]!.id).toBe(1);
    const byKeyword = demoMatchCandidates("Vaguelette");
    expect(byKeyword.some((t) => t.title.includes("Vaguelette"))).toBe(true);
  });
});

describe("cloud upload · 状态机（纯函数）", () => {
  function sampleTask(overrides: Partial<CloudUploadTask> = {}): CloudUploadTask {
    return {
      id: "t-1",
      path: "C:\\Music\\demo.flac",
      file_name: "demo.flac",
      file_type: "flac",
      title: "Demo",
      artist: "Tester",
      album: "Album",
      file_size: 5 * 1024 * 1024,
      md5: "",
      bitrate: 999000,
      duration_ms: 200000,
      state: "queued",
      progress: 0,
      uploaded_bytes: 0,
      total_bytes: 5 * 1024 * 1024,
      uploaded_chunks: 0,
      total_chunks: 2,
      mode: "",
      song_id: 0,
      error: null,
      updated_at: 0,
      ...overrides,
    };
  }

  it("computes 4 MiB chunk counts and instant vs chunked mode", () => {
    expect(demoTotalChunks(0)).toBe(1);
    expect(demoTotalChunks(4 * 1024 * 1024)).toBe(1);
    expect(demoTotalChunks(4 * 1024 * 1024 + 1)).toBe(2);
    expect(demoTotalChunks(Math.round(33.6 * 1024 * 1024))).toBe(9);
    expect(demoUploadModeFor({ file_size: 5 * 1024 * 1024 })).toBe("instant");
    expect(demoUploadModeFor({ file_size: 33.6 * 1024 * 1024 })).toBe("nos");
  });

  it("produces deterministic 32-hex md5 digests", () => {
    const a = demoMd5For({ id: "a", file_name: "one.flac", file_size: 1000 });
    const b = demoMd5For({ id: "a", file_name: "one.flac", file_size: 1000 });
    const c = demoMd5For({ id: "b", file_name: "one.flac", file_size: 1000 });
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it("runs small files through MD5 instant upload → publishing → done", () => {
    const small = sampleTask({ id: "small", file_size: 5 * 1024 * 1024, total_bytes: 5 * 1024 * 1024, total_chunks: 2 });
    let tasks = [small];
    const seen = new Set<string>();
    const completed: CloudUploadTask[] = [];
    for (let i = 0; i < 40 && hasActiveCloudUploads(tasks); i += 1) {
      const res = advanceDemoUploads(tasks, 100 + i);
      tasks = res.tasks;
      completed.push(...res.completed);
      seen.add(tasks[0]!.state);
    }
    expect([...seen]).toEqual(expect.arrayContaining(["hashing", "checking", "publishing", "done"]));
    expect(seen.has("uploading")).toBe(false);
    const done = tasks[0]!;
    expect(done.state).toBe("done");
    expect(done.mode).toBe("instant");
    expect(done.progress).toBe(1);
    expect(done.uploaded_bytes).toBe(done.total_bytes);
    expect(done.md5).toMatch(/^[0-9a-f]{32}$/);
    expect(done.song_id).toBeGreaterThan(1_900_000);
    expect(completed).toHaveLength(1);
  });

  it("runs large files through NOS chunks with serial FIFO ordering", () => {
    const bigSize = Math.round(33.6 * 1024 * 1024);
    const big = sampleTask({
      id: "big",
      file_name: "big.flac",
      file_size: bigSize,
      total_bytes: bigSize,
      total_chunks: demoTotalChunks(bigSize),
    });
    const small = sampleTask({ id: "small", file_size: 5 * 1024 * 1024, total_bytes: 5 * 1024 * 1024, total_chunks: 2 });
    // Newest tasks are prepended at index 0; FIFO starts from the tail (small at index 1).
    let tasks = [big, small];
    let bigStartedBeforeSmallDone = false;
    let smallDone = false;
    let sawChunkProgress = false;
    const modes = new Map<string, string>();
    for (let i = 0; i < 120 && hasActiveCloudUploads(tasks); i += 1) {
      tasks = advanceDemoUploads(tasks, 500 + i).tasks;
      const s = tasks.find((t) => t.id === "small")!;
      const b = tasks.find((t) => t.id === "big")!;
      if (s.state === "done") smallDone = true;
      if (!smallDone && b.state !== "queued") bigStartedBeforeSmallDone = true;
      // Only one task is ever actively running.
      const running = tasks.filter((t) => ["hashing", "checking", "uploading", "publishing"].includes(t.state));
      expect(running.length).toBeLessThanOrEqual(1);
      if (b.state === "uploading" && b.uploaded_chunks > 0 && b.uploaded_chunks < b.total_chunks) {
        sawChunkProgress = true;
      }
      if (b.mode) modes.set("big", b.mode);
      if (s.mode) modes.set("small", s.mode);
    }
    expect(smallDone).toBe(true);
    expect(bigStartedBeforeSmallDone).toBe(false);
    expect(sawChunkProgress).toBe(true);
    const doneBig = tasks.find((t) => t.id === "big")!;
    expect(doneBig.state).toBe("done");
    expect(modes.get("big")).toBe("nos");
    expect(modes.get("small")).toBe("instant");
    expect(doneBig.uploaded_chunks).toBe(doneBig.total_chunks);
    expect(doneBig.uploaded_bytes).toBe(doneBig.total_bytes);
  });

  it("leaves failed / cancelled tasks untouched and reports no active work", () => {
    const failed = sampleTask({ id: "f", state: "failed", error: "HTTP 503" });
    const cancelled = sampleTask({ id: "c", state: "cancelled" });
    const res = advanceDemoUploads([failed, cancelled], 9);
    expect(res.tasks).toHaveLength(2);
    expect(res.tasks[0]!.state).toBe("failed");
    expect(res.tasks[1]!.state).toBe("cancelled");
    expect(res.completed).toHaveLength(0);
    expect(hasActiveCloudUploads(res.tasks)).toBe(false);
  });

  it("seeds the demo queue with uploading / queued / failed / done tasks", () => {
    const uploads = createDemoCloudUploads(1000);
    const states = uploads.map((t) => t.state);
    expect(states).toEqual(expect.arrayContaining(["uploading", "queued", "failed", "done"]));
    const failed = uploads.find((t) => t.state === "failed")!;
    expect(failed.error).toContain("NOS 分片上传失败");
    expect(cloudUploadStatusLine(failed)).toContain("NOS 分片上传失败");
    const uploading = uploads.find((t) => t.state === "uploading")!;
    expect(uploading.mode).toBe("nos");
    expect(uploading.uploaded_chunks).toBeGreaterThan(0);
    expect(uploading.uploaded_chunks).toBeLessThan(uploading.total_chunks);
    expect(cloudUploadStatusLine(uploading)).toContain("分片");
    const done = uploads.find((t) => t.state === "done")!;
    expect(done.mode).toBe("instant");
    expect(cloudUploadStatusLine(done)).toContain("秒传");
    expect(hasActiveCloudUploads(uploads)).toBe(true);
  });

  it("turns a finished upload task into a playable cloud track", () => {
    const task = sampleTask({
      id: "finished",
      state: "done",
      mode: "nos",
      progress: 1,
      file_size: Math.round(33.6 * 1024 * 1024),
      total_bytes: Math.round(33.6 * 1024 * 1024),
      uploaded_bytes: Math.round(33.6 * 1024 * 1024),
      song_id: 1950001,
      bitrate: 999000,
    });
    const track = demoCloudTrackFromUpload(task);
    expect(track.song_id).toBe(1950001);
    expect(track.uploaded).toBe(true);
    expect(track.quality_label).toBe("Hi-Res");
    expect(track.file_size).toBe(task.total_bytes);
    expect(cloudTrackToTrack(track).id).toBe(1950001);
  });

  it("creates queued sample tasks from the demo sample list", () => {
    const sample = DEMO_UPLOAD_SAMPLES[0]!;
    const task = createDemoUploadTask(sample, 1, 42);
    expect(task.state).toBe("queued");
    expect(task.title).toBe(sample.title);
    expect(task.mode).toBe("");
    expect(task.updated_at).toBe(42);
    expect(task.total_chunks).toBe(demoTotalChunks(sample.file_size));
    expect(demoUploadModeFor(task)).toBe("instant");
  });
});
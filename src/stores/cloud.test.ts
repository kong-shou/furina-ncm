import { beforeEach, describe, expect, it } from "vitest";
import {
  CLOUD_TOTAL_BYTES,
  DEMO_CLOUD_TRACKS,
  DEMO_UPLOAD_SAMPLES,
  createDemoCloudUploads,
  demoCloudUsedBytes,
  hasActiveCloudUploads,
} from "../lib/demoCloud";
import { useCloudStore } from "./cloud";
import { usePlayerStore } from "./player";

const initialCloudState = useCloudStore.getState();

describe("cloud store · 演示模式交互", () => {
  beforeEach(() => {
    useCloudStore.setState({ ...initialCloudState });
  });

  it("hydrate loads demo tracks, 60 GiB capacity and the seeded upload queue", async () => {
    await useCloudStore.getState().hydrate();
    const s = useCloudStore.getState();
    expect(s.hydrated).toBe(true);
    expect(s.tracks).toHaveLength(DEMO_CLOUD_TRACKS.length);
    expect(s.count).toBe(DEMO_CLOUD_TRACKS.length);
    expect(s.totalBytes).toBe(CLOUD_TOTAL_BYTES);
    expect(s.usedBytes).toBe(demoCloudUsedBytes(DEMO_CLOUD_TRACKS));
    expect(s.uploads).toHaveLength(createDemoCloudUploads().length);
    expect(s.error).toBeNull();
  });

  it("pickAndEnqueue in demo mode queues one instant + one chunked sample file", async () => {
    await useCloudStore.getState().hydrate();
    const before = useCloudStore.getState().uploads.length;
    await useCloudStore.getState().pickAndEnqueue();
    const uploads = useCloudStore.getState().uploads;
    expect(uploads).toHaveLength(before + 2);
    // Newest first: sample #2 (33.6 MB → NOS) at index 0, sample #1 (5.4 MB → instant) at index 1.
    expect(uploads[0]!.title).toBe(DEMO_UPLOAD_SAMPLES[1]!.title);
    expect(uploads[1]!.title).toBe(DEMO_UPLOAD_SAMPLES[0]!.title);
    expect(uploads[0]!.state).toBe("queued");
    expect(uploads[1]!.state).toBe("queued");
    expect(uploads[0]!.total_chunks).toBeGreaterThan(1);
  });

  it("cancel / retry drive the upload queue through its lifecycle to done", async () => {
    await useCloudStore.getState().hydrate();
    const uploading = useCloudStore.getState().uploads.find((t) => t.state === "uploading")!;
    await useCloudStore.getState().cancelUpload(uploading.id);
    expect(useCloudStore.getState().uploads.find((t) => t.id === uploading.id)?.state).toBe("cancelled");

    await useCloudStore.getState().retryUpload(uploading.id);
    const retried = useCloudStore.getState().uploads.find((t) => t.id === uploading.id)!;
    expect(retried.state).toBe("queued");
    expect(retried.progress).toBe(0);
    expect(retried.uploaded_bytes).toBe(0);
    expect(retried.mode).toBe("");

    const failed = useCloudStore.getState().uploads.find((t) => t.state === "failed")!;
    await useCloudStore.getState().retryUpload(failed.id);
    expect(useCloudStore.getState().uploads.find((t) => t.id === failed.id)?.state).toBe("queued");
    expect(useCloudStore.getState().uploads.find((t) => t.id === failed.id)?.error).toBeNull();

    const tracksBefore = useCloudStore.getState().tracks.length;
    const usedBefore = useCloudStore.getState().usedBytes;
    for (let i = 0; i < 300; i += 1) {
      useCloudStore.getState().tickDemo();
      if (!hasActiveCloudUploads(useCloudStore.getState().uploads)) break;
    }
    const s = useCloudStore.getState();
    expect(hasActiveCloudUploads(s.uploads)).toBe(false);
    expect(s.uploads.filter((t) => t.state === "done").length).toBe(s.uploads.length);
    // All three active files (in-flight NOS, queued, previously failed) were published into the track list.
    expect(s.tracks.length).toBe(tracksBefore + 3);
    expect(s.count).toBe(s.tracks.length);
    expect(s.usedBytes).toBeGreaterThan(usedBefore);
    const published = s.tracks.find((t) => t.title === uploading.title);
    expect(published).toBeDefined();
    expect(published!.matched_song_id).toBe(0);
  });

  it("matchCloudTrack rejects unknown ids and merges official metadata on success", async () => {
    await useCloudStore.getState().hydrate();
    const target = useCloudStore.getState().tracks.find((t) => t.matched_song_id === 0)!;
    const bad = await useCloudStore.getState().matchCloudTrack(target.song_id, 888888);
    expect(bad.matched).toBe(false);
    expect(useCloudStore.getState().tracks.find((t) => t.song_id === target.song_id)?.matched_song_id).toBe(0);

    const ok = await useCloudStore.getState().matchCloudTrack(target.song_id, 1);
    expect(ok.matched).toBe(true);
    const updated = useCloudStore.getState().tracks.find((t) => t.song_id === target.song_id)!;
    expect(updated.matched_song_id).toBe(1);
    expect(updated.cover_url).toBe(ok.track!.cover_url);
    expect(updated.title).toBe(ok.track!.title);
    // 文件原始音质标签保留，官方曲库标签单独保存。
    expect(target.quality_label).toBe("极高");
    expect(updated.quality_label).toBe(target.quality_label);
    expect(updated.catalog_quality_label).toBe(ok.track!.quality_label);
    expect(updated.catalog_quality_label).toBe("Hi-Res");
  });

  it("deleteCloudTrack removes the track and releases its capacity", async () => {
    await useCloudStore.getState().hydrate();
    const before = useCloudStore.getState();
    const victim = before.tracks[0]!;
    const ok = await useCloudStore.getState().deleteCloudTrack(victim.song_id);
    expect(ok).toBe(true);
    const after = useCloudStore.getState();
    expect(after.tracks.some((t) => t.song_id === victim.song_id)).toBe(false);
    expect(after.count).toBe(before.count - 1);
    expect(after.usedBytes).toBe(before.usedBytes - victim.file_size);

    expect(await useCloudStore.getState().deleteCloudTrack(victim.song_id)).toBe(false);
  });

  it("playCloudTrack starts the cloud drive as the play queue at the clicked row", async () => {
    await useCloudStore.getState().hydrate();
    const second = useCloudStore.getState().tracks[1]!;
    await useCloudStore.getState().playCloudTrack(second.song_id);
    const player = usePlayerStore.getState();
    expect(player.queue).toHaveLength(DEMO_CLOUD_TRACKS.length);
    expect(player.queueKind).toBe("normal");
    expect(player.playing).toBe(true);
    expect(player.currentTrack.id).toBe(second.matched_song_id > 0 ? second.matched_song_id : second.song_id);
    expect(player.currentTrack.title).toBe(second.title);
  });

  it("resetDemo clears the hydrated state so the next hydrate reseeds", async () => {
    await useCloudStore.getState().hydrate();
    const seqBefore = useCloudStore.getState().requestSeq;
    useCloudStore.getState().resetDemo();
    const reset = useCloudStore.getState();
    expect(reset.hydrated).toBe(false);
    expect(reset.tracks).toHaveLength(0);
    expect(reset.uploads).toHaveLength(0);
    expect(reset.requestSeq).toBeGreaterThan(seqBefore);
    expect(reset.loadingMore).toBe(false);
    expect(reset.refreshing).toBe(false);
    expect(reset.nextOffset).toBe(0);
    expect(reset.uploadError).toBeNull();
    expect(reset.loadMoreError).toBeNull();
    await useCloudStore.getState().hydrate();
    expect(useCloudStore.getState().tracks).toHaveLength(DEMO_CLOUD_TRACKS.length);
  });
});
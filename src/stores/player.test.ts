import { beforeEach, describe, expect, it } from "vitest";
import { DEMO_TRACKS } from "../lib/demo";
import { QUALITY_CYCLE } from "../lib/models";
import { PLAY_MODE_ORDER, usePlayerStore } from "./player";

const initialPlayerState = usePlayerStore.getState();

describe("player store (demo fallback)", () => {
  beforeEach(() => {
    usePlayerStore.setState({ ...initialPlayerState }, true);
  });

  it("initializes with the Fontainian demo queue and a seeded playback head", () => {
    const s = usePlayerStore.getState();
    expect(s.queue.length).toBe(DEMO_TRACKS.length);
    expect(s.currentTrack.id).toBe(DEMO_TRACKS[2]!.id);
    expect(s.playing).toBe(true);
    expect(s.quality).toBe("hires");
    expect(s.positionMs).toBeGreaterThan(0);
  });

  it("playQueue starts at the requested index and resets position", async () => {
    const s = usePlayerStore.getState();
    await s.playQueue(DEMO_TRACKS.slice(0, 5), 3, "normal");
    const next = usePlayerStore.getState();
    expect(next.currentTrack.id).toBe(DEMO_TRACKS[3]!.id);
    expect(next.durationMs).toBe(DEMO_TRACKS[3]!.duration_ms);
    expect(next.positionMs).toBe(0);
    expect(next.playing).toBe(true);
    expect(next.queueKind).toBe("normal");
  });

  it("playHeart stores an isolated heart queue", async () => {
    const liked = DEMO_TRACKS.filter((t) => t.liked);
    await usePlayerStore.getState().playHeart(liked, liked[1]!.id);
    const s = usePlayerStore.getState();
    expect(s.queueKind).toBe("heart");
    expect(s.queue.map((t) => t.id)).toEqual(liked.map((t) => t.id));
    expect(s.currentTrack.id).toBe(liked[1]!.id);
  });

  it("nextTrack wraps around in sequential mode and holds in single mode", async () => {
    const subset = DEMO_TRACKS.slice(0, 3);
    await usePlayerStore.getState().playQueue(subset, 2, "normal");
    await usePlayerStore.getState().nextTrack();
    expect(usePlayerStore.getState().currentTrack.id).toBe(subset[0]!.id);

    usePlayerStore.getState().setMode("single");
    await usePlayerStore.getState().nextTrack();
    expect(usePlayerStore.getState().currentTrack.id).toBe(subset[0]!.id);
  });

  it("prevTrack moves backwards and wraps", async () => {
    const subset = DEMO_TRACKS.slice(0, 3);
    await usePlayerStore.getState().playQueue(subset, 0, "normal");
    await usePlayerStore.getState().prevTrack();
    expect(usePlayerStore.getState().currentTrack.id).toBe(subset[2]!.id);
  });

  it("togglePlay flips playing state and selectTrack clears position", async () => {
    const s = usePlayerStore.getState();
    await s.togglePlay();
    expect(usePlayerStore.getState().playing).toBe(false);

    const target = DEMO_TRACKS[6]!;
    await usePlayerStore.getState().selectTrack(target);
    const after = usePlayerStore.getState();
    expect(after.currentTrack.id).toBe(target.id);
    expect(after.positionMs).toBe(0);
    expect(after.hostTimestampMs).toBeGreaterThan(0);
  });

  it("seekTo clamps to [0, duration] and updates the host timestamp", async () => {
    const before = Date.now();
    await usePlayerStore.getState().seekTo(-500);
    expect(usePlayerStore.getState().positionMs).toBe(0);

    await usePlayerStore.getState().seekTo(99_999_999);
    const s = usePlayerStore.getState();
    expect(s.positionMs).toBe(s.durationMs);
    expect(s.hostTimestampMs).toBeGreaterThanOrEqual(before);
  });

  it("cycleMode and cycleQuality rotate through their documented orders", async () => {
    const s = usePlayerStore.getState();
    const modes: string[] = [];
    for (let i = 0; i < PLAY_MODE_ORDER.length; i += 1) {
      modes.push(usePlayerStore.getState().mode);
      s.cycleMode();
    }
    expect(modes).toEqual(PLAY_MODE_ORDER);
    expect(usePlayerStore.getState().mode).toBe(PLAY_MODE_ORDER[0]);

    await usePlayerStore.getState().setQuality("standard");
    const qualities: string[] = [];
    for (let i = 0; i < QUALITY_CYCLE.length; i += 1) {
      qualities.push(usePlayerStore.getState().quality);
      usePlayerStore.getState().cycleQuality();
      // cycleQuality flips quality synchronously before awaiting IPC.
      await Promise.resolve();
    }
    expect(qualities).toEqual(QUALITY_CYCLE);
  });

  it("syncTrackLike keeps currentTrack and queue in sync", () => {
    const target = usePlayerStore.getState().queue[4]!;
    usePlayerStore.getState().syncTrackLike(target.id, !target.liked);
    const s = usePlayerStore.getState();
    expect(s.queue.find((t) => t.id === target.id)?.liked).toBe(!target.liked);
  });

  it("applySnapshot syncs stream_level, stream_error and clearStreamError resets error", () => {
    const track = DEMO_TRACKS[1]!;
    usePlayerStore.getState().applySnapshot({
      playing: true,
      position_ms: 42_000,
      host_timestamp_ms: Date.now(),
      duration_ms: track.duration_ms,
      volume: 0.65,
      mpv_loaded: true,
      current_track: track,
      stream_level: "hires",
      stream_error: null,
    });
    let s = usePlayerStore.getState();
    expect(s.currentTrack.id).toBe(track.id);
    expect(s.mpvLoaded).toBe(true);
    expect(s.audioEngine).toBe("libmpv");
    expect(s.streamLevel).toBe("hires");
    expect(s.streamError).toBeNull();

    usePlayerStore.getState().applySnapshot({
      playing: false,
      position_ms: 42_000,
      host_timestamp_ms: Date.now(),
      duration_ms: track.duration_ms,
      volume: 0.65,
      mpv_loaded: true,
      current_track: track,
      stream_level: null,
      stream_error: "版权受限或当前账号无权播放该曲目",
    });
    s = usePlayerStore.getState();
    expect(s.playing).toBe(false);
    expect(s.streamError).toBe("版权受限或当前账号无权播放该曲目");

    usePlayerStore.getState().clearStreamError();
    expect(usePlayerStore.getState().streamError).toBeNull();
  });

  it("setQuality updates target level directly for the quality popover", async () => {
    for (const level of ["jymaster", "hires", "lossless", "exhigh", "standard"] as const) {
      await usePlayerStore.getState().setQuality(level);
      expect(usePlayerStore.getState().quality).toBe(level);
    }
  });

  it("applySnapshot syncs restored playback memory mode, queueKind and paused position", () => {
    const track = DEMO_TRACKS[3]!;
    usePlayerStore.getState().applySnapshot({
      playing: false,
      position_ms: 88_400,
      host_timestamp_ms: Date.now(),
      duration_ms: track.duration_ms,
      volume: 0.55,
      mpv_loaded: true,
      current_track: track,
      mode: "single",
      queue_kind: "heart",
    });
    const s = usePlayerStore.getState();
    expect(s.playing).toBe(false);
    expect(s.positionMs).toBe(88_400);
    expect(s.volume).toBe(0.55);
    expect(s.mode).toBe("single");
    expect(s.queueKind).toBe("heart");
    expect(s.currentTrack.id).toBe(track.id);
  });

  it("shuffle mode permutes displayed queue keeping current track first and restores original order", async () => {
    const subset = DEMO_TRACKS.slice(0, 8);
    await usePlayerStore.getState().playQueue(subset, 2, "normal");
    const origIds = subset.map((t) => t.id);
    const curId = subset[2]!.id;

    usePlayerStore.getState().setMode("shuffle");
    const shuffledIds = usePlayerStore.getState().queue.map((t) => t.id);
    expect(shuffledIds).toHaveLength(8);
    expect(shuffledIds[0]).toBe(curId);
    expect([...shuffledIds].sort((a, b) => a - b)).toEqual([...origIds].sort((a, b) => a - b));
    expect(shuffledIds).not.toEqual([
      ...origIds.slice(2),
      ...origIds.slice(0, 2),
    ]);

    // Stepping next and prev follows the shuffled order
    await usePlayerStore.getState().nextTrack();
    expect(usePlayerStore.getState().currentTrack.id).toBe(shuffledIds[1]);
    await usePlayerStore.getState().prevTrack();
    expect(usePlayerStore.getState().currentTrack.id).toBe(curId);

    // Switching back to sequential restores original order
    usePlayerStore.getState().setMode("sequential");
    expect(usePlayerStore.getState().queue.map((t) => t.id)).toEqual(origIds);
    expect(usePlayerStore.getState().currentTrack.id).toBe(curId);
  });

  it("sleep timer supports presets, extension, end-of-track mode, cancel and snapshot sync", async () => {
    const store = usePlayerStore.getState();
    await store.setSleepTimer({ enabled: true, minutes: 15, finishCurrentTrack: false });
    let s = usePlayerStore.getState();
    expect(s.sleepTimer.active).toBe(true);
    expect(s.sleepTimer.duration_minutes).toBe(15);
    expect(s.sleepTimer.finish_current_track).toBe(false);
    expect(s.sleepTimer.waiting_track_end).toBe(false);
    expect(s.sleepTimer.remaining_ms).toBe(15 * 60_000);

    // Toggle finishCurrentTrack while active
    await usePlayerStore.getState().setSleepTimer({ enabled: true, finishCurrentTrack: true });
    expect(usePlayerStore.getState().sleepTimer.finish_current_track).toBe(true);

    // Extend by 15 minutes
    await usePlayerStore.getState().setSleepTimer({ enabled: true, extendMinutes: 15 });
    s = usePlayerStore.getState();
    expect(s.sleepTimer.duration_minutes).toBe(30);
    expect(s.sleepTimer.remaining_ms).toBeGreaterThan(29 * 60_000);

    // Direct end-of-track mode
    await usePlayerStore.getState().setSleepTimer({
      enabled: true,
      minutes: 0,
      finishCurrentTrack: true,
    });
    s = usePlayerStore.getState();
    expect(s.sleepTimer.active).toBe(true);
    expect(s.sleepTimer.waiting_track_end).toBe(true);

    // Disabling finishCurrentTrack while waiting_track_end pauses immediately
    await usePlayerStore.getState().setSleepTimer({ enabled: true, finishCurrentTrack: false });
    s = usePlayerStore.getState();
    expect(s.playing).toBe(false);
    expect(s.sleepTimer.active).toBe(false);

    // Snapshot from Rust core updates sleepTimer cleanly
    usePlayerStore.getState().applySnapshot({
      playing: true,
      position_ms: 10_000,
      host_timestamp_ms: Date.now(),
      duration_ms: 200_000,
      volume: 0.8,
      mpv_loaded: true,
      current_track: DEMO_TRACKS[0]!,
      sleep_timer: {
        active: true,
        duration_minutes: 45,
        finish_current_track: true,
        waiting_track_end: false,
        target_timestamp_ms: Date.now() + 45 * 60_000,
        remaining_ms: 45 * 60_000,
      },
    });
    expect(usePlayerStore.getState().sleepTimer.duration_minutes).toBe(45);
    expect(usePlayerStore.getState().sleepTimer.active).toBe(true);

    await usePlayerStore.getState().cancelSleepTimer();
    expect(usePlayerStore.getState().sleepTimer.active).toBe(false);
  });

  it("appendToQueue deduplicates against existing tracks without interrupting playback", async () => {
    const subset = DEMO_TRACKS.slice(0, 2);
    await usePlayerStore.getState().playQueue(subset, 0, "normal");
    const added = await usePlayerStore.getState().appendToQueue([subset[1]!, DEMO_TRACKS[4]!]);
    expect(added).toBe(1);
    const s = usePlayerStore.getState();
    expect(s.queue.map((t) => t.id)).toEqual([subset[0]!.id, subset[1]!.id, DEMO_TRACKS[4]!.id]);
    expect(s.currentTrack.id).toBe(subset[0]!.id);
  });

  it("setLikedIds overlays liked flags on currentTrack, queue and originalQueue and stays in sync", async () => {
    const tracks = DEMO_TRACKS.slice(0, 3).map((t) => ({ ...t, liked: false }));
    await usePlayerStore.getState().playQueue(tracks, 1, "normal");
    const target = usePlayerStore.getState().currentTrack;
    expect(target.liked).toBe(false);

    usePlayerStore.getState().setLikedIds(new Set([target.id]));
    let s = usePlayerStore.getState();
    expect(s.currentTrack.liked).toBe(true);
    expect(s.queue.find((t) => t.id === target.id)?.liked).toBe(true);
    expect(s.originalQueue.find((t) => t.id === target.id)?.liked).toBe(true);
    expect(s.queue.find((t) => t.id !== target.id)?.liked).toBe(false);

    // Liking another track and then unliking the current one updates every mirror.
    const otherId = tracks.find((t) => t.id !== target.id)!.id;
    usePlayerStore.getState().setLikedIds(new Set([target.id, otherId]));
    expect(usePlayerStore.getState().queue.find((t) => t.id === otherId)?.liked).toBe(true);
    usePlayerStore.getState().setLikedIds(new Set([otherId]));
    s = usePlayerStore.getState();
    expect(s.currentTrack.liked).toBe(false);
    expect(s.queue.find((t) => t.id === otherId)?.liked).toBe(true);
  });

  it("playHeart stamps likedIds onto heart-mode tracks that arrive with liked=false", async () => {
    const heartTracks = DEMO_TRACKS.slice(0, 4).map((t) => ({ ...t, liked: false }));
    const likedId = heartTracks[2]!.id;
    usePlayerStore.getState().setLikedIds(new Set([likedId]));
    await usePlayerStore.getState().playHeart(heartTracks, likedId, "心动来源");
    const s = usePlayerStore.getState();
    expect(s.queueKind).toBe("heart");
    expect(s.currentTrack.id).toBe(likedId);
    expect(s.currentTrack.liked).toBe(true);
    expect(s.queue.filter((t) => t.liked).map((t) => t.id)).toEqual([likedId]);
    expect(s.originalQueue.filter((t) => t.liked).map((t) => t.id)).toEqual([likedId]);
  });

  it("playQueue and selectTrack derive liked flags from likedIds for every playback source", async () => {
    const sourceTracks = DEMO_TRACKS.slice(4, 7).map((t) => ({ ...t, liked: false }));
    const likedId = sourceTracks[1]!.id;
    usePlayerStore.getState().setLikedIds(new Set([likedId]));

    await usePlayerStore.getState().playQueue(sourceTracks, 0, "normal");
    let s = usePlayerStore.getState();
    expect(s.currentTrack.liked).toBe(false);
    expect(s.queue.filter((t) => t.liked).map((t) => t.id)).toEqual([likedId]);

    const fresh = { ...DEMO_TRACKS[8]!, id: 99_101, title: "From Search", liked: false };
    usePlayerStore.getState().setLikedIds(new Set([likedId, fresh.id]));
    await usePlayerStore.getState().selectTrack(fresh);
    s = usePlayerStore.getState();
    expect(s.currentTrack.id).toBe(fresh.id);
    expect(s.currentTrack.liked).toBe(true);
    expect(s.queue.find((t) => t.id === fresh.id)?.liked).toBe(true);
  });

  it("a stale liked=false snapshot cannot extinguish the heart of a liked current track", async () => {
    const tracks = DEMO_TRACKS.slice(0, 2).map((t) => ({ ...t, liked: false }));
    await usePlayerStore.getState().playQueue(tracks, 0, "normal");
    const cur = usePlayerStore.getState().currentTrack;
    usePlayerStore.getState().setLikedIds(new Set([cur.id]));
    expect(usePlayerStore.getState().currentTrack.liked).toBe(true);

    usePlayerStore.getState().applySnapshot({
      playing: true,
      position_ms: 12_345,
      host_timestamp_ms: Date.now(),
      duration_ms: cur.duration_ms,
      volume: 0.8,
      mpv_loaded: true,
      current_track: { ...cur, liked: false },
    });
    const s = usePlayerStore.getState();
    expect(s.currentTrack.id).toBe(cur.id);
    expect(s.currentTrack.liked).toBe(true);
    expect(s.positionMs).toBe(12_345);
  });

  it("applyQueueSnapshot recomputes queue hearts from likedIds", () => {
    const tracks = DEMO_TRACKS.slice(0, 2).map((t) => ({ ...t, liked: false }));
    const likedId = tracks[0]!.id;
    usePlayerStore.getState().setLikedIds(new Set([likedId]));
    usePlayerStore.getState().applyQueueSnapshot({
      queue: tracks.map((t) => ({ ...t, liked: false })),
      queue_kind: "normal",
      mode: "shuffle",
    });
    const s = usePlayerStore.getState();
    expect(s.queue.find((t) => t.id === likedId)?.liked).toBe(true);
    expect(s.queue.find((t) => t.id !== likedId)?.liked).toBe(false);
    expect(s.mode).toBe("shuffle");
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import type { PlayerQueueSnapshot, PlayerSnapshot, Track } from "../lib/models";
import {
  clearQueue,
  getLyricOffset,
  insertNext,
  removeFromQueue,
  seekBy,
  setLyricOffset,
  setStopAfterCurrent,
} from "./player";

function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: 1001,
    title: "星夜独舞",
    artist: "芙宁娜",
    artists: [],
    album: "枫丹夜曲",
    album_id: 77,
    cover_url: "/assets/default_cover.webp",
    duration_ms: 200_000,
    quality_label: "超清母带",
    liked: false,
    fee: 0,
    ...overrides,
  };
}

const trackA = makeTrack();
const trackB = makeTrack({ id: 1002, title: "另一首", album_id: 78 });

function queueSnap(queue: Track[]): PlayerQueueSnapshot {
  return { queue, queue_kind: "normal", mode: "sequential" };
}

function snap(overrides: Partial<PlayerSnapshot> = {}): PlayerSnapshot {
  return {
    playing: false,
    loading: false,
    position_ms: 0,
    host_timestamp_ms: 1_700_000_000_000,
    duration_ms: 200_000,
    volume: 0.8,
    mpv_loaded: true,
    current_track: trackA,
    stream_error: null,
    stream_level: null,
    ...overrides,
  };
}

/** 取第一次 invoke 调用的 [命令名, 参数对象]。 */
function firstCall(): { command: unknown; args: Record<string, unknown> | undefined } {
  const call = invokeMock.mock.calls[0];
  expect(call).toBeDefined();
  return { command: call![0], args: call![1] as Record<string, unknown> | undefined };
}

beforeEach(() => {
  invokeMock.mockReset();
});

describe("player service command contracts", () => {
  it("insertNext invokes player_insert_next with camelCase { tracks }", async () => {
    invokeMock.mockResolvedValueOnce(queueSnap([trackA, trackB]));
    const result = await insertNext([trackB]);
    expect(result).toEqual(queueSnap([trackA, trackB]));
    expect(invokeMock).toHaveBeenCalledTimes(1);
    const { command, args } = firstCall();
    expect(command).toBe("player_insert_next");
    expect(args).toEqual({ tracks: [trackB] });
    expect(Object.keys(args ?? {})).toEqual(["tracks"]);
    expect(invokeMock.mock.calls[0]!.length).toBe(2);
  });

  it("insertNext rejects an empty list without touching IPC", async () => {
    await expect(insertNext([])).rejects.toThrow();
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("removeFromQueue invokes player_remove_from_queue with { trackId }", async () => {
    invokeMock.mockResolvedValueOnce(queueSnap([trackA]));
    const result = await removeFromQueue(1002);
    expect(result).toEqual(queueSnap([trackA]));
    const { command, args } = firstCall();
    expect(command).toBe("player_remove_from_queue");
    expect(args).toEqual({ trackId: 1002 });
    expect(Object.keys(args ?? {})).toEqual(["trackId"]);
  });

  it("clearQueue invokes player_clear_queue without arguments", async () => {
    invokeMock.mockResolvedValueOnce(queueSnap([]));
    const result = await clearQueue();
    expect(result).toEqual(queueSnap([]));
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith("player_clear_queue");
    expect(invokeMock.mock.calls[0]!.length).toBe(1);
  });

  it("setStopAfterCurrent invokes player_set_stop_after_current with { on }", async () => {
    invokeMock.mockResolvedValueOnce(snap({ stop_after_current: true }));
    const result = await setStopAfterCurrent(true);
    expect(result.stop_after_current).toBe(true);
    const { command, args } = firstCall();
    expect(command).toBe("player_set_stop_after_current");
    expect(args).toEqual({ on: true });
    expect(Object.keys(args ?? {})).toEqual(["on"]);
  });

  it("setStopAfterCurrent coerces a non-boolean to boolean", async () => {
    invokeMock.mockResolvedValueOnce(snap());
    await setStopAfterCurrent(0 as unknown as boolean);
    expect(firstCall().args).toEqual({ on: false });
  });

  it("seekBy invokes player_seek_by with { deltaSec }", async () => {
    invokeMock.mockResolvedValueOnce(snap({ position_ms: 15_000 }));
    const result = await seekBy(5);
    expect(result.position_ms).toBe(15_000);
    const { command, args } = firstCall();
    expect(command).toBe("player_seek_by");
    expect(args).toEqual({ deltaSec: 5 });
    expect(Object.keys(args ?? {})).toEqual(["deltaSec"]);
  });

  it("seekBy normalises non-finite deltas to 0", async () => {
    invokeMock.mockResolvedValue(snap());
    await seekBy(Number.NaN);
    await seekBy(Number.POSITIVE_INFINITY);
    await seekBy(Number.NEGATIVE_INFINITY);
    expect(invokeMock.mock.calls.map((call) => call[1])).toEqual([
      { deltaSec: 0 },
      { deltaSec: 0 },
      { deltaSec: 0 },
    ]);
  });

  it("setLyricOffset invokes player_set_lyric_offset with { offsetMs } and clamps", async () => {
    invokeMock.mockResolvedValueOnce(1200);
    const stored = await setLyricOffset(1200);
    expect(stored).toBe(1200);
    const { command, args } = firstCall();
    expect(command).toBe("player_set_lyric_offset");
    expect(args).toEqual({ offsetMs: 1200 });
    expect(Object.keys(args ?? {})).toEqual(["offsetMs"]);

    invokeMock.mockClear();
    invokeMock.mockResolvedValueOnce(10000);
    await setLyricOffset(99999);
    expect(firstCall().args).toEqual({ offsetMs: 10000 });

    invokeMock.mockClear();
    invokeMock.mockResolvedValueOnce(0);
    await setLyricOffset(Number.NaN);
    expect(firstCall().args).toEqual({ offsetMs: 0 });
  });

  it("setLyricOffset falls back to the sent value when the backend answers garbage", async () => {
    invokeMock.mockResolvedValueOnce(Number.NaN);
    await expect(setLyricOffset(200)).resolves.toBe(200);
  });

  it("getLyricOffset invokes player_get_lyric_offset without arguments", async () => {
    invokeMock.mockResolvedValueOnce(800);
    await expect(getLyricOffset()).resolves.toBe(800);
    expect(invokeMock).toHaveBeenCalledWith("player_get_lyric_offset");
    expect(invokeMock.mock.calls[0]!.length).toBe(1);
  });

  it("getLyricOffset normalises a garbage answer to 0", async () => {
    invokeMock.mockResolvedValueOnce(Number.NaN);
    await expect(getLyricOffset()).resolves.toBe(0);
    invokeMock.mockResolvedValueOnce(undefined);
    await expect(getLyricOffset()).resolves.toBe(0);
  });
});

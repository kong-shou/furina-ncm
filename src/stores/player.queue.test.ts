import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LYRIC_OFFSET_STORAGE_KEY } from "../lib/lyricOffset";
import type { PlayerQueueSnapshot, PlayerSnapshot, Track } from "../lib/models";

const { invokeMock, envFlags } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  envFlags: { tauri: true },
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));
vi.mock("../lib/env", () => ({ isTauri: () => envFlags.tauri }));

import { usePlayerStore } from "./player";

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
const trackC = makeTrack({ id: 1003, title: "第三首", album_id: 79 });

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
    playback_rate: 1,
    mpv_loaded: true,
    current_track: trackA,
    stream_error: null,
    stream_level: null,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeLocalStorage(seed: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(seed));
  return {
    map,
    getItem: (key: string): string | null => map.get(key) ?? null,
    setItem: (key: string, value: string): void => {
      map.set(key, value);
    },
    removeItem: (key: string): void => {
      map.delete(key);
    },
    clear: (): void => {
      map.clear();
    },
    key: (index: number): string | null => Array.from(map.keys())[index] ?? null,
    get length(): number {
      return map.size;
    },
  };
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

const initialPlayerState = usePlayerStore.getState();

function resetPlayer(): void {
  usePlayerStore.setState({ ...initialPlayerState }, true);
}

function primeQueue(queue: Track[], current: Track): void {
  usePlayerStore.setState({
    queue,
    originalQueue: queue,
    currentTrack: current,
    positionMs: 0,
    hostTimestampMs: 1_700_000_000_000,
    durationMs: current.duration_ms,
    playing: false,
    loading: false,
    mpvLoaded: true,
    queueKind: "normal",
    mode: "sequential",
    queueBusy: false,
    stopAfterCurrent: false,
  });
}

beforeEach(() => {
  invokeMock.mockReset();
  envFlags.tauri = true;
  vi.stubGlobal("localStorage", makeLocalStorage());
  resetPlayer();
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetPlayer();
});

describe("player store: insertNext", () => {
  it("overwrites the local queue with the returned snapshot", async () => {
    primeQueue([trackA], trackA);
    invokeMock.mockResolvedValueOnce(queueSnap([trackA, trackB]));

    await expect(usePlayerStore.getState().insertNext([trackB])).resolves.toBe(true);

    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith("player_insert_next", { tracks: [trackB] });
    expect(usePlayerStore.getState().queue.map((t) => t.id)).toEqual([1001, 1002]);
    expect(usePlayerStore.getState().queueBusy).toBe(false);
  });

  it("marks the queue busy while the IPC is pending", async () => {
    primeQueue([trackA], trackA);
    const pendingSnap = deferred<PlayerQueueSnapshot>();
    invokeMock.mockReturnValueOnce(pendingSnap.promise);

    const pending = usePlayerStore.getState().insertNext([trackB]);
    expect(usePlayerStore.getState().queueBusy).toBe(true);

    pendingSnap.resolve(queueSnap([trackA, trackB]));
    await expect(pending).resolves.toBe(true);
    expect(usePlayerStore.getState().queueBusy).toBe(false);
  });

  it("keeps the queue and reports failure when the IPC rejects", async () => {
    primeQueue([trackA, trackB], trackA);
    invokeMock.mockRejectedValueOnce(new Error("queue locked"));

    await expect(usePlayerStore.getState().insertNext([trackC])).resolves.toBe(false);

    expect(usePlayerStore.getState().queue.map((t) => t.id)).toEqual([1001, 1002]);
    expect(usePlayerStore.getState().queueBusy).toBe(false);
  });

  it("rejects an empty list without any IPC", async () => {
    primeQueue([trackA], trackA);
    await expect(usePlayerStore.getState().insertNext([])).resolves.toBe(false);
    expect(invokeMock).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().queueBusy).toBe(false);
  });
});

describe("player store: removeQueueItem", () => {
  it("overwrites the local queue with the returned snapshot", async () => {
    primeQueue([trackA, trackB], trackA);
    invokeMock.mockResolvedValueOnce(queueSnap([trackA]));

    await expect(usePlayerStore.getState().removeQueueItem(1002)).resolves.toBe(true);

    expect(invokeMock).toHaveBeenCalledWith("player_remove_from_queue", { trackId: 1002 });
    expect(usePlayerStore.getState().queue.map((t) => t.id)).toEqual([1001]);
  });

  it("keeps the queue when the IPC rejects", async () => {
    primeQueue([trackA, trackB], trackA);
    invokeMock.mockRejectedValueOnce(new Error("nope"));

    await expect(usePlayerStore.getState().removeQueueItem(1002)).resolves.toBe(false);

    expect(usePlayerStore.getState().queue.map((t) => t.id)).toEqual([1001, 1002]);
  });

  it("rejects an invalid track id without any IPC", async () => {
    primeQueue([trackA], trackA);
    await expect(usePlayerStore.getState().removeQueueItem(0)).resolves.toBe(false);
    expect(invokeMock).not.toHaveBeenCalled();
  });
});

describe("player store: clearQueue", () => {
  it("overwrites the local queue with the empty snapshot", async () => {
    primeQueue([trackA, trackB], trackA);
    invokeMock.mockResolvedValueOnce(queueSnap([]));

    await expect(usePlayerStore.getState().clearQueue()).resolves.toBe(true);

    expect(invokeMock).toHaveBeenCalledWith("player_clear_queue");
    expect(usePlayerStore.getState().queue).toEqual([]);
  });

  it("keeps the queue when the IPC rejects", async () => {
    primeQueue([trackA, trackB], trackA);
    invokeMock.mockRejectedValueOnce(new Error("nope"));

    await expect(usePlayerStore.getState().clearQueue()).resolves.toBe(false);

    expect(usePlayerStore.getState().queue.map((t) => t.id)).toEqual([1001, 1002]);
    expect(usePlayerStore.getState().queueBusy).toBe(false);
  });
});

describe("player store: stopAfterCurrent", () => {
  it("sets optimistically and keeps the backend truth", async () => {
    primeQueue([trackA], trackA);
    invokeMock.mockResolvedValueOnce(snap({ stop_after_current: true }));

    const pending = usePlayerStore.getState().toggleStopAfterCurrent();
    expect(usePlayerStore.getState().stopAfterCurrent).toBe(true);
    await expect(pending).resolves.toBe(true);

    expect(invokeMock).toHaveBeenCalledWith("player_set_stop_after_current", { on: true });
    expect(usePlayerStore.getState().stopAfterCurrent).toBe(true);
  });

  it("trusts a backend snapshot that refuses the toggle", async () => {
    primeQueue([trackA], trackA);
    invokeMock.mockResolvedValueOnce(snap({ stop_after_current: false }));

    await expect(usePlayerStore.getState().toggleStopAfterCurrent()).resolves.toBe(true);

    expect(usePlayerStore.getState().stopAfterCurrent).toBe(false);
  });

  it("rolls back when the IPC rejects", async () => {
    primeQueue([trackA], trackA);
    invokeMock.mockRejectedValueOnce(new Error("no core"));

    await expect(usePlayerStore.getState().toggleStopAfterCurrent()).resolves.toBe(false);

    expect(usePlayerStore.getState().stopAfterCurrent).toBe(false);
  });

  it("clears the highlight when the one-shot stop resets it server-side", async () => {
    primeQueue([trackA], trackA);
    usePlayerStore.setState({ stopAfterCurrent: true });

    usePlayerStore.getState().applySnapshot(snap({ stop_after_current: false }));
    expect(usePlayerStore.getState().stopAfterCurrent).toBe(false);
  });

  it("keeps the local value when an older snapshot omits the field", async () => {
    primeQueue([trackA], trackA);
    usePlayerStore.setState({ stopAfterCurrent: true });

    usePlayerStore.getState().applySnapshot(snap());
    expect(usePlayerStore.getState().stopAfterCurrent).toBe(true);
  });
});

describe("player store: seekBy", () => {
  it("clamps the target through clampSeekTarget and overwrites progress from the snapshot", async () => {
    primeQueue([trackA], trackA);
    usePlayerStore.setState({ positionMs: 1_000, hostTimestampMs: Date.now(), durationMs: 200_000 });
    invokeMock.mockResolvedValueOnce(snap({ position_ms: 0 }));

    await usePlayerStore.getState().seekBy(-5);

    expect(invokeMock).toHaveBeenCalledWith("player_seek_by", { deltaSec: -5 });
    expect(usePlayerStore.getState().positionMs).toBe(0);
  });

  it("never jumps past the duration while the IPC is pending", async () => {
    primeQueue([trackA], trackA);
    usePlayerStore.setState({
      positionMs: 199_000,
      hostTimestampMs: Date.now(),
      durationMs: 200_000,
    });
    const pendingSnap = deferred<PlayerSnapshot>();
    invokeMock.mockReturnValueOnce(pendingSnap.promise);

    const pending = usePlayerStore.getState().seekBy(30);
    expect(usePlayerStore.getState().positionMs).toBe(200_000);

    pendingSnap.resolve(snap({ position_ms: 200_000 }));
    await pending;
    expect(usePlayerStore.getState().positionMs).toBe(200_000);
  });

  it("does not guess a target when the duration is unknown", async () => {
    primeQueue([trackA], trackA);
    usePlayerStore.setState({ positionMs: 5_000, durationMs: 0, hostTimestampMs: Date.now() });
    invokeMock.mockResolvedValueOnce(snap({ position_ms: 10_000, duration_ms: 0 }));

    await usePlayerStore.getState().seekBy(5);

    expect(invokeMock).toHaveBeenCalledWith("player_seek_by", { deltaSec: 5 });
    expect(usePlayerStore.getState().positionMs).toBe(10_000);
  });

  it("normalises a non-finite delta to 0", async () => {
    primeQueue([trackA], trackA);
    usePlayerStore.setState({ positionMs: 1_000, hostTimestampMs: Date.now(), durationMs: 200_000 });
    invokeMock.mockResolvedValueOnce(snap({ position_ms: 1_000 }));

    await usePlayerStore.getState().seekBy(Number.NaN);

    expect(invokeMock).toHaveBeenCalledWith("player_seek_by", { deltaSec: 0 });
    expect(usePlayerStore.getState().positionMs).toBe(1_000);
  });

  it("keeps the optimistic progress when the IPC rejects", async () => {
    primeQueue([trackA], trackA);
    usePlayerStore.setState({
      positionMs: 10_000,
      hostTimestampMs: Date.now(),
      durationMs: 200_000,
    });
    invokeMock.mockRejectedValueOnce(new Error("ipc down"));

    await usePlayerStore.getState().seekBy(-5);

    expect(usePlayerStore.getState().positionMs).toBe(5_000);
  });
});

describe("player store: lyric offset", () => {
  it("clamps, persists and syncs to the backend", async () => {
    const storage = makeLocalStorage();
    vi.stubGlobal("localStorage", storage);
    invokeMock.mockResolvedValue(1200);

    usePlayerStore.getState().setLyricOffset(1200);

    expect(usePlayerStore.getState().lyricOffsetMs).toBe(1200);
    expect(storage.map.get(LYRIC_OFFSET_STORAGE_KEY)).toBe("1200");
    await flush();
    expect(invokeMock).toHaveBeenCalledWith("player_set_lyric_offset", { offsetMs: 1200 });
  });

  it("clamps out-of-range and non-finite input", () => {
    usePlayerStore.getState().setLyricOffset(99999);
    expect(usePlayerStore.getState().lyricOffsetMs).toBe(10000);
    usePlayerStore.getState().setLyricOffset(Number.NaN);
    expect(usePlayerStore.getState().lyricOffsetMs).toBe(0);
  });

  it("nudges by ±200 / ±500 and saturates at the bounds", () => {
    usePlayerStore.getState().setLyricOffset(1200);
    usePlayerStore.getState().nudgeLyricOffset("small-down");
    expect(usePlayerStore.getState().lyricOffsetMs).toBe(1000);
    usePlayerStore.getState().nudgeLyricOffset("large-up");
    expect(usePlayerStore.getState().lyricOffsetMs).toBe(1500);

    usePlayerStore.getState().setLyricOffset(9900);
    usePlayerStore.getState().nudgeLyricOffset("large-up");
    expect(usePlayerStore.getState().lyricOffsetMs).toBe(10000);
  });

  it("resets to 0 and persists the reset", () => {
    const storage = makeLocalStorage();
    vi.stubGlobal("localStorage", storage);
    usePlayerStore.getState().setLyricOffset(-700);
    usePlayerStore.getState().resetLyricOffset();
    expect(usePlayerStore.getState().lyricOffsetMs).toBe(0);
    expect(storage.map.get(LYRIC_OFFSET_STORAGE_KEY)).toBe("0");
  });

  it("keeps the local value when the backend sync fails", async () => {
    invokeMock.mockRejectedValue(new Error("no such command"));

    usePlayerStore.getState().setLyricOffset(300);
    await flush();

    expect(usePlayerStore.getState().lyricOffsetMs).toBe(300);
  });

  it("survives a throwing localStorage", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    });
    invokeMock.mockResolvedValue(0);

    expect(() => usePlayerStore.getState().setLyricOffset(400)).not.toThrow();
    expect(usePlayerStore.getState().lyricOffsetMs).toBe(400);
  });
});

describe("player store: preview (non-Tauri) fallbacks", () => {
  beforeEach(() => {
    envFlags.tauri = false;
  });

  it("insertNext inserts after the current track locally", async () => {
    primeQueue([trackA, trackC], trackA);

    await expect(usePlayerStore.getState().insertNext([trackB])).resolves.toBe(true);

    expect(invokeMock).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().queue.map((t) => t.id)).toEqual([1001, 1002, 1003]);
  });

  it("insertNext ignores tracks already queued", async () => {
    primeQueue([trackA, trackB], trackA);
    await expect(usePlayerStore.getState().insertNext([trackB])).resolves.toBe(false);
    expect(usePlayerStore.getState().queue.map((t) => t.id)).toEqual([1001, 1002]);
  });

  it("removeQueueItem and clearQueue edit the local mirror", async () => {
    primeQueue([trackA, trackB], trackA);

    await expect(usePlayerStore.getState().removeQueueItem(1002)).resolves.toBe(true);
    expect(usePlayerStore.getState().queue.map((t) => t.id)).toEqual([1001]);

    await expect(usePlayerStore.getState().clearQueue()).resolves.toBe(true);
    expect(usePlayerStore.getState().queue).toEqual([]);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("toggleStopAfterCurrent flips locally without IPC", async () => {
    primeQueue([trackA], trackA);
    await expect(usePlayerStore.getState().toggleStopAfterCurrent()).resolves.toBe(true);
    expect(usePlayerStore.getState().stopAfterCurrent).toBe(true);
    expect(invokeMock).not.toHaveBeenCalled();
  });
});

describe("player store: initial lyric offset", () => {
  it("hydrates lyricOffsetMs from localStorage on first load", async () => {
    vi.stubGlobal("localStorage", makeLocalStorage({ [LYRIC_OFFSET_STORAGE_KEY]: "640" }));
    vi.resetModules();

    const fresh = await import("./player");
    expect(fresh.usePlayerStore.getState().lyricOffsetMs).toBe(640);
    expect(fresh.usePlayerStore.getState().stopAfterCurrent).toBe(false);
    expect(fresh.usePlayerStore.getState().queueBusy).toBe(false);
  });
});

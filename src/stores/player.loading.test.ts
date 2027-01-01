import { beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));
vi.mock("../lib/env", () => ({ isTauri: () => true }));

import { interpolatePositionMs } from "../lib/lyric";
import type { PlayerQueueSnapshot, PlayerSnapshot, Track } from "../lib/models";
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

function snap(overrides: Partial<PlayerSnapshot> = {}): PlayerSnapshot {
  return {
    playing: false,
    loading: false,
    position_ms: 0,
    host_timestamp_ms: 1_700_000_000_000,
    duration_ms: 200_000,
    volume: 0.85,
    playback_rate: 1,
    mpv_loaded: true,
    current_track: trackA,
    stream_error: null,
    stream_level: null,
    ...overrides,
  };
}

function queueSnap(queue: Track[]): PlayerQueueSnapshot {
  return { queue, queue_kind: "normal", mode: "sequential" };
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

const initialPlayerState = usePlayerStore.getState();

function resetPlayer(): void {
  usePlayerStore.setState({ ...initialPlayerState }, true);
}

function interpolateFromStore(nowMs: number): number {
  const s = usePlayerStore.getState();
  return interpolatePositionMs(
    {
      playing: s.playing,
      loading: s.loading,
      positionMs: s.positionMs,
      hostTimestampMs: s.hostTimestampMs,
      durationMs: s.durationMs,
      playbackRate: s.playbackRate,
    },
    nowMs
  );
}

describe("player store · desktop loading lifecycle", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    resetPlayer();
  });

  it("hydrates a restored position, then toggles into loading without moving or extrapolating the head", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "get_player_snapshot") {
        return snap({ playing: false, loading: false, position_ms: 112_340, current_track: trackA });
      }
      if (cmd === "get_player_queue") return queueSnap([trackA]);
      throw new Error(`unexpected command ${cmd}`);
    });

    await usePlayerStore.getState().hydrateFromCore();
    let s = usePlayerStore.getState();
    expect(s.positionMs).toBe(112_340);
    expect(s.loading).toBe(false);
    expect(s.playing).toBe(false);
    expect(s.currentTrack.id).toBe(trackA.id);

    // --- togglePlay: optimistic loading, position stays where it was restored ---
    const toggle = deferred<PlayerSnapshot>();
    invokeMock.mockReset();
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "player_toggle_play") return toggle.promise;
      throw new Error(`unexpected command ${cmd}`);
    });

    const pending = usePlayerStore.getState().togglePlay();
    expect(invokeMock).toHaveBeenCalledWith("player_toggle_play");
    s = usePlayerStore.getState();
    expect(s.loading).toBe(true);
    expect(s.playing).toBe(false);
    expect(s.positionMs).toBe(112_340);
    expect(interpolateFromStore(s.hostTimestampMs + 10_000)).toBe(112_340);

    // Backend answers "preparing to play" (playing=true & loading=true) at the same position.
    toggle.resolve(snap({ playing: true, loading: true, position_ms: 112_340, current_track: trackA }));
    await pending;
    s = usePlayerStore.getState();
    expect(s.loading).toBe(true);
    expect(s.playing).toBe(false);
    expect(s.positionMs).toBe(112_340);
    expect(interpolateFromStore(s.hostTimestampMs + 10_000)).toBe(112_340);

    // Backend pushes player-state with loading=false → real playback resumes.
    usePlayerStore
      .getState()
      .applySnapshot(snap({ playing: true, loading: false, position_ms: 112_500, current_track: trackA }));
    s = usePlayerStore.getState();
    expect(s.loading).toBe(false);
    expect(s.playing).toBe(true);
    expect(s.positionMs).toBe(112_500);
  });

  it("selectTrack clears actual stream info optimistically and stays frozen until the backend finishes loading", async () => {
    usePlayerStore.getState().applySnapshot(
      snap({
        playing: true,
        loading: false,
        position_ms: 5_000,
        current_track: trackA,
        stream_level: "exhigh",
        stream_br: 320_000,
        stream_encode_type: "mp3",
        stream_sample_rate: 48_000,
        stream_codec: "mp3float",
      })
    );
    expect(usePlayerStore.getState().streamLevel).toBe("exhigh");

    const select = deferred<PlayerSnapshot>();
    invokeMock.mockReset();
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "player_select_track") return select.promise;
      throw new Error(`unexpected command ${cmd}`);
    });

    const pending = usePlayerStore.getState().selectTrack(trackB);
    expect(invokeMock).toHaveBeenCalledWith("player_select_track", { track: trackB });
    let s = usePlayerStore.getState();
    expect(s.currentTrack.id).toBe(trackB.id);
    expect(s.loading).toBe(true);
    expect(s.playing).toBe(false);
    expect(s.positionMs).toBe(0);
    expect(s.streamLevel).toBeNull();
    expect(s.streamBr).toBe(0);
    expect(s.streamEncodeType).toBeNull();
    expect(s.streamSampleRate).toBeNull();
    expect(s.streamCodec).toBeNull();

    select.resolve(snap({ playing: true, loading: true, position_ms: 0, current_track: trackB }));
    await pending;
    s = usePlayerStore.getState();
    expect(s.loading).toBe(true);
    expect(s.playing).toBe(false);
    expect(s.positionMs).toBe(0);
    expect(s.streamLevel).toBeNull();
    expect(interpolateFromStore(s.hostTimestampMs + 8_000)).toBe(0);

    usePlayerStore.getState().applySnapshot(
      snap({
        playing: true,
        loading: false,
        position_ms: 300,
        current_track: trackB,
        stream_level: "lossless",
        stream_br: 900_000,
        stream_encode_type: "flac",
        stream_sample_rate: 48_000,
        stream_codec: "flac",
      })
    );
    s = usePlayerStore.getState();
    expect(s.loading).toBe(false);
    expect(s.playing).toBe(true);
    expect(s.positionMs).toBe(300);
    expect(s.streamLevel).toBe("lossless");
    expect(s.streamBr).toBe(900_000);
    expect(s.streamEncodeType).toBe("flac");
  });

  it("clears loading and playing and records streamError when selectTrack rejects", async () => {
    invokeMock.mockReset();
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "player_select_track") return Promise.reject(new Error("network down"));
      throw new Error(`unexpected command ${cmd}`);
    });

    await usePlayerStore.getState().selectTrack(trackB);
    const s = usePlayerStore.getState();
    expect(s.loading).toBe(false);
    expect(s.playing).toBe(false);
    expect(s.streamError).toBeTruthy();
  });

  it("clears loading and playing and records streamError when togglePlay rejects", async () => {
    usePlayerStore.getState().applySnapshot(
      snap({ playing: false, loading: false, position_ms: 112_340, current_track: trackA })
    );
    invokeMock.mockReset();
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "player_toggle_play") return Promise.reject(new Error("ipc fail"));
      throw new Error(`unexpected command ${cmd}`);
    });

    await usePlayerStore.getState().togglePlay();
    let s = usePlayerStore.getState();
    expect(s.loading).toBe(false);
    expect(s.playing).toBe(false);
    expect(s.streamError).toBeTruthy();

    // Also covers toggling while already in the loading state.
    usePlayerStore.setState({ loading: true, playing: false, streamError: null });
    await usePlayerStore.getState().togglePlay();
    s = usePlayerStore.getState();
    expect(s.loading).toBe(false);
    expect(s.playing).toBe(false);
    expect(s.streamError).toBeTruthy();
  });

  it("playQueue optimistically enters loading on desktop and resumes from the returned snapshot", async () => {
    const play = deferred<PlayerSnapshot>();
    invokeMock.mockReset();
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "player_play_tracks") return play.promise;
      if (cmd === "get_player_queue") return Promise.resolve(queueSnap([trackA, trackB]));
      throw new Error(`unexpected command ${cmd}`);
    });

    const pending = usePlayerStore.getState().playQueue([trackA, trackB], 1, "normal");
    let s = usePlayerStore.getState();
    expect(s.loading).toBe(true);
    expect(s.playing).toBe(false);
    expect(s.positionMs).toBe(0);
    expect(s.streamLevel).toBeNull();
    expect(s.streamBr).toBe(0);
    expect(s.currentTrack.id).toBe(trackB.id);

    play.resolve(snap({ playing: true, loading: true, position_ms: 0, current_track: trackB }));
    await pending;
    s = usePlayerStore.getState();
    expect(s.loading).toBe(true);
    expect(s.playing).toBe(false);
    expect(s.positionMs).toBe(0);

    usePlayerStore
      .getState()
      .applySnapshot(snap({ playing: true, loading: false, position_ms: 420, current_track: trackB }));
    s = usePlayerStore.getState();
    expect(s.loading).toBe(false);
    expect(s.playing).toBe(true);
    expect(s.positionMs).toBe(420);
  });
});

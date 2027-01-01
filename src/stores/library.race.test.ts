import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import { DEMO_TRACKS } from "../lib/demo";
import type { PlaylistDetail, PlaylistSummary } from "../lib/models";
import { useLibraryStore } from "./library";
import { usePlayerStore } from "./player";

function setTauriEnv(on: boolean): void {
  const g = globalThis as unknown as { window?: Record<string, unknown> };
  if (!g.window) g.window = {};
  if (on) {
    g.window.__TAURI_INTERNALS__ = {};
  } else {
    delete g.window.__TAURI_INTERNALS__;
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function playlist(id: number, name: string): PlaylistSummary {
  return {
    id,
    name,
    cover_url: "",
    track_count: 1,
    creator: "tester",
    description: "",
    subscribed: false,
  };
}

const initial = useLibraryStore.getState();
const initialPlayer = usePlayerStore.getState();

describe("library store · playlist load race (BUG-07)", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    setTauriEnv(true);
    usePlayerStore.setState({ ...initialPlayer }, true);
    useLibraryStore.setState({
      ...initial,
      authStatus: "logged_in",
      demoMode: false,
      playlists: [playlist(101, "歌单 A"), playlist(202, "歌单 B")],
      activePlaylistId: 0,
      playlistTracks: [],
      likedIds: new Set<number>(),
      likedTracks: [],
      error: null,
    });
  });

  afterEach(() => {
    setTauriEnv(false);
  });

  it("rapid playlist switching keeps the latest playlist tracks when responses resolve out of order", async () => {
    const pending = new Map<number, Deferred<PlaylistDetail>>();
    invokeMock.mockImplementation((cmd: string, args: { id: number }) => {
      if (cmd !== "library_playlist_detail") return Promise.resolve(null);
      const d = deferred<PlaylistDetail>();
      pending.set(args.id, d);
      return d.promise;
    });

    const trackA = { ...DEMO_TRACKS[0]!, id: 88_001, title: "Track A" };
    const trackB = { ...DEMO_TRACKS[1]!, id: 88_002, title: "Track B" };

    const pA = useLibraryStore.getState().loadPlaylist(101);
    const pB = useLibraryStore.getState().loadPlaylist(202);
    expect(useLibraryStore.getState().activePlaylistId).toBe(202);
    expect(pending.has(101) && pending.has(202)).toBe(true);

    // Newer playlist response arrives first.
    pending.get(202)!.resolve({ playlist: playlist(202, "歌单 B"), tracks: [trackB] });
    await pB;
    expect(useLibraryStore.getState().playlistTracks.map((t) => t.title)).toEqual(["Track B"]);

    // Stale response for playlist A arrives later and must be ignored.
    pending.get(101)!.resolve({ playlist: playlist(101, "歌单 A"), tracks: [trackA] });
    await pA;
    const s = useLibraryStore.getState();
    expect(s.activePlaylistId).toBe(202);
    expect(s.playlistTracks.map((t) => t.title)).toEqual(["Track B"]);
  });

  it("logout invalidates an in-flight playlist load so old account tracks cannot reappear", async () => {
    const d = deferred<PlaylistDetail>();
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "library_playlist_detail") return d.promise;
      if (cmd === "auth_logout") return Promise.resolve(null);
      return Promise.resolve(null);
    });

    const pLoad = useLibraryStore.getState().loadPlaylist(101);
    await useLibraryStore.getState().logout();
    d.resolve({
      playlist: playlist(101, "旧账号歌单"),
      tracks: [{ ...DEMO_TRACKS[0]!, id: 88_009, title: "Old Account Track" }],
    });
    await pLoad;
    const s = useLibraryStore.getState();
    expect(s.authStatus).toBe("logged_out");
    expect(s.playlistTracks).toEqual([]);
    expect(s.activePlaylistId).toBe(0);
  });

  it("toggleLike derives its direction from likedIds even when list/queue copies are stale", async () => {
    const track = { ...DEMO_TRACKS[0]!, id: 77_001, title: "Stale Copy", liked: false };
    usePlayerStore.setState({
      ...initialPlayer,
      currentTrack: track,
      queue: [track],
      originalQueue: [track],
      likedIds: null,
    });
    useLibraryStore.setState({
      likedIds: new Set([track.id]),
      playlistTracks: [track],
      likedTracks: [{ ...track, liked: true }],
      dailyTracks: [],
      activePlaylistId: 0,
    });
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "toggle_like") return Promise.resolve(false);
      return Promise.resolve(null);
    });

    await useLibraryStore.getState().toggleLike(track.id);
    const call = invokeMock.mock.calls.find(([cmd]) => cmd === "toggle_like");
    expect(call?.[1]).toEqual({ trackId: track.id, liked: false });
    const s = useLibraryStore.getState();
    expect(s.likedIds.has(track.id)).toBe(false);
    expect(s.likedTracks.some((t) => t.id === track.id)).toBe(false);
    expect(usePlayerStore.getState().currentTrack.liked).toBe(false);
  });

  it("a stale player-state snapshot after a successful like cannot extinguish the heart", async () => {
    const track = { ...DEMO_TRACKS[0]!, id: 77_002, title: "Fresh Like", liked: false };
    usePlayerStore.setState({
      ...initialPlayer,
      currentTrack: track,
      queue: [track],
      originalQueue: [track],
      likedIds: null,
    });
    useLibraryStore.setState({
      likedIds: new Set<number>(),
      dailyTracks: [track],
      likedTracks: [],
      playlistTracks: [],
      activePlaylistId: 0,
    });
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "toggle_like") return Promise.resolve(true);
      return Promise.resolve(null);
    });

    await useLibraryStore.getState().toggleLike(track.id);
    expect(useLibraryStore.getState().likedIds.has(track.id)).toBe(true);
    expect(usePlayerStore.getState().currentTrack.liked).toBe(true);

    // Heartbeat snapshot still carrying the pre-like flag from the Rust queue copy.
    usePlayerStore.getState().applySnapshot({
      playing: true,
      position_ms: 5_000,
      host_timestamp_ms: Date.now(),
      duration_ms: track.duration_ms,
      volume: 0.8,
      mpv_loaded: true,
      current_track: { ...track, liked: false },
    });
    const player = usePlayerStore.getState();
    expect(player.currentTrack.liked).toBe(true);
    expect(player.queue.find((t) => t.id === track.id)?.liked).toBe(true);
  });

  it("toggleLike rolls back both library and player mirrors when invoke rejects", async () => {
    const track = { ...DEMO_TRACKS[0]!, id: 77_004, title: "Fail Like", liked: false };
    usePlayerStore.setState({
      ...initialPlayer,
      currentTrack: track,
      queue: [track],
      originalQueue: [track],
      likedIds: null,
    });
    useLibraryStore.setState({
      likedIds: new Set<number>(),
      dailyTracks: [track],
      likedTracks: [],
      playlistTracks: [],
      activePlaylistId: 0,
    });
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "toggle_like") return Promise.reject("network down");
      return Promise.resolve(null);
    });

    await useLibraryStore.getState().toggleLike(track.id);
    const s = useLibraryStore.getState();
    expect(s.likedIds.has(track.id)).toBe(false);
    expect(s.error).toContain("network down");
    expect(usePlayerStore.getState().currentTrack.liked).toBe(false);
    expect(usePlayerStore.getState().queue.find((t) => t.id === track.id)?.liked).toBe(false);
  });

  it("a late failure from an older toggle cannot roll back a newer click on the same track", async () => {
    const track = { ...DEMO_TRACKS[0]!, id: 77_005, title: "Rapid", liked: false };
    const first = deferred<boolean>();
    const second = deferred<boolean>();
    let calls = 0;
    usePlayerStore.setState({
      ...initialPlayer,
      currentTrack: track,
      queue: [track],
      originalQueue: [track],
      likedIds: null,
    });
    useLibraryStore.setState({
      likedIds: new Set<number>(),
      dailyTracks: [track],
      likedTracks: [],
      playlistTracks: [],
      activePlaylistId: 0,
    });
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "toggle_like") {
        calls += 1;
        return calls === 1 ? first.promise : second.promise;
      }
      return Promise.resolve(null);
    });

    const p1 = useLibraryStore.getState().toggleLike(track.id); // like
    const p2 = useLibraryStore.getState().toggleLike(track.id); // unlike
    expect(useLibraryStore.getState().likedIds.has(track.id)).toBe(false);
    second.resolve(false);
    await p2;
    first.reject("timeout");
    await p1;
    const s = useLibraryStore.getState();
    expect(s.likedIds.has(track.id)).toBe(false);
    expect(usePlayerStore.getState().currentTrack.liked).toBe(false);
  });

  it("a stale liked-playlist detail response resolving after a like keeps the new track", async () => {
    const likedPlaylist = {
      ...playlist(500, "我喜欢的音乐"),
      special_type: 5,
      track_count: 1,
    };
    const trackA = { ...DEMO_TRACKS[0]!, id: 77_010, title: "Existing Liked", liked: false };
    const trackB = { ...DEMO_TRACKS[1]!, id: 77_011, title: "Just Liked", liked: false };
    const detailDeferred = deferred<PlaylistDetail>();
    usePlayerStore.setState({
      ...initialPlayer,
      currentTrack: trackB,
      queue: [trackB],
      originalQueue: [trackB],
      likedIds: null,
    });
    useLibraryStore.setState({
      authStatus: "logged_in",
      demoMode: false,
      playlists: [likedPlaylist],
      activePlaylistId: likedPlaylist.id,
      playlistTracks: [],
      dailyTracks: [trackB],
      likedIds: new Set([trackA.id]),
      likedTracks: [{ ...trackA, liked: true }],
      error: null,
    });
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "library_playlist_detail") return detailDeferred.promise;
      if (cmd === "toggle_like") return Promise.resolve(true);
      return Promise.resolve(null);
    });

    const loadPromise = useLibraryStore.getState().loadPlaylist(likedPlaylist.id);
    await Promise.resolve();
    await useLibraryStore.getState().toggleLike(trackB.id);
    expect(useLibraryStore.getState().likedIds.has(trackB.id)).toBe(true);

    // Cached server detail predates the like and does not contain trackB yet.
    detailDeferred.resolve({
      playlist: likedPlaylist,
      tracks: [{ ...trackA, liked: false }],
    });
    await loadPromise;
    const s = useLibraryStore.getState();
    expect(s.likedIds.has(trackB.id)).toBe(true);
    expect(s.likedTracks.map((t) => t.id)).toContain(trackB.id);
    expect(s.playlistTracks.map((t) => t.id)).toContain(trackB.id);
    expect(s.likedTracks.every((t) => t.liked)).toBe(true);
    expect(s.likedTracks.find((t) => t.id === trackA.id)?.liked).toBe(true);
    expect(usePlayerStore.getState().currentTrack.liked).toBe(true);
  });
});

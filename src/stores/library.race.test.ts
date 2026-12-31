import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import { DEMO_TRACKS } from "../lib/demo";
import type { PlaylistDetail, PlaylistSummary } from "../lib/models";
import { useLibraryStore } from "./library";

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
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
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

describe("library store · playlist load race (BUG-07)", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    setTauriEnv(true);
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
});
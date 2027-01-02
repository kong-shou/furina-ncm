import { beforeEach, describe, expect, it } from "vitest";
import { DEMO_PLAYLISTS, DEMO_TRACKS } from "../lib/demo";
import { useLibraryStore } from "./library";
import { usePlayerStore } from "./player";

const initialLibraryState = useLibraryStore.getState();
const initialPlayerState = usePlayerStore.getState();

describe("library store (demo fallback)", () => {
  beforeEach(() => {
    usePlayerStore.setState({ ...initialPlayerState }, true);
    useLibraryStore.setState({ ...initialLibraryState }, true);
  });

  it("starts in demo mode with daily recommendations and playlists populated", () => {
    const s = useLibraryStore.getState();
    expect(s.demoMode).toBe(true);
    expect(s.authStatus).toBe("demo");
    expect(s.playlists.length).toBe(DEMO_PLAYLISTS.length);
    expect(s.dailyTracks.length).toBe(12);
    expect(s.lyric.lines.length).toBeGreaterThan(0);
  });

  it("hydrate keeps demo data outside a Tauri runtime", async () => {
    await useLibraryStore.getState().hydrate();
    const s = useLibraryStore.getState();
    expect(s.demoMode).toBe(true);
    expect(s.dailyTracks.length).toBe(12);
  });

  it("loadPlaylist loads the selected curated playlist", async () => {
    await useLibraryStore.getState().loadPlaylist(9003);
    const s = useLibraryStore.getState();
    expect(s.activePlaylistId).toBe(9003);
    expect(s.playlistTracks.length).toBe(18);
    expect(s.playlistTracks[0]!.id).toBe(DEMO_TRACKS[16]!.id);
  });

  it("loadPlaylist upserts a placeholder summary for an unknown demo playlist", async () => {
    const before = useLibraryStore.getState().playlists.length;

    await useLibraryStore.getState().loadPlaylist(4242);

    let s = useLibraryStore.getState();
    expect(s.activePlaylistId).toBe(4242);
    expect(s.playlistTracks.length).toBe(DEMO_TRACKS.length);
    expect(s.error).toBeNull();
    // 头部按 id 回显需要命中：未收录的歌单补一条占位摘要。
    expect(s.playlists.length).toBe(before + 1);
    const placeholder = s.playlists.find((p) => p.id === 4242);
    expect(placeholder?.name).toBe("演示歌单 4242");
    expect(placeholder?.track_count).toBe(DEMO_TRACKS.length);
    expect(placeholder?.subscribed).toBe(false);

    // 重复进入同一个歌单不会继续叠加占位行。
    await useLibraryStore.getState().loadPlaylist(4242);
    s = useLibraryStore.getState();
    expect(s.playlists.length).toBe(before + 1);
  });

  it("loadPlaylist keeps a known demo summary untouched instead of duplicating it", async () => {
    const before = useLibraryStore.getState().playlists;
    const original = before.find((p) => p.id === 9003);

    await useLibraryStore.getState().loadPlaylist(9003);
    await useLibraryStore.getState().loadPlaylist(9003);

    const after = useLibraryStore.getState().playlists;
    expect(after.length).toBe(before.length);
    expect(after.find((p) => p.id === 9003)).toEqual(original);
  });

  it("loadDaily(true) rotates the demo daily set", async () => {
    const before = useLibraryStore.getState().dailyTracks[0]!.id;
    await useLibraryStore.getState().loadDaily(true);
    const after = useLibraryStore.getState().dailyTracks;
    expect(after.length).toBe(12);
    expect(after[0]!.id).not.toBe(before);
  });

  it("toggleLike updates likedTracks, daily cache and the player queue", async () => {
    const target = DEMO_TRACKS[3]!; // id 4, originally unliked
    expect(useLibraryStore.getState().likedTracks.some((t) => t.id === target.id)).toBe(false);

    await useLibraryStore.getState().toggleLike(target.id);
    let s = useLibraryStore.getState();
    expect(s.likedIds.has(target.id)).toBe(true);
    expect(s.likedTracks.some((t) => t.id === target.id)).toBe(true);
    expect(s.dailyTracks.find((t) => t.id === target.id)?.liked).toBe(true);
    expect(usePlayerStore.getState().queue.find((t) => t.id === target.id)?.liked).toBe(true);

    await useLibraryStore.getState().toggleLike(target.id);
    s = useLibraryStore.getState();
    expect(s.likedIds.has(target.id)).toBe(false);
    expect(s.likedTracks.some((t) => t.id === target.id)).toBe(false);
  });

  it("loadLyricFor selects YRC by default and LRC for fallback tracks", async () => {
    const track5 = DEMO_TRACKS.find((t) => t.id === 5)!;
    const track4 = DEMO_TRACKS.find((t) => t.id === 4)!;

    await useLibraryStore.getState().loadLyricFor(track5);
    expect(useLibraryStore.getState().lyric.source).toBe("yrc");
    expect(useLibraryStore.getState().lyricTrackId).toBe(5);
    expect(useLibraryStore.getState().lyric.has_translation).toBe(true);

    await useLibraryStore.getState().loadLyricFor(track4);
    expect(useLibraryStore.getState().lyric.source).toBe("lrc");
    expect(useLibraryStore.getState().lyricTrackId).toBe(4);
  });

  it("creates a placeholder QR code in demo mode and closes cleanly", async () => {
    await useLibraryStore.getState().createQr();
    const s = useLibraryStore.getState();
    expect(s.qrLoading).toBe(false);
    expect(s.qr?.placeholder).toBe(true);
    expect(s.qr?.dataUrl.startsWith("data:image/png;base64,")).toBe(true);
    expect(s.qrStatus?.code).toBe(801);

    useLibraryStore.getState().openLoginModal();
    expect(useLibraryStore.getState().loginOpen).toBe(true);
    useLibraryStore.getState().closeLoginModal();
    expect(useLibraryStore.getState().loginOpen).toBe(false);
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveArtistItems } from "../components/ArtistLinks";
import { formatHeartModeError, launchHeartMode } from "./heartMode";
import { findLikedPlaylist, isLikedPlaylist, type PlaylistSummary, type Track } from "./models";
import { usePlayerStore } from "../stores/player";

vi.mock("./env", () => ({
  isTauri: vi.fn(() => false),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

import { isTauri } from "./env";
import { invoke } from "@tauri-apps/api/core";

function makePlaylist(partial: Partial<PlaylistSummary> & { id: number; name: string }): PlaylistSummary {
  return {
    cover_url: "",
    track_count: 10,
    creator: "user",
    description: "",
    subscribed: false,
    ...partial,
  };
}

function makeTrack(id: number, title: string): Track {
  return {
    id,
    title,
    artist: "HOYO-MiX",
    album: "Fontaine",
    duration_ms: 180000,
    quality_label: "Hi-Res",
    liked: true,
  };
}

describe("heartMode & liked playlist identification", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isTauri).mockReturnValue(false);
  });

  it("prefers special_type === 5 over name regex fallback", () => {
    const playlists: PlaylistSummary[] = [
      makePlaylist({ id: 1, name: "我最喜欢的动漫原声", special_type: 0 }),
      makePlaylist({ id: 2, name: "My Favorites", special_type: 5 }),
    ];
    expect(findLikedPlaylist(playlists)?.id).toBe(2);
    expect(isLikedPlaylist(playlists[1], playlists)).toBe(true);
    expect(isLikedPlaylist(playlists[0], playlists)).toBe(false);
  });

  it("falls back to name regex when special_type is missing or all 0", () => {
    const playlists: PlaylistSummary[] = [
      makePlaylist({ id: 10, name: "工作纯音乐", special_type: 0 }),
      makePlaylist({ id: 11, name: "空咻喜欢的音乐" }),
    ];
    expect(findLikedPlaylist(playlists)?.id).toBe(11);
    expect(isLikedPlaylist(playlists[1], playlists)).toBe(true);
    expect(isLikedPlaylist(playlists[0], playlists)).toBe(false);
  });

  it("formats real error code and message without swallowing details", () => {
    expect(formatHeartModeError("code=-460 Cheating")).toBe("code=-460 Cheating");
    expect(formatHeartModeError(new Error("network timeout"))).toBe("network timeout");
    expect(formatHeartModeError({ code: 301, message: "需要登录" })).toBe("code 301 · 需要登录");
    expect(formatHeartModeError({ status: 400, msg: "invalid pid" })).toBe("code 400 · invalid pid");
  });

  it("drops stale intelligence_list responses when heart mode is triggered repeatedly or track changes", async () => {
    vi.mocked(isTauri).mockReturnValue(true);
    const playHeartSpy = vi.fn(async () => {});
    usePlayerStore.setState({
      currentTrack: makeTrack(101, "Seed A"),
      playHeart: playHeartSpy,
    });

    let resolveFirst!: (tracks: Track[]) => void;
    let resolveSecond!: (tracks: Track[]) => void;
    vi.mocked(invoke)
      .mockImplementationOnce(() => new Promise<Track[]>((r) => { resolveFirst = r; }))
      .mockImplementationOnce(() => new Promise<Track[]>((r) => { resolveSecond = r; }));

    const playlists = [makePlaylist({ id: 55, name: "My Favorites", special_type: 5 })];
    const likedTracks = [makeTrack(101, "Seed A")];

    const firstReq = launchHeartMode({
      playlists,
      likedTracks,
      authStatus: "logged_in",
      openLoginModal: () => {},
    });
    const secondReq = launchHeartMode({
      playlists,
      likedTracks,
      authStatus: "logged_in",
      openLoginModal: () => {},
    });

    resolveSecond([makeTrack(202, "Fresh Heart Track")]);
    const secondRes = await secondReq;
    resolveFirst([makeTrack(199, "Stale Heart Track")]);
    const firstRes = await firstReq;

    expect(secondRes.ok).toBe(true);
    expect(secondRes.source).toBe("intelligence");
    expect(firstRes.ok).toBe(false);
    expect(firstRes.source).toBe("stale");
    expect(playHeartSpy).toHaveBeenCalledTimes(1);
    expect(playHeartSpy).toHaveBeenCalledWith(
      [expect.objectContaining({ id: 202 })],
      101,
      expect.stringContaining("Seed A")
    );
  });
});

describe("ArtistLinks · resolveArtistItems", () => {
  it("returns structured multi-artist items with independent ids", () => {
    expect(
      resolveArtistItems({
        artist: "HOYO-MiX / Cécilia Cara",
        artists: [
          { id: 1001, name: "HOYO-MiX" },
          { id: 1002, name: "Cécilia Cara" },
        ],
      })
    ).toEqual([
      { id: 1001, name: "HOYO-MiX" },
      { id: 1002, name: "Cécilia Cara" },
    ]);
  });

  it("pairs artist_ids with split display string when artists array is absent", () => {
    expect(
      resolveArtistItems({
        artist: "宴宁 / 钱润玉",
        artist_ids: [1003, 1004],
      })
    ).toEqual([
      { id: 1003, name: "宴宁" },
      { id: 1004, name: "钱润玉" },
    ]);
  });

  it("falls back cleanly to single artist_id + artist string", () => {
    expect(
      resolveArtistItems({
        artist: "HOYO-MiX",
        artist_id: 1001,
      })
    ).toEqual([{ id: 1001, name: "HOYO-MiX" }]);
    expect(resolveArtistItems({ artist: "未知创作者" })).toEqual([{ id: 0, name: "未知创作者" }]);
  });
});

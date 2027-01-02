import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import type { PlaylistPrivacy } from "../lib/models";
import {
  ALBUM_SUBLIST_LIMIT_MAX,
  PLAYLIST_PRIVACY_WIRE,
  addTracksToPlaylist,
  createPlaylist,
  listPlaylists,
  loadAlbumSubscriptions,
  loadPlaylistDetail,
  privacyToWire,
  reloadPlaylistDetail,
  removeTracksFromPlaylist,
  setAlbumSubscribed,
  setPlaylistSubscribed,
} from "./playlist";

describe("services/playlist · wire 转换与命令契约", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(undefined);
  });

  it("maps privacy to the NetEase wire values 0 / 10 (never 1/0)", () => {
    expect(PLAYLIST_PRIVACY_WIRE).toEqual({ public: 0, private: 10 });
    expect(privacyToWire("public")).toBe(0);
    expect(privacyToWire("private")).toBe(10);
    // 未知值回落「普通歌单」，与「不传按 0」的服务端语义一致。
    expect(privacyToWire("bogus" as PlaylistPrivacy)).toBe(0);
  });

  it("listPlaylists invokes library_playlists with no arguments", async () => {
    await listPlaylists();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith("library_playlists");
  });

  it("loadPlaylistDetail invokes library_playlist_detail with { id }", async () => {
    await loadPlaylistDetail(7001);
    expect(invokeMock).toHaveBeenCalledWith("library_playlist_detail", { id: 7001 });
  });

  it("reloadPlaylistDetail forces the read-back past the local snapshot", async () => {
    await reloadPlaylistDetail(7001);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    // 不带 force 会拿到写入前落库的快照，回读必然误判。
    expect(invokeMock).toHaveBeenCalledWith("library_playlist_detail", {
      id: 7001,
      force: true,
    });
    await expect(reloadPlaylistDetail(0)).rejects.toThrow(/歌单 ID 无效/);
  });

  it("addTracksToPlaylist invokes playlist_tracks_add with camelCase keys and deduped ids", async () => {
    await addTracksToPlaylist(7001, [11, 12, 11]);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith("playlist_tracks_add", {
      playlistId: 7001,
      trackIds: [11, 12],
    });
  });

  it("removeTracksFromPlaylist invokes playlist_tracks_del with the same shape", async () => {
    await removeTracksFromPlaylist(7002, [21]);
    expect(invokeMock).toHaveBeenCalledWith("playlist_tracks_del", {
      playlistId: 7002,
      trackIds: [21],
    });
  });

  it("rejects an invalid playlist id without touching invoke", async () => {
    await expect(addTracksToPlaylist(0, [1])).rejects.toThrow(/歌单 ID 无效/);
    await expect(removeTracksFromPlaylist(-3, [1])).rejects.toThrow(/歌单 ID 无效/);
    await expect(loadPlaylistDetail(1.5)).rejects.toThrow(/歌单 ID 无效/);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("rejects an empty track list without touching invoke", async () => {
    await expect(addTracksToPlaylist(7001, [])).rejects.toThrow(/曲目列表为空/);
    await expect(removeTracksFromPlaylist(7001, [])).rejects.toThrow(/曲目列表为空/);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("rejects non-positive track ids without touching invoke", async () => {
    await expect(addTracksToPlaylist(7001, [0])).rejects.toThrow(/曲目 ID 无效/);
    await expect(addTracksToPlaylist(7001, [Number.NaN])).rejects.toThrow(/曲目 ID 无效/);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("createPlaylist trims the name, defaults kind to NORMAL and sends privacy 0/10", async () => {
    await createPlaylist({ name: "  夜色练习曲  ", privacy: "private" });
    expect(invokeMock).toHaveBeenLastCalledWith("playlist_create", {
      name: "夜色练习曲",
      privacy: 10,
      kind: "NORMAL",
    });

    await createPlaylist({ name: "公开歌单", privacy: "public", kind: "SHARED" });
    expect(invokeMock).toHaveBeenLastCalledWith("playlist_create", {
      name: "公开歌单",
      privacy: 0,
      kind: "SHARED",
    });
  });

  it("createPlaylist rejects a blank or over-long name without touching invoke", async () => {
    await expect(createPlaylist({ name: "   ", privacy: "public" })).rejects.toThrow(
      /歌单名称不能为空/
    );
    await expect(
      createPlaylist({ name: "长".repeat(41), privacy: "public" })
    ).rejects.toThrow(/歌单名称过长/);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("setPlaylistSubscribed / setAlbumSubscribed send explicit booleans", async () => {
    await setPlaylistSubscribed(7003, true);
    expect(invokeMock).toHaveBeenLastCalledWith("playlist_subscribe", {
      playlistId: 7003,
      subscribed: true,
    });
    await setAlbumSubscribed(88, false);
    expect(invokeMock).toHaveBeenLastCalledWith("album_sub", {
      albumId: 88,
      subscribed: false,
    });
    await expect(setAlbumSubscribed(0, true)).rejects.toThrow(/专辑 ID 无效/);
  });

  it("loadAlbumSubscriptions defaults to limit 25 / offset 0 and clamps limit to 1..100", async () => {
    await loadAlbumSubscriptions();
    expect(invokeMock).toHaveBeenLastCalledWith("album_sublist", { limit: 25, offset: 0 });

    await loadAlbumSubscriptions(500, -10);
    expect(invokeMock).toHaveBeenLastCalledWith("album_sublist", {
      limit: ALBUM_SUBLIST_LIMIT_MAX,
      offset: 0,
    });

    await loadAlbumSubscriptions(0, 40);
    expect(invokeMock).toHaveBeenLastCalledWith("album_sublist", { limit: 25, offset: 40 });
  });
});

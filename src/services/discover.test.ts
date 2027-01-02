import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import {
  SIMI_SONGS_LIMIT_DEFAULT,
  SIMI_SONGS_LIMIT_MAX,
  loadDailyRecommendResource,
  loadSimiSongs,
  loadToplistDetail,
  loadToplists,
} from "./discover";

describe("services/discover · 命令契约", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(undefined);
  });

  it("loadDailyRecommendResource invokes daily_recommend_resource with no arguments", async () => {
    await loadDailyRecommendResource();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith("daily_recommend_resource");
  });

  it("loadToplists invokes toplists with no arguments", async () => {
    await loadToplists();
    expect(invokeMock).toHaveBeenCalledWith("toplists");
  });

  it("loadToplistDetail invokes toplist_detail with { id }", async () => {
    await loadToplistDetail(19723756);
    expect(invokeMock).toHaveBeenCalledWith("toplist_detail", { id: 19723756 });
    await expect(loadToplistDetail(0)).rejects.toThrow(/榜单 ID 无效/);
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  it("loadSimiSongs sends { songId, limit } with a clamped limit", async () => {
    await loadSimiSongs(501);
    expect(invokeMock).toHaveBeenLastCalledWith("simi_songs", {
      songId: 501,
      limit: SIMI_SONGS_LIMIT_DEFAULT,
    });

    await loadSimiSongs(501, 999);
    expect(invokeMock).toHaveBeenLastCalledWith("simi_songs", {
      songId: 501,
      limit: SIMI_SONGS_LIMIT_MAX,
    });

    await loadSimiSongs(501, 0);
    expect(invokeMock).toHaveBeenLastCalledWith("simi_songs", {
      songId: 501,
      limit: SIMI_SONGS_LIMIT_DEFAULT,
    });
  });

  it("rejects a non-positive song id without touching invoke", async () => {
    await expect(loadSimiSongs(0)).rejects.toThrow(/曲目 ID 无效/);
    await expect(loadSimiSongs(-9, 10)).rejects.toThrow(/曲目 ID 无效/);
    expect(invokeMock).not.toHaveBeenCalled();
  });
});

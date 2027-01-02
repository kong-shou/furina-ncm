import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import { unmatchCloudSong } from "./cloud";

describe("services/cloud · 取消匹配命令契约", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(undefined);
  });

  it("invokes cloud_unmatch with { cloudSongId } (never cloud_match with target 0)", async () => {
    await unmatchCloudSong(4321);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith("cloud_unmatch", { cloudSongId: 4321 });
  });

  it("rejects an invalid cloud song id without touching invoke", async () => {
    await expect(unmatchCloudSong(0)).rejects.toThrow(/云盘曲目 ID 无效/);
    await expect(unmatchCloudSong(-1)).rejects.toThrow(/云盘曲目 ID 无效/);
    await expect(unmatchCloudSong(2.5)).rejects.toThrow(/云盘曲目 ID 无效/);
    expect(invokeMock).not.toHaveBeenCalled();
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import type { DownloadTask, NcmBatchOutcome } from "../lib/models";
import {
  NCM_DEMO_NOTICE,
  describeNcmIssues,
  formatNcmNotice,
  useDownloadsStore,
} from "./downloads";

const initialState = useDownloadsStore.getState();

function makeDoneTask(): DownloadTask {
  return {
    track_id: 900001,
    title: "星夜独舞",
    artist: "晨露工坊",
    album: "Fontaine",
    cover_url: "",
    quality: "无损 FLAC",
    state: "done",
    progress: 1,
    bytes: 2048,
    total_bytes: 2048,
    path: "D:/Music/FurinaNCM/晨露工坊 - 星夜独舞.flac",
    error: null,
    local_priority: true,
    updated_at: 123,
  };
}

const batch: NcmBatchOutcome = {
  converted: 1,
  skipped: 0,
  failed: 1,
  items: [
    {
      path: "D:/in/a.ncm",
      title: "星夜独舞",
      output_path: "D:/Music/FurinaNCM/晨露工坊 - 星夜独舞.flac",
      track_id: 900001,
      status: "ok",
      reason: "",
    },
    {
      path: "D:/in/b.ncm",
      title: "坏文件",
      output_path: "",
      track_id: 0,
      status: "failed",
      reason: "不是有效的 NCM 文件",
    },
  ],
};

function setTauriEnv(on: boolean): void {
  const g = globalThis as unknown as { window?: Record<string, unknown> };
  if (!g.window) g.window = {};
  if (on) {
    g.window.__TAURI_INTERNALS__ = {};
  } else {
    delete g.window.__TAURI_INTERNALS__;
  }
}

describe("downloads store · .ncm 解密转换入口", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    setTauriEnv(false);
    useDownloadsStore.setState({ ...initialState });
  });

  it("shows a clear notice in demo mode without invoking Tauri or throwing", async () => {
    await expect(useDownloadsStore.getState().convertNcm()).resolves.toBeUndefined();
    const state = useDownloadsStore.getState();
    expect(state.ncmNotice).toBe(NCM_DEMO_NOTICE);
    expect(state.ncmNotice).toContain("演示模式");
    expect(state.ncmConverting).toBe(false);
    expect(state.ncmResult).toBeNull();
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("formats batch summaries and per-file issues for the result bar", () => {
    expect(formatNcmNotice(batch)).toBe("NCM 转换完成：成功 1 首 · 失败 1 首");
    expect(formatNcmNotice({ converted: 2, skipped: 1, failed: 0, items: [] })).toBe(
      "NCM 转换完成：成功 2 首 · 跳过 1 首"
    );
    expect(describeNcmIssues(batch)).toEqual(["失败：坏文件（不是有效的 NCM 文件）"]);
  });

  it("picks files, converts them, refreshes the offline list and reports the summary", async () => {
    setTauriEnv(true);
    const done = makeDoneTask();
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "ncm_pick_files") return ["D:/in/a.ncm", "D:/in/b.ncm"];
      if (cmd === "ncm_convert_files") return batch;
      if (cmd === "download_list") return [done];
      throw new Error(`unexpected command ${cmd}`);
    });

    await useDownloadsStore.getState().convertNcm();

    expect(invokeMock).toHaveBeenCalledWith("ncm_pick_files");
    expect(invokeMock).toHaveBeenCalledWith("ncm_convert_files", {
      paths: ["D:/in/a.ncm", "D:/in/b.ncm"],
    });
    expect(invokeMock).toHaveBeenCalledWith("download_list");
    const state = useDownloadsStore.getState();
    expect(state.ncmConverting).toBe(false);
    expect(state.ncmResult).toEqual(batch);
    expect(state.ncmNotice).toContain("成功 1 首");
    expect(state.ncmNotice).toContain("失败 1 首");
    expect(state.tasks).toEqual([done]);
    expect(state.hydrated).toBe(true);

    state.clearNcmNotice();
    expect(useDownloadsStore.getState().ncmNotice).toBeNull();
    expect(useDownloadsStore.getState().ncmResult).toBeNull();
  });

  it("does nothing when the picker is cancelled and surfaces invoke failures", async () => {
    setTauriEnv(true);
    invokeMock.mockResolvedValueOnce([]);
    await useDownloadsStore.getState().convertNcm();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(useDownloadsStore.getState().ncmNotice).toBeNull();

    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "ncm_pick_files") return ["D:/in/a.ncm"];
      throw "后端不可用";
    });
    await useDownloadsStore.getState().convertNcm();
    const state = useDownloadsStore.getState();
    expect(state.ncmConverting).toBe(false);
    expect(state.ncmNotice).toBe("NCM 转换失败：后端不可用");
  });
});
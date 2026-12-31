import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { createDemoDownloads, estimateTrackBytes } from "../lib/demoM2";
import { isTauri } from "../lib/env";
import {
  QUALITY_LABEL,
  type DownloadTask,
  type NcmBatchOutcome,
  type QualityLevel,
  type Track,
} from "../lib/models";

interface DownloadsState {
  tasks: DownloadTask[];
  hydrated: boolean;
  error: string | null;
  ncmConverting: boolean;
  ncmResult: NcmBatchOutcome | null;
  ncmNotice: string | null;
  hydrate: () => Promise<void>;
  enqueue: (tracks: Track[], quality?: QualityLevel) => Promise<void>;
  cancel: (trackId: number) => Promise<void>;
  retry: (trackId: number) => Promise<void>;
  remove: (trackId: number) => Promise<void>;
  /** Pick `.ncm` files via native dialog, decrypt/convert them, then refresh the offline list. */
  convertNcm: () => Promise<void>;
  clearNcmNotice: () => void;
  /** Advance the demo queue by one step (browser preview / Vitest only). */
  tickDemo: () => void;
  resetDemo: () => void;
}

export const NCM_DEMO_NOTICE =
  "演示模式不支持本地 .ncm 解密转换，请在桌面端选择网易云 .ncm 文件使用。";

function errorText(err: unknown, fallback: string): string {
  if (typeof err === "string" && err.trim()) return err;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

/** Build the one-line summary shown after a `.ncm` batch conversion. */
export function formatNcmNotice(result: NcmBatchOutcome): string {
  const parts = [`成功 ${result.converted} 首`];
  if (result.skipped > 0) parts.push(`跳过 ${result.skipped} 首`);
  if (result.failed > 0) parts.push(`失败 ${result.failed} 首`);
  return `NCM 转换完成：${parts.join(" · ")}`;
}

/** Human-readable per-file issue lines (失败 / 跳过 及原因) for the summary bar. */
export function describeNcmIssues(result: NcmBatchOutcome): string[] {
  return result.items
    .filter((item) => item.status !== "ok")
    .map((item) => {
      const label = item.status === "failed" ? "失败" : "跳过";
      const name = item.title || item.path || "未知文件";
      const reason = item.reason || "未知原因";
      return `${label}：${name}（${reason}）`;
    });
}

const ACTIVE_STATES = new Set(["queued", "running", "tagging"]);

export function isActiveTask(task: DownloadTask): boolean {
  return ACTIVE_STATES.has(task.state);
}

export function hasActiveTasks(tasks: DownloadTask[]): boolean {
  return tasks.some(isActiveTask);
}

/**
 * Pure demo-queue state machine used strictly in browser preview / unit tests:
 * tagging → done, running → tagging/done, queued → running.
 */
export function advanceDemoTasks(tasks: DownloadTask[], now = Date.now()): DownloadTask[] {
  let changed = false;
  const next = tasks.map((task) => {
    if (task.state === "tagging") {
      changed = true;
      return {
        ...task,
        state: "done" as const,
        progress: 1,
        bytes: task.total_bytes,
        local_priority: true,
        path: `C:\\Users\\Furina\\Music\\FurinaNCM\\${task.title.replace(/[\\/:*?"<>|]/g, "_")}.flac`,
        updated_at: now,
      };
    }
    if (task.state === "running") {
      changed = true;
      const progress = Math.min(1, task.progress + 0.09);
      if (progress >= 0.96) {
        return {
          ...task,
          state: "tagging" as const,
          progress: 0.98,
          bytes: task.total_bytes,
          updated_at: now,
        };
      }
      return {
        ...task,
        progress,
        bytes: Math.round(task.total_bytes * progress),
        updated_at: now,
      };
    }
    return task;
  });

  const busy = next.some((t) => t.state === "running" || t.state === "tagging");
  if (!busy) {
    const queuedIndex = next.findIndex((t) => t.state === "queued");
    if (queuedIndex >= 0) {
      changed = true;
      const queued = next[queuedIndex]!;
      next[queuedIndex] = {
        ...queued,
        state: "running",
        progress: 0.03,
        bytes: Math.round(queued.total_bytes * 0.03),
        updated_at: now,
      };
    }
  }
  return changed ? next : tasks;
}

function demoTaskFromTrack(track: Track, qualityLabel: string, level: QualityLevel, now: number): DownloadTask {
  const total = estimateTrackBytes(track.duration_ms, level);
  return {
    track_id: track.id,
    title: track.title,
    artist: track.artist,
    album: track.album,
    cover_url: track.cover_url ?? "/assets/default_cover.webp",
    quality: qualityLabel,
    state: "queued",
    progress: 0,
    bytes: 0,
    total_bytes: total,
    path: "",
    error: null,
    local_priority: false,
    updated_at: now,
  };
}

let demoTimer: ReturnType<typeof setInterval> | null = null;
let tauriPollTimer: ReturnType<typeof setInterval> | null = null;

function stopDemoTimer(): void {
  if (demoTimer !== null) {
    clearInterval(demoTimer);
    demoTimer = null;
  }
}

function ensureDemoTimer(): void {
  if (typeof window === "undefined") return;
  if (demoTimer !== null) return;
  demoTimer = setInterval(() => {
    useDownloadsStore.getState().tickDemo();
  }, 700);
}

function syncDemoTimer(tasks: DownloadTask[]): void {
  if (hasActiveTasks(tasks)) ensureDemoTimer();
  else stopDemoTimer();
}

function stopTauriPoll(): void {
  if (tauriPollTimer !== null) {
    clearInterval(tauriPollTimer);
    tauriPollTimer = null;
  }
}

function syncTauriPoll(tasks: DownloadTask[]): void {
  if (typeof window === "undefined") return;
  if (!hasActiveTasks(tasks)) {
    stopTauriPoll();
    return;
  }
  if (tauriPollTimer !== null) return;
  tauriPollTimer = setInterval(() => {
    void invoke<DownloadTask[]>("download_list")
      .then((next) => {
        useDownloadsStore.setState({ tasks: next, error: null });
        if (!hasActiveTasks(next)) stopTauriPoll();
      })
      .catch(() => {
        // ignore transient poll error
      });
  }, 1100);
}

export const useDownloadsStore = create<DownloadsState>((set, get) => ({
  tasks: [],
  hydrated: false,
  error: null,
  ncmConverting: false,
  ncmResult: null,
  ncmNotice: null,

  hydrate: async () => {
    if (isTauri()) {
      stopDemoTimer();
      try {
        const tasks = await invoke<DownloadTask[]>("download_list");
        set({ tasks, hydrated: true, error: null });
        syncTauriPoll(tasks);
      } catch (err) {
        set({ hydrated: true, error: typeof err === "string" ? err : "无法读取下载队列" });
      }
      return;
    }
    const demo = createDemoDownloads();
    if (typeof window !== "undefined" && new URLSearchParams(window.location.search).get("demoLocal") === "1") {
      // Headless visual-check fixture: one local-scan row + two duplicate groups for the dedupe modal.
      const base = demo.find((t) => t.track_id === 2) ?? demo[0]!;
      const now = Date.now();
      demo.push(
        {
          ...base,
          track_id: 9100000001,
          title: "La Vaguelette（轻涟）",
          artist: "HOYO-MiX / Cécilia Cara",
          album: "Fontaine OST",
          quality: "无损 FLAC",
          path: "D:\\Music\\Fontaine Collection\\La Vaguelette.flac",
          bytes: 31_457_280,
          total_bytes: 31_457_280,
          origin: "local_scan",
          updated_at: now - 600000,
        },
        {
          ...base,
          track_id: 9100000002,
          title: "La Vaguelette（轻涟）",
          artist: "HOYO-MiX / Cécilia Cara",
          album: "Fontaine OST",
          quality: "极高",
          path: "C:\\Users\\Furina\\Music\\FurinaNCM\\La_Vaguelette.mp3",
          bytes: 8_912_896,
          total_bytes: 8_912_896,
          updated_at: now - 540000,
        },
        {
          ...base,
          track_id: 9100000003,
          title: "Rondeau des fleurs et des rapières（花与剑的轮舞 · 现场版）",
          artist: "HOYO-MiX",
          album: "Fontaine",
          quality: "极高",
          path: "D:\\Music\\Fontaine Collection\\Rondeau_Live.ogg",
          bytes: 9_502_720,
          total_bytes: 9_502_720,
          origin: "local_scan",
          updated_at: now - 480000,
        }
      );
    }
    if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      // Headless visual/regression fixture: seed a large offline library so the
      // virtualized list + filter + double-click path is exercised for real.
      const bulk = Number(params.get("demoOffline") ?? "0");
      if (Number.isInteger(bulk) && bulk > 0 && bulk <= 500) {
        const seed = demo.find((t) => t.track_id === 2) ?? demo[0]!;
        const now = Date.now();
        for (let i = 1; i <= bulk; i += 1) {
          const tag = String(i).padStart(3, "0");
          const title = i === 73 ? "离线压测曲目 073 · aria" : `离线压测曲目 ${tag}`;
          demo.push({
            ...seed,
            track_id: 920_000_000 + i,
            title,
            artist: "晨露工坊测试乐团",
            album: "虚拟化回归集",
            path: `C:\\Users\\Furina\\Music\\FurinaNCM\\offline-bulk\\${tag}.flac`,
            origin: "download",
            local_priority: true,
            updated_at: now - i * 1000,
          });
        }
      }
    }
    set({ tasks: demo, hydrated: true, error: null });
    syncDemoTimer(demo);
  },

  enqueue: async (tracks, quality) => {
    if (tracks.length === 0) return;
    if (isTauri()) {
      try {
        const tasks = await invoke<DownloadTask[]>("download_enqueue", {
          tracks,
          quality: quality ?? null,
        });
        set({ tasks, error: null });
        syncTauriPoll(tasks);
      } catch (err) {
        set({ error: typeof err === "string" ? err : "加入下载队列失败" });
      }
      return;
    }
    const label = quality ? QUALITY_LABEL[quality] : undefined;
    const now = Date.now();
    set((s) => {
      const seen = new Set(
        s.tasks.filter((t) => t.state !== "cancelled" && t.state !== "failed").map((t) => t.track_id)
      );
      const fresh: DownloadTask[] = [];
      for (const t of tracks) {
        if (seen.has(t.id)) continue;
        seen.add(t.id);
        fresh.push(demoTaskFromTrack(t, label ?? t.quality_label, quality ?? "hires", now));
      }
      const tasks = [...s.tasks, ...fresh];
      syncDemoTimer(tasks);
      return { tasks, error: null };
    });
  },

  cancel: async (trackId) => {
    if (isTauri()) {
      try {
        const tasks = await invoke<DownloadTask[]>("download_cancel", { trackId });
        set({ tasks, error: null });
        syncTauriPoll(tasks);
      } catch (err) {
        set({ error: typeof err === "string" ? err : "取消失败" });
      }
      return;
    }
    set((s) => ({
      tasks: s.tasks.map((t) =>
        t.track_id === trackId && (t.state === "queued" || t.state === "running" || t.state === "tagging")
          ? { ...t, state: "cancelled", updated_at: Date.now() }
          : t
      ),
    }));
  },

  retry: async (trackId) => {
    if (isTauri()) {
      try {
        const tasks = await invoke<DownloadTask[]>("download_retry", { trackId });
        set({ tasks, error: null });
        syncTauriPoll(tasks);
      } catch (err) {
        set({ error: typeof err === "string" ? err : "重试失败" });
      }
      return;
    }
    const tasks = get().tasks.map((t) =>
      t.track_id === trackId && (t.state === "failed" || t.state === "cancelled")
        ? { ...t, state: "queued" as const, progress: 0, bytes: 0, error: null, updated_at: Date.now() }
        : t
    );
    set({ tasks });
    syncDemoTimer(tasks);
  },

  remove: async (trackId) => {
    if (isTauri()) {
      try {
        const tasks = await invoke<DownloadTask[]>("download_remove", { trackId });
        set({ tasks, error: null });
        syncTauriPoll(tasks);
      } catch (err) {
        set({ error: typeof err === "string" ? err : "删除失败" });
      }
      return;
    }
    const tasks = get().tasks.filter((t) => t.track_id !== trackId);
    set({ tasks });
    syncDemoTimer(tasks);
  },

  convertNcm: async () => {
    if (get().ncmConverting) return;
    if (!isTauri()) {
      set({ ncmResult: null, ncmNotice: NCM_DEMO_NOTICE });
      return;
    }
    let paths: string[];
    try {
      paths = await invoke<string[]>("ncm_pick_files");
    } catch (err) {
      set({ ncmNotice: `打开 .ncm 文件选择器失败：${errorText(err, "未知错误")}` });
      return;
    }
    if (!Array.isArray(paths) || paths.length === 0) return;
    set({ ncmConverting: true, ncmResult: null, ncmNotice: "正在解密并转换 .ncm 文件…" });
    try {
      const result = await invoke<NcmBatchOutcome>("ncm_convert_files", { paths });
      let tasks = get().tasks;
      try {
        tasks = await invoke<DownloadTask[]>("download_list");
      } catch {
        // Keep the previous list if the refresh fails; conversion result is still reported.
      }
      set({
        tasks,
        hydrated: true,
        ncmConverting: false,
        ncmResult: result,
        ncmNotice: formatNcmNotice(result),
      });
      syncTauriPoll(tasks);
    } catch (err) {
      set({
        ncmConverting: false,
        ncmNotice: `NCM 转换失败：${errorText(err, "未知错误")}`,
      });
    }
  },

  clearNcmNotice: () => set({ ncmNotice: null, ncmResult: null }),

  tickDemo: () => {
    if (isTauri()) return;
    const current = get().tasks;
    const next = advanceDemoTasks(current);
    if (next === current) {
      if (!hasActiveTasks(current)) stopDemoTimer();
      return;
    }
    set({ tasks: next });
    if (!hasActiveTasks(next)) stopDemoTimer();
  },

  resetDemo: () => {
    stopDemoTimer();
    stopTauriPoll();
    set({
      tasks: [],
      hydrated: false,
      error: null,
      ncmConverting: false,
      ncmResult: null,
      ncmNotice: null,
    });
  },
}));

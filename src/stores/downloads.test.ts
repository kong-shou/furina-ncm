import { beforeEach, describe, expect, it } from "vitest";
import { DEMO_TRACKS } from "../lib/demo";
import { createDemoDownloads } from "../lib/demoM2";
import type { DownloadTask } from "../lib/models";
import { advanceDemoTasks, hasActiveTasks, useDownloadsStore } from "./downloads";

const initialDownloadsState = useDownloadsStore.getState();

function makeTask(overrides: Partial<DownloadTask> = {}): DownloadTask {
  return {
    track_id: 99,
    title: "Test Song",
    artist: "Tester",
    album: "Album",
    cover_url: "",
    quality: "无损 FLAC",
    state: "queued",
    progress: 0,
    bytes: 0,
    total_bytes: 1000,
    path: "",
    error: null,
    local_priority: false,
    updated_at: 0,
    ...overrides,
  };
}

describe("download queue · 状态机（纯函数）", () => {
  it("only one task runs at a time and finishes through tagging → done", () => {
    let tasks: DownloadTask[] = [
      makeTask({ track_id: 1 }),
      makeTask({ track_id: 2 }),
    ];
    const seenStates: string[] = [];
    let secondStarted = false;
    let firstDoneBeforeSecond = true;
    for (let i = 0; i < 80 && hasActiveTasks(tasks); i += 1) {
      tasks = advanceDemoTasks(tasks, 1000 + i);
      expect(tasks.filter((t) => t.state === "running").length).toBeLessThanOrEqual(1);
      seenStates.push(...tasks.map((t) => t.state));
      const t1 = tasks.find((t) => t.track_id === 1)!;
      const t2 = tasks.find((t) => t.track_id === 2)!;
      if (t2.state !== "queued") {
        secondStarted = true;
        if (t1.state !== "done") firstDoneBeforeSecond = false;
      }
    }
    expect(tasks.every((t) => t.state === "done")).toBe(true);
    const first = tasks.find((t) => t.track_id === 1)!;
    expect(first.progress).toBe(1);
    expect(first.bytes).toBe(first.total_bytes);
    expect(first.local_priority).toBe(true);
    expect(first.path).toContain("Test Song");
    expect(first.path.endsWith(".flac")).toBe(true);
    expect(seenStates).toContain("tagging");
    // Serial queue: the second task only starts after the first one is done.
    expect(secondStarted).toBe(true);
    expect(firstDoneBeforeSecond).toBe(true);
  });

  it("moves running → tagging when progress nears completion", () => {
    const running = makeTask({ state: "running", progress: 0.92 });
    const next = advanceDemoTasks([running], 5);
    expect(next[0]!.state).toBe("tagging");
    const done = advanceDemoTasks(next, 6);
    expect(done[0]!.state).toBe("done");
    expect(done[0]!.local_priority).toBe(true);
    expect(done[0]!.updated_at).toBe(6);
  });

  it("leaves failed / cancelled tasks untouched and reports no active work", () => {
    const failed = makeTask({ state: "failed", error: "timeout" });
    const cancelled = makeTask({ track_id: 2, state: "cancelled" });
    const same = advanceDemoTasks([failed, cancelled], 10);
    expect(same).toHaveLength(2);
    expect(same[0]!.state).toBe("failed");
    expect(hasActiveTasks(same)).toBe(false);
  });
});

describe("download store · 演示模式交互", () => {
  beforeEach(() => {
    useDownloadsStore.setState({ ...initialDownloadsState });
  });

  it("hydrate loads the demo queue with sorted active + local-priority tasks", async () => {
    await useDownloadsStore.getState().hydrate();
    const { tasks, hydrated } = useDownloadsStore.getState();
    expect(hydrated).toBe(true);
    expect(tasks).toHaveLength(createDemoDownloads().length);
    expect(tasks.filter((t) => t.state === "done").every((t) => t.local_priority)).toBe(true);
    expect(tasks.some((t) => t.state === "running")).toBe(true);
  });

  it("enqueue adds queued tasks and deduplicates tracks already in the queue", async () => {
    await useDownloadsStore.getState().hydrate();
    const before = useDownloadsStore.getState().tasks.length;
    // id 2 is already downloaded; id 6 is fresh
    const doneTrack = DEMO_TRACKS.find((t) => t.id === 2)!;
    const freshTrack = DEMO_TRACKS.find((t) => t.id === 6)!;
    await useDownloadsStore.getState().enqueue([doneTrack, freshTrack, freshTrack], "lossless");
    const tasks = useDownloadsStore.getState().tasks;
    expect(tasks).toHaveLength(before + 1);
    const fresh = tasks.find((t) => t.track_id === freshTrack.id)!;
    expect(fresh.state).toBe("queued");
    expect(fresh.quality).toBe("无损 FLAC");
    expect(fresh.total_bytes).toBeGreaterThan(0);
  });

  it("cancel / retry / remove drive the task through its lifecycle", async () => {
    await useDownloadsStore.getState().hydrate();
    const running = useDownloadsStore.getState().tasks.find((t) => t.state === "running")!;
    await useDownloadsStore.getState().cancel(running.track_id);
    expect(useDownloadsStore.getState().tasks.find((t) => t.track_id === running.track_id)?.state).toBe(
      "cancelled"
    );

    await useDownloadsStore.getState().retry(running.track_id);
    expect(useDownloadsStore.getState().tasks.find((t) => t.track_id === running.track_id)?.state).toBe(
      "queued"
    );

    // Tick until that track completes.
    for (let i = 0; i < 120; i += 1) {
      useDownloadsStore.getState().tickDemo();
      const task = useDownloadsStore.getState().tasks.find((t) => t.track_id === running.track_id);
      if (task?.state === "done") break;
      if (task?.state === "failed" || task?.state === "cancelled") break;
    }
    const finished = useDownloadsStore.getState().tasks.find((t) => t.track_id === running.track_id)!;
    expect(finished.state).toBe("done");
    expect(finished.local_priority).toBe(true);

    await useDownloadsStore.getState().remove(running.track_id);
    expect(
      useDownloadsStore.getState().tasks.some((t) => t.track_id === running.track_id)
    ).toBe(false);
  });

  it("retries a failed demo task back to queued", async () => {
    await useDownloadsStore.getState().hydrate();
    const failed = useDownloadsStore.getState().tasks.find((t) => t.state === "failed")!;
    await useDownloadsStore.getState().retry(failed.track_id);
    const retried = useDownloadsStore.getState().tasks.find((t) => t.track_id === failed.track_id)!;
    expect(retried.state).toBe("queued");
    expect(retried.error).toBeNull();
    expect(retried.progress).toBe(0);
  });
});
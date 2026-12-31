/**
 * Consolidated single-loop `requestAnimationFrame` scheduler for playback visuals.
 *
 * - Merges independent rAF loops (CoverSpectrumRing, PlayerBarSpectrum,
 *   PlayerBarWave, BeatRipple, PlayerBar progress, LyricPanel sweep/vinyl,
 *   PlayingBars, FurinaChibiDock) into one shared scheduler.
 * - Supports per-task FPS caps (e.g. 30–45fps for spectrum, 24fps for wave ribbons,
 *   20fps for progress bar, 15–18fps for bars/chibi/vinyl/LRC) and uses a coarse
 *   `setTimeout` sleep whenever the earliest active task is more than 8ms away,
 *   eliminating 240Hz empty rAF wakeups on high-refresh monitors.
 * - Automatically cancels both timer and rAF handles when all tasks go dormant
 *   (paused + settled, hidden, or calm) for strictly 0 idle overhead.
 */

export interface RafTaskOptions {
  /** Maximum execution rate in frames per second (default: 60). */
  maxFps?: number;
}

export interface RafTaskHandle {
  /** Wake this task so it executes on the next animation frame immediately. */
  wake: () => void;
  /** Dynamically adjust the task's FPS cap (e.g. 45fps for vivid vs 30fps default). */
  setMaxFps: (fps: number) => void;
  /** Unregister this task and stop the shared loop if no active tasks remain. */
  dispose: () => void;
}

interface InternalTask {
  cb: (now: number) => boolean;
  active: boolean;
  lastRunMs: number;
  minIntervalMs: number;
}

const FRAME_TOLERANCE_MS = 2.5;
/** Coalesce nearby active tasks into the current frame batch so unaligned phases never stagger rAF wakes. */
const COALESCE_WINDOW_MS = 5.5;
/** Switch to coarse setTimeout sleep when earliest active task is > 8ms away. */
const COARSE_WAIT_THRESHOLD_MS = 8;
/** Wake slightly before due time so the following rAF aligns cleanly with vsync without bouncing. */
const COARSE_WAKE_LEAD_MS = 2;

const tasks = new Set<InternalTask>();
let rafId = 0;
let timerId: ReturnType<typeof setTimeout> | null = null;
let globalMaxFps: number | null = null;
let globalMinIntervalMs = 0;

function fpsToIntervalMs(fps: number | undefined): number {
  if (typeof fps !== "number" || !Number.isFinite(fps) || fps <= 0) {
    return 1000 / 60;
  }
  return 1000 / Math.min(120, Math.max(1, fps));
}

function effectiveIntervalMs(task: InternalTask): number {
  return globalMinIntervalMs > 0
    ? Math.max(task.minIntervalMs, globalMinIntervalMs)
    : task.minIntervalMs;
}

function cancelScheduled(): void {
  if (rafId !== 0) {
    if (typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
    }
    rafId = 0;
  }
  if (timerId !== null) {
    clearTimeout(timerId);
    timerId = null;
  }
}

function stopLoopIfIdle(): void {
  for (const task of tasks) {
    if (task.active) return;
  }
  cancelScheduled();
}

function scheduleImmediateRaf(): void {
  if (timerId !== null) {
    clearTimeout(timerId);
    timerId = null;
  }
  if (rafId !== 0) return;
  if (typeof requestAnimationFrame !== "function") return;
  rafId = requestAnimationFrame(tick);
}

function scheduleNext(now: number, earliestDueMs: number): void {
  if (rafId !== 0 || timerId !== null) return;
  if (typeof requestAnimationFrame !== "function") return;

  const remainingMs = earliestDueMs - now;
  if (remainingMs > COARSE_WAIT_THRESHOLD_MS && typeof setTimeout === "function") {
    const delayMs = Math.max(1, Math.floor(remainingMs - COARSE_WAKE_LEAD_MS));
    timerId = setTimeout(() => {
      timerId = null;
      let anyActive = false;
      for (const task of tasks) {
        if (task.active) {
          anyActive = true;
          break;
        }
      }
      if (anyActive && rafId === 0 && typeof requestAnimationFrame === "function") {
        rafId = requestAnimationFrame(tick);
      }
    }, delayMs);
    return;
  }

  rafId = requestAnimationFrame(tick);
}

function tick(now: number): void {
  rafId = 0;
  let earliestDueMs = Infinity;
  let ranAny = false;

  // Snapshot iteration safety: tasks may dispose themselves inside callbacks.
  for (const task of Array.from(tasks)) {
    if (!task.active || !tasks.has(task)) continue;

    const intervalMs = effectiveIntervalMs(task);
    const tolerance = ranAny ? COALESCE_WINDOW_MS : FRAME_TOLERANCE_MS;
    if (
      task.lastRunMs > 0 &&
      now - task.lastRunMs < intervalMs - tolerance
    ) {
      const due = task.lastRunMs + intervalMs;
      if (due < earliestDueMs) earliestDueMs = due;
      continue;
    }

    ranAny = true;
    task.lastRunMs = now;
    let keepGoing = false;
    try {
      keepGoing = Boolean(task.cb(now));
    } catch {
      keepGoing = false;
    }

    if (keepGoing && tasks.has(task)) {
      const nextIntervalMs = effectiveIntervalMs(task);
      const due = task.lastRunMs === 0 ? now : task.lastRunMs + nextIntervalMs;
      if (due < earliestDueMs) earliestDueMs = due;
    } else {
      task.active = false;
      task.lastRunMs = 0;
    }
  }

  if (Number.isFinite(earliestDueMs)) {
    scheduleNext(now, earliestDueMs);
  }
}

export function registerRafTask(
  callback: (now: number) => boolean,
  options?: RafTaskOptions
): RafTaskHandle {
  const task: InternalTask = {
    cb: callback,
    active: false,
    lastRunMs: 0,
    minIntervalMs: fpsToIntervalMs(options?.maxFps),
  };
  tasks.add(task);

  return {
    wake() {
      if (!tasks.has(task)) return;
      task.active = true;
      task.lastRunMs = 0;
      scheduleImmediateRaf();
    },
    setMaxFps(fps: number) {
      const nextInterval = fpsToIntervalMs(fps);
      if (Math.abs(nextInterval - task.minIntervalMs) < 0.01) return;
      task.minIntervalMs = nextInterval;
      // If speeding up while a coarse sleep timer is armed, wake to re-evaluate sooner.
      if (task.active && timerId !== null) {
        scheduleImmediateRaf();
      }
    },
    dispose() {
      task.active = false;
      tasks.delete(task);
      stopLoopIfIdle();
    },
  };
}

/**
 * Set or clear a global maximum FPS cap across all registered and future tasks.
 * Passing `null` (or a non-positive value) restores each task's own configured interval.
 */
export function setGlobalMaxFps(fps: number | null): void {
  const nextFps =
    typeof fps === "number" && Number.isFinite(fps) && fps > 0
      ? Math.min(120, Math.max(1, fps))
      : null;
  const nextInterval = nextFps !== null ? 1000 / nextFps : 0;
  if (globalMaxFps === nextFps && Math.abs(globalMinIntervalMs - nextInterval) < 0.01) {
    return;
  }
  const speedingUp =
    globalMinIntervalMs > 0 && (nextInterval === 0 || nextInterval < globalMinIntervalMs);
  globalMaxFps = nextFps;
  globalMinIntervalMs = nextInterval;

  if (speedingUp && timerId !== null) {
    for (const task of tasks) {
      if (task.active) {
        scheduleImmediateRaf();
        break;
      }
    }
  }
}

/** Read the currently active global maximum FPS cap (`null` when uncapped). */
export function getGlobalMaxFps(): number | null {
  return globalMaxFps;
}

/** Diagnostic / test helper: number of currently active tasks. */
export function getActiveRafTaskCount(): number {
  let n = 0;
  for (const task of tasks) {
    if (task.active) n += 1;
  }
  return n;
}

/** Diagnostic / test helper: whether the scheduler has either a rAF or coarse timer armed. */
export function isRafLoopRunning(): boolean {
  return rafId !== 0 || timerId !== null;
}

/** Diagnostic / test helper: whether a native requestAnimationFrame is currently armed. */
export function isRafFramePending(): boolean {
  return rafId !== 0;
}

/** Diagnostic / test helper: whether the scheduler is currently in coarse setTimeout sleep. */
export function isCoarseTimerPending(): boolean {
  return timerId !== null;
}

/** Test helper: tear down any dangling tasks and reset global FPS cap between test cases. */
export function resetRafSchedulerForTest(): void {
  tasks.clear();
  cancelScheduled();
  globalMaxFps = null;
  globalMinIntervalMs = 0;
}

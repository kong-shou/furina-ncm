import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getActiveRafTaskCount,
  getGlobalMaxFps,
  isCoarseTimerPending,
  isRafFramePending,
  isRafLoopRunning,
  registerRafTask,
  resetRafSchedulerForTest,
  setGlobalMaxFps,
} from "./rafScheduler";
import { prefersReducedMotion, resetReducedMotionCache } from "./spectrumCanvas";
import { isDarkTheme, resetCoverPaletteCache, syncDarkThemeCache } from "./coverPalette";

describe("rafScheduler", () => {
  let queue: Map<number, FrameRequestCallback>;
  let nextId: number;
  let rafCalls: number;

  beforeEach(() => {
    vi.useFakeTimers();
    queue = new Map();
    nextId = 1;
    rafCalls = 0;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafCalls += 1;
      const id = nextId++;
      queue.set(id, cb);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      queue.delete(id);
    });
  });

  afterEach(() => {
    resetRafSchedulerForTest();
    resetReducedMotionCache();
    resetCoverPaletteCache();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const flushFrame = (ts: number) => {
    const entries = Array.from(queue.entries());
    queue.clear();
    for (const [, cb] of entries) cb(ts);
  };

  it("consolidates multiple tasks into a single loop and stops both rAF and coarse timer when dormant", () => {
    let keepA = true;
    let keepB = true;
    const callsA: number[] = [];
    const callsB: number[] = [];

    const a = registerRafTask((now) => {
      callsA.push(now);
      return keepA;
    }, { maxFps: 60 });
    const b = registerRafTask((now) => {
      callsB.push(now);
      return keepB;
    }, { maxFps: 60 });

    a.wake();
    b.wake();
    expect(queue.size).toBe(1);
    expect(isRafLoopRunning()).toBe(true);
    expect(getActiveRafTaskCount()).toBe(2);

    flushFrame(1000);
    expect(callsA).toEqual([1000]);
    expect(callsB).toEqual([1000]);
    // Next due is ~16.67ms (> 8ms), so coarse setTimeout sleeps instead of spinning rAF.
    expect(isCoarseTimerPending()).toBe(true);
    expect(isRafFramePending()).toBe(false);

    vi.advanceTimersByTime(15);
    expect(isRafFramePending()).toBe(true);

    keepA = false;
    keepB = false;
    flushFrame(1020);
    expect(getActiveRafTaskCount()).toBe(0);
    expect(isRafLoopRunning()).toBe(false);
    expect(isCoarseTimerPending()).toBe(false);
    expect(queue.size).toBe(0);

    a.dispose();
    b.dispose();
  });

  it("uses coarse setTimeout sleep to eliminate 240Hz empty rAF wakeups and cancels timer on wake()", () => {
    const ran20: number[] = [];
    const t20 = registerRafTask((now) => {
      ran20.push(now);
      return true;
    }, { maxFps: 20 });

    t20.wake();
    expect(isRafFramePending()).toBe(true);
    flushFrame(1000);
    expect(ran20).toEqual([1000]);
    expect(rafCalls).toBe(1);
    // 50ms interval -> sleeps via setTimeout without scheduling rAF
    expect(isCoarseTimerPending()).toBe(true);
    expect(isRafFramePending()).toBe(false);

    // During 40ms of sleep, ZERO extra rAF callbacks are registered
    vi.advanceTimersByTime(40);
    expect(rafCalls).toBe(1);
    expect(isRafFramePending()).toBe(false);

    // Crossing lead threshold (~46ms) arms a single rAF to land on vsync
    vi.advanceTimersByTime(10);
    expect(isRafFramePending()).toBe(true);
    expect(rafCalls).toBe(2);
    flushFrame(1050);
    expect(ran20).toEqual([1000, 1050]);

    // Immediate wake() cancels the pending coarse timer and arms rAF right away
    expect(isCoarseTimerPending()).toBe(true);
    t20.wake();
    expect(isCoarseTimerPending()).toBe(false);
    expect(isRafFramePending()).toBe(true);

    t20.dispose();
    expect(isRafLoopRunning()).toBe(false);
  });

  it("throttles 240Hz frames accurately across mixed 30fps and 20fps tasks with minimal rAF wakes", () => {
    const ran30: number[] = [];
    const ran20: number[] = [];

    const t30 = registerRafTask((now) => {
      ran30.push(now);
      return true;
    }, { maxFps: 30 });
    const t20 = registerRafTask((now) => {
      ran20.push(now);
      return true;
    }, { maxFps: 20 });

    t30.wake();
    t20.wake();

    // Simulate 200ms at 240Hz (~4.167ms/frame = 48 display vsyncs)
    let ts = 1000;
    for (let i = 0; i < 48; i += 1) {
      if (queue.size > 0) {
        flushFrame(ts);
      }
      vi.advanceTimersByTime(4.167);
      ts += 4.167;
    }

    expect(ran30.length).toBeGreaterThanOrEqual(5);
    expect(ran30.length).toBeLessThanOrEqual(7);
    expect(ran20.length).toBeGreaterThanOrEqual(3);
    expect(ran20.length).toBeLessThanOrEqual(5);
    // Coarse sleep keeps native rAF wakes far below the 48 display frames
    expect(rafCalls).toBeLessThan(20);

    t30.dispose();
    t20.dispose();
  });

  it("caps existing and newly registered tasks via setGlobalMaxFps(30) and restores original intervals on null", () => {
    expect(getGlobalMaxFps()).toBeNull();

    const ranExisting: number[] = [];
    const ranNew: number[] = [];
    const ranSlow: number[] = [];

    const existing60 = registerRafTask((now) => {
      ranExisting.push(now);
      return true;
    }, { maxFps: 60 });
    const slow15 = registerRafTask((now) => {
      ranSlow.push(now);
      return true;
    }, { maxFps: 15 });

    setGlobalMaxFps(30);
    expect(getGlobalMaxFps()).toBe(30);

    const newly45 = registerRafTask((now) => {
      ranNew.push(now);
      return true;
    }, { maxFps: 45 });

    existing60.wake();
    newly45.wake();
    slow15.wake();

    // First frame executes all 3, then coarse sleep aligns to 30fps (~33.33ms, NOT 16.67ms)
    flushFrame(1000);
    expect(ranExisting).toEqual([1000]);
    expect(ranNew).toEqual([1000]);
    expect(ranSlow).toEqual([1000]);
    expect(isCoarseTimerPending()).toBe(true);
    expect(isRafFramePending()).toBe(false);

    // At +17ms (where 60fps would have fired), 30fps global cap keeps coarse timer asleep
    vi.advanceTimersByTime(17);
    expect(isRafFramePending()).toBe(false);

    // Simulate 200ms under 30fps global cap at 240Hz display refresh
    let ts = 1017;
    for (let i = 0; i < 48; i += 1) {
      if (queue.size > 0) flushFrame(ts);
      vi.advanceTimersByTime(4.167);
      ts += 4.167;
    }
    // Existing 60fps & new 45fps tasks are both capped at ~30fps (~6-7 frames in 217ms)
    expect(ranExisting.length).toBeGreaterThanOrEqual(6);
    expect(ranExisting.length).toBeLessThanOrEqual(8);
    expect(ranNew.length).toEqual(ranExisting.length);
    // Slower 15fps task stays at 15fps (~3-4 frames), never sped up
    expect(ranSlow.length).toBeGreaterThanOrEqual(3);
    expect(ranSlow.length).toBeLessThanOrEqual(5);

    // Lift global cap -> restores 60fps & 45fps intervals immediately
    const beforeLiftCount = ranExisting.length;
    setGlobalMaxFps(null);
    expect(getGlobalMaxFps()).toBeNull();
    // Cancels stale 30fps coarse sleep and schedules immediate rAF
    expect(isRafFramePending()).toBe(true);

    for (let i = 0; i < 48; i += 1) {
      if (queue.size > 0) flushFrame(ts);
      vi.advanceTimersByTime(4.167);
      ts += 4.167;
    }
    const afterLiftRuns = ranExisting.length - beforeLiftCount;
    // Uncapped 60fps runs ~11-13 times over 200ms (clearly higher than 30fps cap)
    expect(afterLiftRuns).toBeGreaterThanOrEqual(10);

    existing60.dispose();
    newly45.dispose();
    slow15.dispose();
  });
});

describe("cached prefersReducedMotion & isDarkTheme", () => {
  afterEach(() => {
    resetReducedMotionCache();
    resetCoverPaletteCache();
    vi.unstubAllGlobals();
  });

  it("caches window.matchMedia result and updates via single change listener", () => {
    const listeners: Array<(e: MediaQueryListEvent) => void> = [];
    const matchMediaSpy = vi.fn(() => ({
      matches: false,
      addEventListener: (_type: string, cb: (e: MediaQueryListEvent) => void) => {
        listeners.push(cb);
      },
      removeEventListener: vi.fn(),
    }));
    vi.stubGlobal("window", { matchMedia: matchMediaSpy });

    for (let i = 0; i < 50; i += 1) {
      expect(prefersReducedMotion()).toBe(false);
    }
    expect(matchMediaSpy).toHaveBeenCalledTimes(1);
    expect(listeners).toHaveLength(1);

    listeners[0]!({ matches: true } as MediaQueryListEvent);
    expect(prefersReducedMotion()).toBe(true);
    expect(matchMediaSpy).toHaveBeenCalledTimes(1);
  });

  it("synchronously reflects dark theme cache updates", () => {
    vi.stubGlobal("document", {
      documentElement: { dataset: { theme: "shallows" } },
    });
    expect(isDarkTheme()).toBe(false);
    syncDarkThemeCache(true);
    expect(isDarkTheme()).toBe(true);
    syncDarkThemeCache(false);
    expect(isDarkTheme()).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import {
  clampStaggerIndex,
  computeIndicatorMetrics,
  computeNavDirection,
  DEFAULT_NAV_ORDER,
  MOTION_DURATIONS,
  resolveExitDurationMs,
} from "./motion";
import { nextPresenceTransition } from "../hooks/useAnimatedPresence";

describe("Phase 24 motion primitives", () => {
  describe("computeNavDirection", () => {
    it("respects explicit history back / forward traversal first", () => {
      expect(computeNavDirection("daily", "settings", { historyDelta: -1 })).toBe("back");
      expect(computeNavDirection("settings", "daily", { historyDelta: 1 })).toBe("forward");
    });

    it("drills forward into artist and returns back out of artist", () => {
      expect(computeNavDirection("daily", "artist")).toBe("forward");
      expect(computeNavDirection("search", "artist")).toBe("forward");
      expect(computeNavDirection("artist", "daily")).toBe("back");
      expect(computeNavDirection("artist", "following")).toBe("back");
    });

    it("derives vertical up/down direction from sidebar order", () => {
      expect(computeNavDirection("daily", "playlists")).toBe("down");
      expect(computeNavDirection("settings", "daily")).toBe("up");
      expect(
        computeNavDirection("history", "cloud", { order: DEFAULT_NAV_ORDER })
      ).toBe("down");
    });

    it("falls back to fade on identical or unknown routes", () => {
      expect(computeNavDirection("daily", "daily")).toBe("fade");
      expect(computeNavDirection("", "daily")).toBe("fade");
      expect(computeNavDirection("unknownA", "unknownB")).toBe("fade");
    });
  });

  describe("computeIndicatorMetrics", () => {
    it("guards against null, zero-rect, or collapsed layouts", () => {
      expect(computeIndicatorMetrics(null, { width: 200, height: 40 })).toEqual({
        x: 0,
        y: 0,
        width: 0,
        height: 0,
        visible: false,
      });
      expect(
        computeIndicatorMetrics(
          { left: 10, top: 0, width: 0, height: 32 },
          { width: 200, height: 40 }
        ).visible
      ).toBe(false);
      expect(
        computeIndicatorMetrics(
          { left: 10, top: 0, width: 80, height: 32 },
          { width: 0, height: 40 }
        ).visible
      ).toBe(false);
    });

    it("computes horizontal pill coordinates with symmetric inset", () => {
      expect(
        computeIndicatorMetrics(
          { left: 84.24, top: 3, width: 76.4, height: 28 },
          { width: 240, height: 34 },
          "horizontal",
          4
        )
      ).toEqual({
        x: 88.2,
        y: 3,
        width: 68.4,
        height: 28,
        visible: true,
      });
    });

    it("computes vertical sidebar bar coordinates with clamped inset", () => {
      expect(
        computeIndicatorMetrics(
          { left: 0, top: 44, width: 180, height: 36 },
          { width: 180, height: 400 },
          "vertical",
          7
        )
      ).toEqual({
        x: 0,
        y: 51,
        width: 180,
        height: 22,
        visible: true,
      });
    });
  });

  describe("resolveExitDurationMs", () => {
    it("short-circuits to 0ms under OS prefers-reduced-motion", () => {
      expect(resolveExitDurationMs(170, { osReduced: true, tier: "vivid" })).toBe(0);
      expect(resolveExitDurationMs(150, { osReduced: true, tier: "ripple" })).toBe(0);
    });

    it("caps exit duration tightly in calm tier and differentiates ripple/vivid", () => {
      expect(resolveExitDurationMs(165, { osReduced: false, tier: "calm" })).toBe(105);
      expect(resolveExitDurationMs(150, { osReduced: false, tier: "ripple" })).toBe(150);
      expect(resolveExitDurationMs(150, { osReduced: false, tier: "vivid" })).toBe(162);
      expect(MOTION_DURATIONS.drawerExitMs).toBeGreaterThan(MOTION_DURATIONS.modalExitMs);
      expect(MOTION_DURATIONS.popoverExitMs).toBeGreaterThan(125);
      expect(MOTION_DURATIONS.inlineExitMs).toBeGreaterThan(130);
    });
  });

  describe("nextPresenceTransition (useAnimatedPresence state machine)", () => {
    it("enters via entering -> open rAF when opening from unmounted", () => {
      const enter = nextPresenceTransition(true, false, MOTION_DURATIONS.modalExitMs);
      expect(enter).toEqual({
        mount: true,
        immediateState: "entering",
        scheduleOpenRaf: true,
        scheduleUnmountMs: null,
      });
    });

    it("opens immediately without entering flash when reduced motion sets exitMs = 0", () => {
      const enter = nextPresenceTransition(true, false, 0);
      expect(enter).toEqual({
        mount: true,
        immediateState: "open",
        scheduleOpenRaf: false,
        scheduleUnmountMs: null,
      });
    });

    it("transitions to closing and schedules unmount when closing", () => {
      const exit = nextPresenceTransition(false, true, MOTION_DURATIONS.popoverExitMs);
      expect(exit).toEqual({
        mount: true,
        immediateState: "closing",
        scheduleOpenRaf: false,
        scheduleUnmountMs: MOTION_DURATIONS.popoverExitMs,
      });
    });

    it("recovers cleanly when reopened mid-exit (rapid open -> close -> reopen)", () => {
      const reopen = nextPresenceTransition(true, true, MOTION_DURATIONS.modalExitMs);
      expect(reopen).toEqual({
        mount: true,
        immediateState: "open",
        scheduleOpenRaf: false,
        scheduleUnmountMs: null,
      });
    });

    it("unmounts immediately on close when exitMs === 0 (reduced motion or mutual switch)", () => {
      const instant = nextPresenceTransition(false, true, 0);
      expect(instant).toEqual({
        mount: false,
        immediateState: "closing",
        scheduleOpenRaf: false,
        scheduleUnmountMs: null,
      });
    });
  });

  describe("clampStaggerIndex", () => {
    it("caps stagger slots to prevent runaway list entrance delays", () => {
      expect(clampStaggerIndex(-2)).toBe(0);
      expect(clampStaggerIndex(2)).toBe(2);
      expect(clampStaggerIndex(18, 4)).toBe(4);
    });
  });
});

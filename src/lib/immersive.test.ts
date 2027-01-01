import { beforeEach, describe, expect, it } from "vitest";
import {
  IMMERSIVE_TIMINGS,
  computeCoverFlipDelta,
  computeOriginPointFromRect,
  computePlayerBarItemFlip,
  computeSeekPositionMs,
  computeTranslateOnlyFlip,
  computeVolumeFromPointerY,
  resolveEscapeAction,
  shouldHandleF11Event,
  shouldKeepBarChromeVisible,
  stepVolumeByWheel,
} from "./immersive";
import { useUiStore } from "../stores/ui";

describe("immersive · FLIP geometry helpers", () => {
  it("computes isotropic cover FLIP delta from bottom-left mini cover to immersive vinyl", () => {
    const mini = { left: 20, top: 736, width: 48, height: 48 };
    const big = { left: 160, top: 180, width: 320, height: 320 };
    const delta = computeCoverFlipDelta(mini, big);
    expect(delta).not.toBeNull();
    // Center of mini = (44, 760), center of big = (320, 340) -> dx = -276, dy = 420, scale = 0.15
    expect(delta?.dx).toBeCloseTo(-276, 1);
    expect(delta?.dy).toBeCloseTo(420, 1);
    expect(delta?.scale).toBeCloseTo(48 / 320, 4);
  });

  it("rejects zero-size or hidden rects safely", () => {
    expect(computeCoverFlipDelta({ left: 0, top: 0, width: 0, height: 48 }, { left: 10, top: 10, width: 200, height: 200 })).toBeNull();
    expect(computeTranslateOnlyFlip(null, { left: 10, top: 10, width: 200, height: 60 })).toBeNull();
  });

  it("clamps translate-only text/panel FLIP offsets without scaling", () => {
    const from = { left: 20, top: 740, width: 160, height: 40 };
    const to = { left: 180, top: 520, width: 360, height: 64 };
    const tr = computeTranslateOnlyFlip(from, to, 180);
    expect(tr).toEqual({ dx: -180, dy: 180 });
  });

  it("computes clamped radial clip-path origin point from PlayerBar mini cover or fallback", () => {
    const mini = { left: 18, top: 734, width: 48, height: 48 };
    expect(computeOriginPointFromRect(mini, 1280, 800)).toEqual({
      x: 42,
      y: 758,
    });
    // Fallback when anchor rect is unavailable (bottom-left PlayerBar mini cover corner)
    expect(computeOriginPointFromRect(null, 1280, 800)).toEqual({
      x: 42,
      y: 764,
    });
  });

  it("computes PlayerBar FLIP deltas with center alignment and right-edge alignment for tools", () => {
    // Centered progressRow expanding from 480px to 720px and moving down by 24px
    const dockedProgress = { left: 400, top: 760, width: 480, height: 22 };
    const immProgress = { left: 280, top: 784, width: 720, height: 22 };
    expect(computePlayerBarItemFlip(dockedProgress, immProgress, "center")).toEqual({
      dx: 0,
      dy: -24,
      fromWidth: 480,
      toWidth: 720,
    });

    // Right-aligned tools where hiding a left-side sibling shrinks width from 260 -> 210 while right edge stays near 1262 -> 1244
    const dockedTools = { left: 1002, top: 744, width: 260, height: 32 };
    const immTools = { left: 1034, top: 716, width: 210, height: 32 };
    expect(computePlayerBarItemFlip(dockedTools, immTools, "end")).toEqual({
      dx: 18,
      dy: 28,
      fromWidth: 260,
      toWidth: 210,
    });

    expect(computePlayerBarItemFlip(null, immTools, "end")).toBeNull();
  });
});

describe("immersive · F11 filtering & Esc single-consumption stack", () => {
  it("allows clean F11 and ignores repeat, IME composition, modifiers, and editable fields", () => {
    expect(shouldHandleF11Event({ key: "F11" })).toBe(true);
    expect(shouldHandleF11Event({ key: "F11", repeat: true })).toBe(false);
    expect(shouldHandleF11Event({ key: "F11", isComposing: true })).toBe(false);
    expect(shouldHandleF11Event({ key: "F11", keyCode: 229 })).toBe(false);
    expect(shouldHandleF11Event({ key: "F11", ctrlKey: true })).toBe(false);
    expect(shouldHandleF11Event({ key: "F11", target: { tagName: "INPUT" } as unknown as EventTarget })).toBe(false);
    expect(shouldHandleF11Event({ key: "F11", target: { tagName: "TEXTAREA" } as unknown as EventTarget })).toBe(false);
    expect(shouldHandleF11Event({ key: "F11", target: { isContentEditable: true } as unknown as EventTarget })).toBe(false);
    expect(shouldHandleF11Event({ key: "Escape" })).toBe(false);
  });

  it("enforces Esc priority: modal/popover > exit-fullscreen > collapse-immersive", () => {
    // 1) Top modal or popover open -> let modal/popover consume Esc
    expect(
      resolveEscapeAction({
        defaultPrevented: false,
        repeat: false,
        isComposing: false,
        hasTopModalOrPopover: true,
        isFullscreen: true,
        immersiveOpen: true,
      })
    ).toBe("noop");

    // Already consumed by a lower-level listener
    expect(
      resolveEscapeAction({
        defaultPrevented: true,
        repeat: false,
        isComposing: false,
        hasTopModalOrPopover: false,
        isFullscreen: true,
        immersiveOpen: true,
      })
    ).toBe("noop");

    // 2) Fullscreen active -> exit fullscreen only, keep immersive playing page open
    expect(
      resolveEscapeAction({
        defaultPrevented: false,
        repeat: false,
        isComposing: false,
        hasTopModalOrPopover: false,
        isFullscreen: true,
        immersiveOpen: true,
      })
    ).toBe("exit-fullscreen");

    // 3) Immersive open (not fullscreen) -> collapse playing page
    expect(
      resolveEscapeAction({
        defaultPrevented: false,
        repeat: false,
        isComposing: false,
        hasTopModalOrPopover: false,
        isFullscreen: false,
        immersiveOpen: true,
      })
    ).toBe("collapse-immersive");

    // 4) Docked -> noop
    expect(
      resolveEscapeAction({
        defaultPrevented: false,
        repeat: false,
        isComposing: false,
        hasTopModalOrPopover: false,
        isFullscreen: false,
        immersiveOpen: false,
      })
    ).toBe("noop");
  });
});

describe("immersive · PlayerBar auto-hide rules & UI store lifecycle", () => {
  beforeEach(() => {
    useUiStore.setState({
      immersiveOpen: false,
      immersivePhase: "docked",
      immersiveOrigin: "playerbar-cover",
      immersiveSnapshot: null,
      immersiveAnimating: false,
      isFullscreen: false,
      playerBarOverlayOpen: false,
      immersiveChromeHidden: false,
    });
  });

  it("keeps bar chrome visible when paused, hovered, seeking, popover open, or docked", () => {
    const activeIdle = {
      immersiveOpen: true,
      playing: true,
      hasPopoverOrModal: false,
      barHovered: false,
      isSeeking: false,
      inputFocusedInBar: false,
    };
    expect(shouldKeepBarChromeVisible(activeIdle)).toBe(false);
    expect(shouldKeepBarChromeVisible({ ...activeIdle, playing: false })).toBe(true);
    expect(shouldKeepBarChromeVisible({ ...activeIdle, barHovered: true })).toBe(true);
    expect(shouldKeepBarChromeVisible({ ...activeIdle, hasPopoverOrModal: true })).toBe(true);
    expect(shouldKeepBarChromeVisible({ ...activeIdle, isSeeking: true })).toBe(true);
    expect(shouldKeepBarChromeVisible({ ...activeIdle, inputFocusedInBar: true })).toBe(true);
    expect(shouldKeepBarChromeVisible({ ...activeIdle, immersiveOpen: false })).toBe(true);
    expect(IMMERSIVE_TIMINGS.idleAutoHideMs).toBe(2500);
    expect(IMMERSIVE_TIMINGS.totalEnterMs).toBeLessThanOrEqual(620);
  });

  it("transitions cleanly through docked -> entering -> open -> exiting -> docked", () => {
    const store = useUiStore.getState();
    store.openImmersive("playerbar-cover");
    let s = useUiStore.getState();
    expect(s.immersiveOpen).toBe(true);
    expect(s.immersivePhase).toBe("entering");
    expect(s.immersiveOrigin).toBe("playerbar-cover");
    expect(s.immersiveAnimating).toBe(true);

    s.finishImmersiveEnter();
    s = useUiStore.getState();
    expect(s.immersivePhase).toBe("open");
    expect(s.immersiveAnimating).toBe(false);

    s.setImmersiveChromeHidden(true);
    expect(useUiStore.getState().immersiveChromeHidden).toBe(true);

    s.beginCollapseImmersive();
    s = useUiStore.getState();
    expect(s.immersivePhase).toBe("exiting");
    expect(s.immersiveAnimating).toBe(true);
    expect(s.immersiveChromeHidden).toBe(false);

    s.finishImmersiveCollapse();
    s = useUiStore.getState();
    expect(s.immersiveOpen).toBe(false);
    expect(s.immersivePhase).toBe("docked");
    expect(s.immersiveAnimating).toBe(false);
    expect(s.immersiveSnapshot).toBeNull();
  });

  it("maps vertical volume slider pointer Y and mouse wheel deltas within [0, 1]", () => {
    // Top of track (clientY === trackTop) -> 1.0 (100%), bottom -> 0.0, midpoint -> 0.5
    expect(computeVolumeFromPointerY(100, 100, 112)).toBe(1);
    expect(computeVolumeFromPointerY(212, 100, 112)).toBe(0);
    expect(computeVolumeFromPointerY(156, 100, 112)).toBe(0.5);
    expect(computeVolumeFromPointerY(40, 100, 112)).toBe(1);
    expect(computeVolumeFromPointerY(320, 100, 112)).toBe(0);
    expect(computeVolumeFromPointerY(150, 100, 0)).toBe(0);

    // Wheel up (deltaY < 0) increases volume, wheel down (deltaY > 0) decreases volume
    expect(stepVolumeByWheel(0.5, -100)).toBe(0.54);
    expect(stepVolumeByWheel(0.5, 100)).toBe(0.46);
    expect(stepVolumeByWheel(0.98, -100)).toBe(1);
    expect(stepVolumeByWheel(0.02, 100)).toBe(0);
    expect(stepVolumeByWheel(0.6, 0)).toBe(0.6);
  });

  it("maps horizontal seek progress pointer X within clamped [0, durationMs]", () => {
    expect(computeSeekPositionMs(100, 100, 400, 200_000)).toBe(0);
    expect(computeSeekPositionMs(300, 100, 400, 200_000)).toBe(100_000);
    expect(computeSeekPositionMs(500, 100, 400, 200_000)).toBe(200_000);
    expect(computeSeekPositionMs(-40, 100, 400, 200_000)).toBe(0);
    expect(computeSeekPositionMs(999, 100, 400, 200_000)).toBe(200_000);
    expect(computeSeekPositionMs(200, 100, 0, 200_000)).toBe(0);
    expect(computeSeekPositionMs(200, 100, 400, 0)).toBe(0);
    expect(computeSeekPositionMs(Number.NaN, 100, 400, 200_000)).toBe(0);
  });
});

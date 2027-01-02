import { describe, expect, it } from "vitest";
import {
  clampSeekTarget,
  describeQueueShortcut,
  QUEUE_SHORTCUT_BINDINGS,
  resolveQueueShortcut,
  seekDeltaSeconds,
  type QueueShortcutAction,
  type ShortcutKeyEvent,
} from "./queueShortcuts";

function keystroke(
  key: string,
  mods: Partial<Omit<ShortcutKeyEvent, "key">> = {}
): ShortcutKeyEvent {
  return {
    key,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    ...mods,
  };
}

describe("resolveQueueShortcut", () => {
  it("maps bare arrows to ±5s", () => {
    expect(resolveQueueShortcut(keystroke("ArrowLeft"))).toBe("seek-back-5");
    expect(resolveQueueShortcut(keystroke("ArrowRight"))).toBe("seek-forward-5");
  });

  it("maps shifted arrows to ±30s", () => {
    expect(resolveQueueShortcut(keystroke("ArrowLeft", { shiftKey: true }))).toBe("seek-back-30");
    expect(resolveQueueShortcut(keystroke("ArrowRight", { shiftKey: true }))).toBe("seek-forward-30");
  });

  it("maps Alt+S to the stop-after-current toggle regardless of case", () => {
    expect(resolveQueueShortcut(keystroke("s", { altKey: true }))).toBe("toggle-stop-after-current");
    expect(resolveQueueShortcut(keystroke("S", { altKey: true }))).toBe("toggle-stop-after-current");
    expect(resolveQueueShortcut(keystroke(" S ", { altKey: true }))).toBe(
      "toggle-stop-after-current"
    );
  });

  it("accepts legacy / symbolic arrow key names", () => {
    expect(resolveQueueShortcut(keystroke("Left"))).toBe("seek-back-5");
    expect(resolveQueueShortcut(keystroke("Right"))).toBe("seek-forward-5");
    expect(resolveQueueShortcut(keystroke("←"))).toBe("seek-back-5");
    expect(resolveQueueShortcut(keystroke("→", { shiftKey: true }))).toBe("seek-forward-30");
    expect(resolveQueueShortcut(keystroke("arrowleft"))).toBe("seek-back-5");
  });

  it("refuses Ctrl / Meta combinations (system + global hotkeys win)", () => {
    expect(resolveQueueShortcut(keystroke("ArrowLeft", { ctrlKey: true }))).toBeNull();
    expect(resolveQueueShortcut(keystroke("ArrowRight", { ctrlKey: true }))).toBeNull();
    expect(resolveQueueShortcut(keystroke("ArrowRight", { metaKey: true }))).toBeNull();
    expect(resolveQueueShortcut(keystroke("s", { altKey: true, ctrlKey: true }))).toBeNull();
    expect(
      resolveQueueShortcut(keystroke("ArrowLeft", { ctrlKey: true, altKey: true }))
    ).toBeNull();
  });

  it("refuses Alt+arrows (browser back/forward territory)", () => {
    expect(resolveQueueShortcut(keystroke("ArrowLeft", { altKey: true }))).toBeNull();
    expect(resolveQueueShortcut(keystroke("ArrowRight", { altKey: true }))).toBeNull();
  });

  it("refuses Alt+Shift combos for the toggle", () => {
    expect(resolveQueueShortcut(keystroke("s", { altKey: true, shiftKey: true }))).toBeNull();
  });

  it("refuses a bare letter S", () => {
    expect(resolveQueueShortcut(keystroke("s"))).toBeNull();
    expect(resolveQueueShortcut(keystroke("S", { shiftKey: true }))).toBeNull();
  });

  it("returns null for unrelated keys", () => {
    expect(resolveQueueShortcut(keystroke("a"))).toBeNull();
    expect(resolveQueueShortcut(keystroke(" "))).toBeNull();
    expect(resolveQueueShortcut(keystroke("ArrowUp"))).toBeNull();
    expect(resolveQueueShortcut(keystroke(""))).toBeNull();
    expect(resolveQueueShortcut(keystroke("Escape"))).toBeNull();
  });
});

describe("seekDeltaSeconds", () => {
  it("returns signed seconds per action", () => {
    expect(seekDeltaSeconds("seek-back-5")).toBe(-5);
    expect(seekDeltaSeconds("seek-forward-5")).toBe(5);
    expect(seekDeltaSeconds("seek-back-30")).toBe(-30);
    expect(seekDeltaSeconds("seek-forward-30")).toBe(30);
  });

  it("returns null for the non-seek action", () => {
    expect(seekDeltaSeconds("toggle-stop-after-current")).toBeNull();
  });
});

describe("clampSeekTarget", () => {
  it("applies the delta in seconds", () => {
    expect(clampSeekTarget(10_000, 200_000, 5)).toBe(15_000);
    expect(clampSeekTarget(10_000, 200_000, -5)).toBe(5_000);
    expect(clampSeekTarget(100_000, 200_000, 30)).toBe(130_000);
  });

  it("clamps negative results to 0", () => {
    expect(clampSeekTarget(1_000, 200_000, -5)).toBe(0);
    expect(clampSeekTarget(0, 200_000, -30)).toBe(0);
  });

  it("clamps overshoot to the duration", () => {
    expect(clampSeekTarget(199_000, 200_000, 30)).toBe(200_000);
    expect(clampSeekTarget(200_000, 200_000, 5)).toBe(200_000);
  });

  it("returns 0 when the duration is unknown", () => {
    expect(clampSeekTarget(5_000, 0, 5)).toBe(0);
    expect(clampSeekTarget(5_000, -1, 5)).toBe(0);
    expect(clampSeekTarget(5_000, Number.NaN, 5)).toBe(0);
    expect(clampSeekTarget(5_000, Number.POSITIVE_INFINITY, 5)).toBe(0);
  });

  it("normalises non-finite input to 0", () => {
    expect(clampSeekTarget(Number.NaN, 200_000, 5)).toBe(5_000);
    expect(clampSeekTarget(Number.NaN, 200_000, Number.NaN)).toBe(0);
    expect(clampSeekTarget(10_000, 200_000, Number.NaN)).toBe(10_000);
    expect(clampSeekTarget(Number.POSITIVE_INFINITY, 200_000, 0)).toBe(0);
  });

  it("rounds fractional milliseconds", () => {
    expect(clampSeekTarget(1_000.4, 200_000, 0)).toBe(1_000);
    expect(clampSeekTarget(1_000.4, 200_000, 0.0006)).toBe(1_001);
  });
});

describe("describeQueueShortcut", () => {
  const actions: QueueShortcutAction[] = [
    "seek-back-5",
    "seek-forward-5",
    "seek-back-30",
    "seek-forward-30",
    "toggle-stop-after-current",
  ];

  it("describes every action in Chinese", () => {
    for (const action of actions) {
      const text = describeQueueShortcut(action);
      expect(typeof text).toBe("string");
      expect(text.length).toBeGreaterThan(0);
    }
    expect(describeQueueShortcut("seek-back-5")).toBe("后退 5 秒");
    expect(describeQueueShortcut("seek-forward-30")).toBe("快进 30 秒");
  });

  it("ships a binding table that resolves back to each action", () => {
    expect(QUEUE_SHORTCUT_BINDINGS.map((b) => b.action)).toEqual(actions);
    expect(QUEUE_SHORTCUT_BINDINGS.map((b) => b.chord)).toEqual([
      "ArrowLeft",
      "ArrowRight",
      "Shift+ArrowLeft",
      "Shift+ArrowRight",
      "Alt+S",
    ]);
    for (const binding of QUEUE_SHORTCUT_BINDINGS) {
      expect(binding.description).toBe(describeQueueShortcut(binding.action));
    }
  });
});

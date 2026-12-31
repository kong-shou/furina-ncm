import { describe, expect, it } from "vitest";
import {
  clampSleepMinutes,
  computeRemainingSleepMs,
  DEFAULT_SLEEP_TIMER,
  formatSleepBadge,
  formatSleepCountdown,
  formatSleepSummary,
} from "./sleepTimer";

describe("sleepTimer helpers", () => {
  it("clamps custom minutes safely within [1, 720]", () => {
    expect(clampSleepMinutes(0)).toBe(1);
    expect(clampSleepMinutes(-12)).toBe(1);
    expect(clampSleepMinutes(25.4)).toBe(25);
    expect(clampSleepMinutes(999)).toBe(720);
    expect(clampSleepMinutes(Number.NaN)).toBe(30);
  });

  it("computes skew-safe remaining milliseconds", () => {
    const timer = {
      ...DEFAULT_SLEEP_TIMER,
      active: true,
      duration_minutes: 15,
      target_timestamp_ms: 999_999,
      remaining_ms: 900_000,
    };
    expect(computeRemainingSleepMs(timer, 10_000, 10_000)).toBe(900_000);
    expect(computeRemainingSleepMs(timer, 10_000, 25_000)).toBe(885_000);
    expect(computeRemainingSleepMs(timer, 10_000, 999_999)).toBe(0);
    expect(
      computeRemainingSleepMs({ ...timer, waiting_track_end: true }, 10_000, 11_000)
    ).toBe(0);
  });

  it("formats MM:SS and H:MM:SS countdowns cleanly", () => {
    expect(formatSleepCountdown(0)).toBe("00:00");
    expect(formatSleepCountdown(400)).toBe("00:01");
    expect(formatSleepCountdown(59_200)).toBe("01:00");
    expect(formatSleepCountdown(15 * 60_000)).toBe("15:00");
    expect(formatSleepCountdown(90 * 60_000)).toBe("1:30:00");
  });

  it("formats compact badge and human-readable summary strings", () => {
    expect(formatSleepBadge(DEFAULT_SLEEP_TIMER, 0)).toBe("");
    expect(formatSleepSummary(DEFAULT_SLEEP_TIMER, 0)).toBe("已关闭");

    const counting = {
      ...DEFAULT_SLEEP_TIMER,
      active: true,
      duration_minutes: 30,
      finish_current_track: true,
      remaining_ms: 125_000,
    };
    expect(formatSleepBadge(counting, 125_000)).toBe("02:05");
    expect(formatSleepSummary(counting, 125_000)).toBe("02:05 后播完当前曲暂停");

    const waiting = {
      ...counting,
      waiting_track_end: true,
      remaining_ms: 0,
    };
    expect(formatSleepBadge(waiting, 0)).toBe("本首后停");
    expect(formatSleepSummary(waiting, 0)).toBe("播完当前曲目后自动暂停");
  });
});

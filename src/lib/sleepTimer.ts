import type { SleepTimerSnapshot } from "./models";

export const SLEEP_TIMER_PRESETS = [15, 30, 45, 60] as const;
export const SLEEP_TIMER_MIN_MINUTES = 1;
export const SLEEP_TIMER_MAX_MINUTES = 720;

export const DEFAULT_SLEEP_TIMER: SleepTimerSnapshot = {
  active: false,
  duration_minutes: 0,
  finish_current_track: false,
  waiting_track_end: false,
  target_timestamp_ms: null,
  remaining_ms: 0,
};

export function clampSleepMinutes(minutes: number): number {
  if (!Number.isFinite(minutes)) return 30;
  return Math.min(
    SLEEP_TIMER_MAX_MINUTES,
    Math.max(SLEEP_TIMER_MIN_MINUTES, Math.round(minutes))
  );
}

/**
 * Compute remaining milliseconds monotonically relative to when the snapshot arrived,
 * avoiding any clock skew between Rust `SystemTime` and JS `Date.now()`.
 */
export function computeRemainingSleepMs(
  timer: SleepTimerSnapshot,
  syncedAtMs: number,
  nowMs: number = Date.now()
): number {
  if (!timer.active || timer.waiting_track_end) return 0;
  const elapsed = Math.max(0, nowMs - syncedAtMs);
  return Math.max(0, timer.remaining_ms - elapsed);
}

export function formatSleepCountdown(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

export function formatSleepBadge(timer: SleepTimerSnapshot, remainingMs: number): string {
  if (!timer.active) return "";
  if (timer.waiting_track_end) return "本首后停";
  return formatSleepCountdown(remainingMs);
}

export function formatSleepSummary(timer: SleepTimerSnapshot, remainingMs: number): string {
  if (!timer.active) return "已关闭";
  if (timer.waiting_track_end) return "播完当前曲目后自动暂停";
  const text = formatSleepCountdown(remainingMs);
  return timer.finish_current_track
    ? `${text} 后播完当前曲暂停`
    : `${text} 后自动暂停`;
}

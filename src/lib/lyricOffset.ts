/**
 * 歌词全局偏移（纯逻辑，零副作用）。
 *
 * 设计要点：offset **只**作用于「歌词行匹配用的时间」，不改变真实播放进度、
 * 不改变进度条、不改变后端 position。所有消费方都通过 `effectivePositionMs()`
 * 拿到用于 `interpolatePositionMs` / `activeLyricLine` 的时间，保证与播放进度解耦。
 */

export const LYRIC_OFFSET_MIN = -10000;
export const LYRIC_OFFSET_MAX = 10000;
export const LYRIC_OFFSET_STEP_SMALL = 200;
export const LYRIC_OFFSET_STEP_LARGE = 500;

/** 唯一的 localStorage key（player store 持久化歌词偏移时使用）。 */
export const LYRIC_OFFSET_STORAGE_KEY = "furinanum.lyricOffsetMs";

export type LyricOffsetStep = "small-up" | "small-down" | "large-up" | "large-down";

/** `LyricOffsetStep` → 毫秒增量。 */
const STEP_DELTA_MS: Record<LyricOffsetStep, number> = {
  "small-up": LYRIC_OFFSET_STEP_SMALL,
  "small-down": -LYRIC_OFFSET_STEP_SMALL,
  "large-up": LYRIC_OFFSET_STEP_LARGE,
  "large-down": -LYRIC_OFFSET_STEP_LARGE,
};

/**
 * 归一化：非有限值（NaN / ±Infinity / 非 number）→ 0；四舍五入到整数；钳在 ±10000。
 */
export function clampLyricOffset(ms: number): number {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return 0;
  const rounded = Math.round(ms);
  const clamped = Math.min(LYRIC_OFFSET_MAX, Math.max(LYRIC_OFFSET_MIN, rounded));
  return Object.is(clamped, -0) ? 0 : clamped;
}

/** 在当前值基础上按档位步进 ±200 / ±500，结果再 clamp（到边界不溢出）。 */
export function stepLyricOffset(current: number, step: LyricOffsetStep): number {
  const base = clampLyricOffset(current);
  const delta = STEP_DELTA_MS[step];
  if (typeof delta !== "number" || !Number.isFinite(delta)) return base;
  return clampLyricOffset(base + delta);
}

/**
 * 把播放头换算成「歌词匹配时间」：`raw + offset`，结果 < 0 归 0。
 * 非有限输入归 0；不做时长钳制（歌词行匹配不需要，且时长本身可能未知）。
 */
export function effectivePositionMs(rawPositionMs: number, offsetMs: number): number {
  const raw = typeof rawPositionMs === "number" && Number.isFinite(rawPositionMs) ? rawPositionMs : 0;
  const offset = clampLyricOffset(offsetMs);
  const sum = raw + offset;
  if (!Number.isFinite(sum)) return 0;
  return sum < 0 ? 0 : sum;
}

/** 供 UI 展示的带符号文本，如 `+1200ms` / `-200ms` / `0ms`。 */
export function formatLyricOffset(ms: number): string {
  const value = clampLyricOffset(ms);
  if (value > 0) return `+${value}ms`;
  return `${value}ms`;
}

type StorageGetter = Pick<Storage, "getItem">;
type StorageSetter = Pick<Storage, "setItem">;

/**
 * 取默认 storage；非浏览器环境（Node 测试 / SSR）或访问被拒时返回 null，
 * 调用方据此退化为 0，不抛异常。
 */
function defaultStorage(): Storage | null {
  try {
    if (typeof localStorage !== "undefined" && localStorage) {
      return localStorage;
    }
  } catch {
    // 访问被拒（隐私模式 / 沙箱）：按「没有 storage」处理
  }
  return null;
}

/** 读持久化的全局歌词偏移；缺失 / 坏值 / 无 storage 一律 0。 */
export function loadLyricOffset(storage?: StorageGetter): number {
  const store = storage ?? defaultStorage();
  if (!store) return 0;
  let raw: string | null = null;
  try {
    raw = store.getItem(LYRIC_OFFSET_STORAGE_KEY);
  } catch {
    return 0;
  }
  if (raw === null || raw === undefined) return 0;
  const trimmed = String(raw).trim();
  if (!trimmed) return 0;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return 0;
  return clampLyricOffset(parsed);
}

/** 写持久化的全局歌词偏移（存 clamp 后的值并返回它）；写失败不影响返回值。 */
export function saveLyricOffset(ms: number, storage?: StorageSetter): number {
  const value = clampLyricOffset(ms);
  const store = storage ?? defaultStorage();
  if (!store) return value;
  try {
    store.setItem(LYRIC_OFFSET_STORAGE_KEY, String(value));
  } catch {
    // 配额满 / 访问被拒：本地内存值仍然生效
  }
  return value;
}

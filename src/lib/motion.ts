import type { MotionTier } from "../engine/OceanEngine";
import { prefersReducedMotion } from "./spectrumCanvas";

export type NavDirection = "up" | "down" | "forward" | "back" | "fade";

export type IndicatorOrientation = "horizontal" | "vertical";

export interface RectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface IndicatorMetrics {
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
}

/**
 * Canonical fallback durations (ms) used by presence hooks to guarantee unmount
 * even when CSS transitionend/animationend does not fire.
 * Each value includes a +25ms cushion above the matching CSS `--dur-exit-*` token.
 */
export const MOTION_DURATIONS = {
  popoverExitMs: 150,
  modalExitMs: 165,
  drawerExitMs: 190,
  dropdownExitMs: 135,
  inlineExitMs: 155,
  coverCrossfadeMs: 220,
} as const;

/** Default sidebar ordering used to derive natural vertical slide direction. */
export const DEFAULT_NAV_ORDER: readonly string[] = [
  "daily",
  "liked",
  "playlists",
  "history",
  "following",
  "search",
  "offline",
  "cloud",
  "settings",
];

/** Returns true when OS-level prefers-reduced-motion is active (cached). */
export function isOsReducedMotion(): boolean {
  return prefersReducedMotion();
}

/** Reads the active app motion tier from `<html data-motion="...">`. */
export function readDocumentMotionTier(): MotionTier {
  if (typeof document === "undefined") return "ripple";
  const raw = document.documentElement.dataset.motion;
  if (raw === "calm" || raw === "vivid" || raw === "ripple") return raw;
  return "ripple";
}

/** True when spatial motion should be disabled (either OS reduced motion or `calm` tier). */
export function isSpatialMotionDisabled(tier?: MotionTier): boolean {
  if (isOsReducedMotion()) return true;
  const effective = tier ?? readDocumentMotionTier();
  return effective === "calm";
}

/**
 * Resolves the effective exit timeout (ms) for animated presence hooks:
 * - OS `prefers-reduced-motion`: 0ms (immediate unmount)
 * - `calm` tier: short opacity fade (105ms capped, keeping +15-25ms cushion over 75-90ms CSS)
 * - `ripple` / `vivid`: full exit duration (with vivid breathing room)
 */
export function resolveExitDurationMs(
  baseMs: number,
  options?: { tier?: MotionTier; osReduced?: boolean }
): number {
  const osReduced = options?.osReduced ?? isOsReducedMotion();
  if (osReduced || baseMs <= 0) return 0;
  const tier = options?.tier ?? readDocumentMotionTier();
  if (tier === "calm") return Math.min(baseMs, 105);
  if (tier === "vivid") return Math.min(Math.round(baseMs * 1.08), baseMs + 16);
  return baseMs;
}

/**
 * Computes semantic navigation direction between two primary views:
 * - Explicit history back/forward takes precedence (`back` / `forward`)
 * - Navigating into `artist` drills `forward`; returning from `artist` goes `back`
 * - Navigating between sidebar peers follows vertical sidebar order (`up` / `down`)
 * - Identical route or unknown routes fall back to `fade`
 */
export function computeNavDirection(
  prevNav: string,
  nextNav: string,
  options?: {
    order?: readonly string[];
    historyDelta?: -1 | 0 | 1;
  }
): NavDirection {
  const historyDelta = options?.historyDelta ?? 0;
  if (historyDelta < 0) return "back";
  if (historyDelta > 0) return "forward";
  if (!prevNav || !nextNav || prevNav === nextNav) return "fade";
  const isDetail = (n: string) => n === "artist" || n === "album";
  if (isDetail(nextNav) && !isDetail(prevNav)) return "forward";
  if (isDetail(prevNav) && !isDetail(nextNav)) return "back";
  if (isDetail(prevNav) && isDetail(nextNav)) return "forward";

  const order = options?.order ?? DEFAULT_NAV_ORDER;
  const prevIdx = order.indexOf(prevNav);
  const nextIdx = order.indexOf(nextNav);
  if (prevIdx >= 0 && nextIdx >= 0) {
    return nextIdx > prevIdx ? "down" : "up";
  }
  return "fade";
}

/**
 * Computes GPU-friendly indicator placement relative to its container.
 * Guards against hidden/collapsed/zero-rect layouts so indicators never jump to (0, 0).
 */
export function computeIndicatorMetrics(
  target: RectLike | null | undefined,
  container: Pick<RectLike, "width" | "height"> | null | undefined,
  orientation: IndicatorOrientation = "horizontal",
  inset = 0
): IndicatorMetrics {
  if (
    !target ||
    !container ||
    !Number.isFinite(target.width) ||
    !Number.isFinite(target.height) ||
    !Number.isFinite(target.left) ||
    !Number.isFinite(target.top) ||
    container.width <= 0 ||
    container.height <= 0 ||
    target.width <= 0 ||
    target.height <= 0
  ) {
    return { x: 0, y: 0, width: 0, height: 0, visible: false };
  }

  if (orientation === "vertical") {
    const clampedInset = Math.max(0, Math.min(inset, target.height / 2 - 1));
    const height = Math.max(0, target.height - clampedInset * 2);
    return {
      x: Math.round(target.left * 10) / 10,
      y: Math.round((target.top + clampedInset) * 10) / 10,
      width: Math.round(target.width * 10) / 10,
      height: Math.round(height * 10) / 10,
      visible: height > 0,
    };
  }

  const clampedInset = Math.max(0, Math.min(inset, target.width / 2 - 1));
  const width = Math.max(0, target.width - clampedInset * 2);
  return {
    x: Math.round((target.left + clampedInset) * 10) / 10,
    y: Math.round(target.top * 10) / 10,
    width: Math.round(width * 10) / 10,
    height: Math.round(target.height * 10) / 10,
    visible: width > 0,
  };
}

/** Caps stagger slot index so first-screen choreography stays disciplined and under ~100ms. */
export function clampStaggerIndex(index: number, maxSlot = 4): number {
  if (!Number.isFinite(index) || index <= 0) return 0;
  return Math.min(Math.floor(index), Math.max(0, maxSlot));
}

import { isTauri } from "./env";

export type ImmersiveOrigin = "playerbar-cover" | "lyric-cover";
export type ImmersivePhase = "docked" | "entering" | "open" | "exiting";

export type ImmersiveAnchorKey =
  | "playerbar-cover"
  | "playerbar-meta"
  | "playerbar-transport"
  | "lyric-cover"
  | "lyric-meta"
  | "lyric-lines";

export interface FlipRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ImmersiveFlipSnapshot {
  origin: ImmersiveOrigin;
  coverRect: FlipRect | null;
  coverRoundPct: number;
  metaRect: FlipRect | null;
  linesRect: FlipRect | null;
  transportRect: FlipRect | null;
}

export const IMMERSIVE_TIMINGS = {
  easing: "cubic-bezier(0.22, 1, 0.36, 1)",
  coverDurationMs: 520,
  metaDelayMs: 70,
  metaDurationMs: 440,
  linesDelayMs: 120,
  linesDurationMs: 460,
  chromeDelayMs: 190,
  chromeDurationMs: 320,
  totalEnterMs: 590,
  totalExitMs: 440,
  calmFadeMs: 120,
  idleAutoHideMs: 2500,
} as const;

// ---------------------------------------------------------------------------
// DOM anchor registry (lightweight module store, never serialized)
// ---------------------------------------------------------------------------

const anchorElements = new Map<ImmersiveAnchorKey, HTMLElement>();
let lastTriggerElement: HTMLElement | null = null;
let lastPlayerBarCoverRect: FlipRect | null = null;

export function registerImmersiveAnchor(
  key: ImmersiveAnchorKey,
  el: HTMLElement | null
): void {
  if (el) anchorElements.set(key, el);
  else anchorElements.delete(key);
}

export function isRectVisible(rect: FlipRect | null | undefined): rect is FlipRect {
  if (!rect) return false;
  return (
    Number.isFinite(rect.left) &&
    Number.isFinite(rect.top) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height) &&
    rect.width > 4 &&
    rect.height > 4
  );
}

export function measureImmersiveAnchor(key: ImmersiveAnchorKey): FlipRect | null {
  const el = anchorElements.get(key);
  if (!el || !el.isConnected) return null;
  const r = el.getBoundingClientRect();
  const rect: FlipRect = {
    left: r.left,
    top: r.top,
    width: r.width,
    height: r.height,
  };
  return isRectVisible(rect) ? rect : null;
}

export function setImmersiveTriggerElement(el: HTMLElement | null): void {
  lastTriggerElement = el;
}

export function restoreImmersiveTriggerFocus(): void {
  const el = lastTriggerElement;
  lastTriggerElement = null;
  if (!el || !el.isConnected) return;
  try {
    if (typeof el.focus === "function") {
      el.focus({ preventScroll: true });
    }
  } catch {
    // ignore focus errors on hidden/disabled elements
  }
}

export function captureEnterSnapshot(requestedOrigin: ImmersiveOrigin): ImmersiveFlipSnapshot {
  const requestedCover = measureImmersiveAnchor(requestedOrigin);
  const fallbackOrigin: ImmersiveOrigin =
    requestedOrigin === "lyric-cover" ? "playerbar-cover" : "lyric-cover";
  const resolvedOrigin = requestedCover
    ? requestedOrigin
    : measureImmersiveAnchor(fallbackOrigin)
      ? fallbackOrigin
      : requestedOrigin;

  const barCover = measureImmersiveAnchor("playerbar-cover");
  if (isRectVisible(barCover)) {
    lastPlayerBarCoverRect = barCover;
  }
  const coverRect = measureImmersiveAnchor(resolvedOrigin);
  const metaKey: ImmersiveAnchorKey =
    resolvedOrigin === "playerbar-cover" ? "playerbar-meta" : "lyric-meta";
  return {
    origin: resolvedOrigin,
    coverRect,
    coverRoundPct: resolvedOrigin === "playerbar-cover" ? 18 : 50,
    metaRect: measureImmersiveAnchor(metaKey),
    linesRect: measureImmersiveAnchor("lyric-lines"),
    transportRect: measureImmersiveAnchor("playerbar-transport"),
  };
}

export function resolveCollapseTarget(
  origin: ImmersiveOrigin
): { target: ImmersiveOrigin; rect: FlipRect | null; roundPct: number } {
  const primary = measureImmersiveAnchor(origin);
  if (isRectVisible(primary)) {
    return {
      target: origin,
      rect: primary,
      roundPct: origin === "playerbar-cover" ? 18 : 50,
    };
  }
  // Fallback to bottom-left PlayerBar mini cover (live rect, cached docked rect, or viewport corner).
  const liveBarCover = measureImmersiveAnchor("playerbar-cover");
  const fallbackRect: FlipRect | null =
    liveBarCover ??
    lastPlayerBarCoverRect ??
    (typeof window !== "undefined" && window.innerHeight > 80
      ? { left: 18, top: window.innerHeight - 60, width: 48, height: 48 }
      : null);
  return {
    target: "playerbar-cover",
    rect: fallbackRect,
    roundPct: 18,
  };
}

/** Map vertical pointer Y coordinate inside a vertical volume track to `[0, 1]` (top=1, bottom=0). */
export function computeVolumeFromPointerY(
  clientY: number,
  trackTop: number,
  trackHeight: number
): number {
  if (!Number.isFinite(clientY) || !Number.isFinite(trackTop) || !Number.isFinite(trackHeight) || trackHeight <= 0) {
    return 0;
  }
  const raw = 1 - (clientY - trackTop) / trackHeight;
  return Math.round(Math.min(1, Math.max(0, raw)) * 100) / 100;
}

/** Adjust normalized `[0, 1]` volume by mouse wheel delta (scroll up = louder, scroll down = quieter). */
export function stepVolumeByWheel(current: number, deltaY: number, step = 0.04): number {
  const base = Number.isFinite(current) ? Math.min(1, Math.max(0, current)) : 0;
  if (!Number.isFinite(deltaY) || deltaY === 0) return base;
  const dir = deltaY < 0 ? 1 : -1;
  return Math.round(Math.min(1, Math.max(0, base + dir * step)) * 100) / 100;
}

// ---------------------------------------------------------------------------
// Pure FLIP math helpers (isotropic cover scale + translate-only text/panels)
// ---------------------------------------------------------------------------

export interface CoverFlipDelta {
  dx: number;
  dy: number;
  scale: number;
}

/**
 * Compute center-to-center translation and uniform (isotropic) scale from `target`
 * back to `source` (for FLIP inversion), or from `source` to `target`.
 */
export function computeCoverFlipDelta(
  fromRect: FlipRect | null | undefined,
  toRect: FlipRect | null | undefined
): CoverFlipDelta | null {
  if (!isRectVisible(fromRect) || !isRectVisible(toRect)) return null;
  const fromCx = fromRect.left + fromRect.width / 2;
  const fromCy = fromRect.top + fromRect.height / 2;
  const toCx = toRect.left + toRect.width / 2;
  const toCy = toRect.top + toRect.height / 2;
  const scale = Math.min(4, Math.max(0.08, fromRect.width / toRect.width));
  return {
    dx: Math.round((fromCx - toCx) * 10) / 10,
    dy: Math.round((fromCy - toCy) * 10) / 10,
    scale: Math.round(scale * 10000) / 10000,
  };
}

/**
 * Compute pure translation (no scaling) to prevent text / badge stretching during FLIP.
 * Clamps extreme jumps so off-axis travel stays cohesive and readable.
 */
export function computeTranslateOnlyFlip(
  fromRect: FlipRect | null | undefined,
  toRect: FlipRect | null | undefined,
  maxOffsetPx = 220
): { dx: number; dy: number } | null {
  if (!isRectVisible(fromRect) || !isRectVisible(toRect)) return null;
  const rawDx = fromRect.left + fromRect.width / 2 - (toRect.left + toRect.width / 2);
  const rawDy = fromRect.top + fromRect.height / 2 - (toRect.top + toRect.height / 2);
  const clampAxis = (v: number) => Math.max(-maxOffsetPx, Math.min(maxOffsetPx, v));
  return {
    dx: Math.round(clampAxis(rawDx) * 10) / 10,
    dy: Math.round(clampAxis(rawDy) * 10) / 10,
  };
}

// ---------------------------------------------------------------------------
// Keyboard shortcut filtering & Esc single-consumption priority stack
// ---------------------------------------------------------------------------

export interface ShortcutEventLike {
  key: string;
  repeat?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  defaultPrevented?: boolean;
  target?: EventTarget | null;
}

export function isEditableTarget(target: EventTarget | null | undefined): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as {
    tagName?: string;
    isContentEditable?: boolean;
    closest?: (sel: string) => unknown;
  };
  if (el.isContentEditable) return true;
  const tag = (el.tagName ?? "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (typeof el.closest === "function") {
    return Boolean(el.closest("input, textarea, select, [contenteditable='true']"));
  }
  return false;
}

export function shouldHandleF11Event(event: ShortcutEventLike): boolean {
  if (event.key !== "F11") return false;
  if (event.repeat || event.isComposing || event.keyCode === 229) return false;
  if (event.ctrlKey || event.altKey || event.metaKey) return false;
  if (isEditableTarget(event.target)) return false;
  return true;
}

export type EscapeAction = "noop" | "exit-fullscreen" | "collapse-immersive";

export interface EscapeContext {
  defaultPrevented: boolean;
  repeat: boolean;
  isComposing: boolean;
  hasTopModalOrPopover: boolean;
  isFullscreen: boolean;
  immersiveOpen: boolean;
}

/**
 * Deterministic single-consumption Esc priority stack:
 * 1) Any top modal / popover open -> noop here (let that overlay consume Esc)
 * 2) True fullscreen active -> exit fullscreen ONLY (keep immersive page open)
 * 3) Immersive playing page open -> collapse playing page & restore focus
 */
export function resolveEscapeAction(ctx: EscapeContext): EscapeAction {
  if (ctx.defaultPrevented || ctx.repeat || ctx.isComposing) return "noop";
  if (ctx.hasTopModalOrPopover) return "noop";
  if (ctx.isFullscreen) return "exit-fullscreen";
  if (ctx.immersiveOpen) return "collapse-immersive";
  return "noop";
}

export interface AutoHideContext {
  immersiveOpen: boolean;
  playing: boolean;
  hasPopoverOrModal: boolean;
  barHovered: boolean;
  isSeeking: boolean;
  inputFocusedInBar: boolean;
}

/** True when PlayerBar chrome must remain visible and auto-hide timer must pause. */
export function shouldKeepBarChromeVisible(ctx: AutoHideContext): boolean {
  if (!ctx.immersiveOpen) return true;
  if (!ctx.playing) return true;
  if (ctx.hasPopoverOrModal) return true;
  if (ctx.barHovered) return true;
  if (ctx.isSeeking) return true;
  if (ctx.inputFocusedInBar) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Native Tauri / browser fullscreen bridge
// ---------------------------------------------------------------------------

export async function getWindowFullscreen(): Promise<boolean> {
  if (isTauri()) {
    try {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      return await getCurrentWindow().isFullscreen();
    } catch {
      return false;
    }
  }
  if (typeof document !== "undefined") {
    return Boolean(document.fullscreenElement);
  }
  return false;
}

export async function setWindowFullscreen(next: boolean): Promise<boolean> {
  if (isTauri()) {
    try {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      const win = getCurrentWindow();
      await win.setFullscreen(next);
      return await win.isFullscreen();
    } catch {
      return false;
    }
  }
  if (typeof document === "undefined") return false;
  try {
    if (next) {
      if (!document.fullscreenElement && typeof document.documentElement.requestFullscreen === "function") {
        await document.documentElement.requestFullscreen();
      }
      return Boolean(document.fullscreenElement);
    }
    if (document.fullscreenElement && typeof document.exitFullscreen === "function") {
      await document.exitFullscreen();
    }
    return Boolean(document.fullscreenElement);
  } catch {
    return Boolean(document.fullscreenElement);
  }
}

import { useCallback, useEffect, useRef, useState } from "react";
import { MOTION_DURATIONS, resolveExitDurationMs } from "../lib/motion";

export type PresenceState = "entering" | "open" | "closing";

export interface AnimatedPresenceOptions {
  /** Fallback exit duration in ms (defaults to popover exit 150ms). */
  exitMs?: number;
  /** When true, closing unmounts immediately (used for mutual popover handoff to prevent dual overlap). */
  instantExit?: boolean;
}

export interface AnimatedPresenceResult {
  /** True while the element should remain mounted in the DOM. */
  mounted: boolean;
  /** Current lifecycle phase for `[data-state="entering" | "open" | "closing"]`. */
  state: PresenceState;
  /** Optional handler to pass to onTransitionEnd / onAnimationEnd for earlier unmount. */
  onExitComplete: () => void;
}

/**
 * Pure state transition helper used by `useAnimatedPresence` and unit tests.
 */
export function nextPresenceTransition(
  open: boolean,
  currentlyMounted: boolean,
  exitMs: number
): { mount: boolean; immediateState: PresenceState; scheduleOpenRaf: boolean; scheduleUnmountMs: number | null } {
  if (open) {
    if (!currentlyMounted) {
      return {
        mount: true,
        immediateState: exitMs === 0 ? "open" : "entering",
        scheduleOpenRaf: exitMs > 0,
        scheduleUnmountMs: null,
      };
    }
    return {
      mount: true,
      immediateState: "open",
      scheduleOpenRaf: false,
      scheduleUnmountMs: null,
    };
  }

  if (!currentlyMounted) {
    return {
      mount: false,
      immediateState: "closing",
      scheduleOpenRaf: false,
      scheduleUnmountMs: null,
    };
  }

  if (exitMs <= 0) {
    return {
      mount: false,
      immediateState: "closing",
      scheduleOpenRaf: false,
      scheduleUnmountMs: null,
    };
  }

  return {
    mount: true,
    immediateState: "closing",
    scheduleOpenRaf: false,
    scheduleUnmountMs: exitMs,
  };
}

/**
 * Lightweight, zero-dependency enter + exit presence hook for popovers, dropdowns, and modals.
 *
 * Guarantees:
 * - Rapid open -> close -> reopen mid-exit cancels the unmount timer cleanly without deadlocks.
 * - Fallback timer ensures unmount even if CSS transitions are skipped or tab is hidden.
 * - Safe under React 19 StrictMode double-effect invocation.
 */
export function useAnimatedPresence(
  open: boolean,
  options?: AnimatedPresenceOptions
): AnimatedPresenceResult {
  const baseExitMs = options?.exitMs ?? MOTION_DURATIONS.popoverExitMs;
  const instantExit = options?.instantExit ?? false;
  const [mounted, setMounted] = useState<boolean>(open);
  const [state, setState] = useState<PresenceState>(open ? "open" : "closing");

  const mountedRef = useRef(mounted);
  mountedRef.current = mounted;
  const openRef = useRef(open);
  openRef.current = open;
  const rafRef = useRef<number | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearScheduled = useCallback(() => {
    if (rafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const onExitComplete = useCallback(() => {
    if (openRef.current) return;
    clearScheduled();
    mountedRef.current = false;
    setMounted(false);
  }, [clearScheduled]);

  useEffect(() => {
    clearScheduled();
    const effectiveExitMs = instantExit && !open ? 0 : resolveExitDurationMs(baseExitMs);
    const plan = nextPresenceTransition(open, mountedRef.current, effectiveExitMs);

    mountedRef.current = plan.mount;
    setMounted(plan.mount);
    setState(plan.immediateState);

    if (plan.scheduleOpenRaf) {
      if (typeof requestAnimationFrame === "function") {
        rafRef.current = requestAnimationFrame(() => {
          rafRef.current = null;
          if (openRef.current) {
            setState("open");
          }
        });
      } else {
        setState("open");
      }
    } else if (plan.scheduleUnmountMs !== null) {
      // +10ms cushion ensures the CSS exit transition finishes before DOM removal while staying snappy.
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (!openRef.current) {
          mountedRef.current = false;
          setMounted(false);
        }
      }, plan.scheduleUnmountMs + 10);
    }

    return clearScheduled;
  }, [open, baseExitMs, instantExit, clearScheduled]);

  return { mounted, state, onExitComplete };
}

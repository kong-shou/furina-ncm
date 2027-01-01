import { useCallback, useEffect, useRef, useState, type RefObject, type TransitionEvent } from "react";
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
  /** Optional handler to trigger immediate unmount on exit completion. */
  onExitComplete: () => void;
  /** Ready-to-bind `onTransitionEnd` handler that unmounts precisely when opacity exit settles. */
  onExitTransitionEnd: (event: TransitionEvent<HTMLElement>) => void;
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
  const raf2Ref = useRef<number | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearScheduled = useCallback(() => {
    if (rafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (raf2Ref.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(raf2Ref.current);
      raf2Ref.current = null;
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

  const onExitTransitionEnd = useCallback(
    (event: TransitionEvent<HTMLElement>) => {
      if (openRef.current) return;
      if (event.target !== event.currentTarget) return;
      if (event.propertyName && event.propertyName !== "opacity") return;
      onExitComplete();
    },
    [onExitComplete]
  );

  useEffect(() => {
    clearScheduled();
    const effectiveExitMs = instantExit && !open ? 0 : resolveExitDurationMs(baseExitMs);
    const plan = nextPresenceTransition(open, mountedRef.current, effectiveExitMs);

    mountedRef.current = plan.mount;
    setMounted(plan.mount);
    setState(plan.immediateState);

    if (plan.scheduleOpenRaf) {
      if (typeof requestAnimationFrame === "function") {
        // Double rAF guarantees the browser paints the initial `entering` frame
        // before transitioning to `open`, preventing first-frame flash on WebView2.
        rafRef.current = requestAnimationFrame(() => {
          rafRef.current = null;
          raf2Ref.current = requestAnimationFrame(() => {
            raf2Ref.current = null;
            if (openRef.current) {
              setState("open");
            }
          });
        });
      } else {
        setState("open");
      }
    } else if (plan.scheduleUnmountMs !== null) {
      // Fallback timer guarantees unmount even when CSS transitionend does not fire.
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (!openRef.current) {
          mountedRef.current = false;
          setMounted(false);
        }
      }, plan.scheduleUnmountMs);
    }

    return clearScheduled;
  }, [open, baseExitMs, instantExit, clearScheduled]);

  return { mounted, state, onExitComplete, onExitTransitionEnd };
}

/**
 * Preserves entrance transition even when a lazy-loaded modal/popover mounts
 * via React `<Suspense>` after the parent's `useAnimatedPresence` has already
 * advanced from `"entering"` to `"open"`.
 */
export function useLazyEntrance(presenceState: PresenceState): PresenceState {
  const [localEntering, setLocalEntering] = useState<boolean>(() => {
    if (presenceState !== "open") return false;
    return resolveExitDurationMs(MOTION_DURATIONS.popoverExitMs) > 0;
  });

  useEffect(() => {
    if (!localEntering) return;
    if (presenceState === "closing") {
      setLocalEntering(false);
      return;
    }
    if (typeof requestAnimationFrame !== "function") {
      setLocalEntering(false);
      return;
    }
    let raf2: number | null = null;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        setLocalEntering(false);
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      if (raf2 !== null) cancelAnimationFrame(raf2);
    };
  }, [localEntering, presenceState]);

  return localEntering && presenceState === "open" ? "entering" : presenceState;
}

/** Sets DOM `inert` on a modal/drawer container while closing to block keyboard & pointer mistouches. */
export function useInert(ref: RefObject<HTMLElement | null>, active: boolean): void {
  useEffect(() => {
    const el = ref.current as (HTMLElement & { inert?: boolean }) | null;
    if (el) {
      el.inert = active;
    }
  }, [ref, active]);
}

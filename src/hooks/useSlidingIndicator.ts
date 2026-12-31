import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";
import {
  computeIndicatorMetrics,
  type IndicatorMetrics,
  type IndicatorOrientation,
} from "../lib/motion";

export interface SlidingIndicatorOptions {
  /** Slide axis: horizontal for segmented pills/tabs, vertical for sidebar nav. */
  orientation?: IndicatorOrientation;
  /** Optional symmetric inset along the active axis (px). */
  inset?: number;
  /** Custom CSS selector inside container for active item (defaults to `[data-active="true"]`). */
  activeSelector?: string;
  /** Extra dependencies that can change item layout (e.g., visible nav count, style). */
  deps?: readonly unknown[];
}

export interface SlidingIndicatorResult {
  metrics: IndicatorMetrics;
  /** False on initial paint so the indicator snaps into place without a startup glide jump. */
  ready: boolean;
  /** Pre-computed GPU-only inline style (transform + explicit box dimensions). */
  style: CSSProperties;
  /** Imperative re-measure trigger if needed. */
  remeasure: () => void;
}

const useIsoLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

const HIDDEN_METRICS: IndicatorMetrics = {
  x: 0,
  y: 0,
  width: 0,
  height: 0,
  visible: false,
};

function metricsEqual(a: IndicatorMetrics, b: IndicatorMetrics): boolean {
  return (
    a.visible === b.visible &&
    Math.abs(a.x - b.x) < 0.2 &&
    Math.abs(a.y - b.y) < 0.2 &&
    Math.abs(a.width - b.width) < 0.2 &&
    Math.abs(a.height - b.height) < 0.2
  );
}

/**
 * Shared physical sliding indicator hook for sidebar navigation, segmented capsules, and tabs.
 *
 * - Measures offset metrics relative to `containerRef` (unaffected by ancestor CSS transforms).
 * - Guards against hidden / zero-rect layouts.
 * - Snaps cleanly on first mount (`ready = false`) and enables GPU gliding on subsequent changes.
 * - Automatically tracks container and active-item resizes via `ResizeObserver`.
 */
export function useSlidingIndicator(
  containerRef: RefObject<HTMLElement | null>,
  activeKey: string | number | null | undefined,
  options?: SlidingIndicatorOptions
): SlidingIndicatorResult {
  const orientation = options?.orientation ?? "horizontal";
  const inset = options?.inset ?? 0;
  const activeSelector = options?.activeSelector ?? '[data-active="true"]';
  const depsKey = options?.deps ? options.deps.map((d) => String(d ?? "")).join("|") : "";

  const [metrics, setMetrics] = useState<IndicatorMetrics>(HIDDEN_METRICS);
  const [ready, setReady] = useState(false);
  const hasVisibleSnapRef = useRef(false);
  const rafReadyRef = useRef<number | null>(null);

  const measure = useCallback(() => {
    const container = containerRef.current;
    if (!container) {
      setMetrics((prev) => (prev.visible ? HIDDEN_METRICS : prev));
      return;
    }

    const containerW = container.clientWidth;
    const containerH = container.clientHeight;
    if (containerW <= 0 || containerH <= 0) {
      setMetrics((prev) => (prev.visible ? HIDDEN_METRICS : prev));
      return;
    }

    let target: HTMLElement | null = null;
    if (activeKey !== null && activeKey !== undefined && activeKey !== "") {
      const candidates = container.querySelectorAll<HTMLElement>("[data-indicator-key]");
      for (const node of candidates) {
        if (node.dataset.indicatorKey === String(activeKey)) {
          target = node;
          break;
        }
      }
    }
    if (!target) {
      target = container.querySelector<HTMLElement>(activeSelector);
    }

    if (!target) {
      setMetrics((prev) => (prev.visible ? HIDDEN_METRICS : prev));
      return;
    }

    // Use bounding rects normalized against the container's client box + scroll offsets
    // so nested wrappers or border offsets never skew indicator alignment.
    const cRect = container.getBoundingClientRect();
    const tRect = target.getBoundingClientRect();
    const next = computeIndicatorMetrics(
      {
        left: tRect.left - cRect.left + container.scrollLeft - container.clientLeft,
        top: tRect.top - cRect.top + container.scrollTop - container.clientTop,
        width: tRect.width,
        height: tRect.height,
      },
      { width: cRect.width, height: cRect.height },
      orientation,
      inset
    );

    setMetrics((prev) => (metricsEqual(prev, next) ? prev : next));

    if (next.visible && !hasVisibleSnapRef.current) {
      hasVisibleSnapRef.current = true;
      if (typeof requestAnimationFrame === "function") {
        if (rafReadyRef.current !== null) cancelAnimationFrame(rafReadyRef.current);
        rafReadyRef.current = requestAnimationFrame(() => {
          rafReadyRef.current = null;
          setReady(true);
        });
      } else {
        setReady(true);
      }
    }
  }, [containerRef, activeKey, activeSelector, orientation, inset]);

  useIsoLayoutEffect(() => {
    measure();
  }, [measure, depsKey]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => {
        measure();
      });
      ro.observe(container);
      // Observe direct children so label/font/width shifts re-align smoothly.
      for (const child of Array.from(container.children)) {
        if (child instanceof HTMLElement && child.dataset.slidingIndicator !== "true") {
          ro.observe(child);
        }
      }
    }

    const onResize = () => measure();
    window.addEventListener("resize", onResize);

    return () => {
      window.removeEventListener("resize", onResize);
      ro?.disconnect();
      if (rafReadyRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafReadyRef.current);
        rafReadyRef.current = null;
      }
    };
  }, [containerRef, measure, depsKey]);

  const style: CSSProperties =
    orientation === "vertical"
      ? {
          transform: `translate3d(0, ${metrics.y}px, 0)`,
          height: `${metrics.height}px`,
          opacity: metrics.visible ? 1 : 0,
        }
      : {
          transform: `translate3d(${metrics.x}px, ${metrics.y}px, 0)`,
          width: `${metrics.width}px`,
          height: `${metrics.height}px`,
          opacity: metrics.visible ? 1 : 0,
        };

  return { metrics, ready, style, remeasure: measure };
}
